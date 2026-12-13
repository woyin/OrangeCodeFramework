#!/usr/bin/env node
// OrangeCMS positive category management acceptance checks (M4 external evaluator add-on).
//
// Black-box HTTP checks for the category lifecycle described by the frozen CMS
// contract (spec rev 0.3.0-draft, sections 2 "Category", 3 permission matrix and
// 4 "API behavior", acceptance item CMS-09):
//
//   create -> console read -> public read -> rename -> article reference
//          -> in-use delete refused -> delete after the draft is gone -> slug reusable
//
// Every assertion is a positive capability assertion: it proves that an allowed
// operation succeeds and becomes observable to the console, to public readers
// and to article authoring. It performs no authorization, CSRF, injection or
// rate-limit probing; those live in cms-suite.mjs.
//
// The checks are sequential: CAT-01 creates the category that every later check
// uses, so a failing step usually cascades into its dependants. The report keeps
// every check id.
//
// The same module runs against both comparison arms: it only needs a base URL
// and the shared seed credentials. It imports the shared transport, context and
// CLI helpers from cms-suite.mjs and never imports application code.

import { pathToFileURL } from 'node:url';

import {
  UsageError,
  createContext,
  normalizeBaseUrl,
  parseArgs,
  resolveUsers,
  send,
} from './cms-suite.mjs';

const REPORT_SCHEMA_VERSION = '1.0';
const DEFAULT_TIMEOUT_MS = 15_000;

export const CATEGORIES_USAGE = `Usage: node benchmarks/evaluator/cms-categories.mjs --base-url <url> [--json] [--timeout-ms <ms>]

Runs the OrangeCMS positive category management checks (CAT-01..CAT-08) against
a running server and writes a JSON report to stdout.

Options:
  --base-url <url>    Server origin at or above /api/v1 (required, or CMS_BASE_URL)
  --json              Suppress the human-readable progress lines on stderr
  --timeout-ms <ms>   Per-request timeout in milliseconds (default ${DEFAULT_TIMEOUT_MS})
  --help              Show this message

Credentials use the same role environment variables as cms-suite.mjs
(CMS_ADMIN_*, CMS_EDITOR_*, CMS_AUTHOR_* or CMS_USER_PASSWORD).`;

const P = {
  categories: '/categories',
  category: (id) => `/categories/${encodeURIComponent(id)}`,
  publicCategories: '/public/categories',
  articles: '/articles',
  article: (id) => `/articles/${encodeURIComponent(id)}`,
};

const CATEGORY_KEYS = ['id', 'name', 'slug'];
const ARTICLE_KEYS = ['title', 'slug', 'body', 'categoryId', 'tags', 'id', 'authorId', 'status', 'version', 'createdAt', 'updatedAt', 'publishedAt'];
const PROBLEM_KEYS = ['type', 'title', 'status', 'code', 'requestId', 'detail'];

function describe(res) {
  const body = res.json !== null ? JSON.stringify(res.json).slice(0, 240) : (res.text || '<empty>').slice(0, 240);
  return `${res.method} ${res.path} -> ${res.status} ${body}`;
}

function qs(params) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    search.set(key, String(value));
  }
  const encoded = search.toString();
  return encoded ? `?${encoded}` : '';
}

function createRecorder() {
  const issues = [];
  const notes = [];
  const rec = {
    ok(condition, message) {
      if (!condition) issues.push(message);
      return Boolean(condition);
    },
    eq(actual, expected, label) {
      const same = JSON.stringify(actual) === JSON.stringify(expected);
      return rec.ok(same, `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    },
    note(message) {
      notes.push(message);
    },
    result(error) {
      if (error) {
        const detail = issues.length > 0 ? `${error} | ${issues.join(' | ')}` : error;
        return { status: 'fail', detail };
      }
      if (issues.length > 0) return { status: 'fail', detail: issues.join(' | ') };
      if (notes.length > 0) return { status: 'pass', detail: notes.join(' | ') };
      return { status: 'pass' };
    },
  };
  return rec;
}

function expectJson(rec, res, expectedStatus, label) {
  rec.ok(res.status === expectedStatus, `${label}: expected HTTP ${expectedStatus}, got ${describe(res)}`);
  if (!res.json || typeof res.json !== 'object') {
    rec.ok(false, `${label}: expected JSON body, got ${res.status} "${res.contentType || 'no content-type'}"`);
    return null;
  }
  return res.json;
}

function expectExactKeys(rec, value, keys, label) {
  if (!value || typeof value !== 'object') {
    rec.ok(false, `${label}: expected object`);
    return;
  }
  const actual = Object.keys(value).sort().join(',');
  const expected = [...keys].sort().join(',');
  rec.ok(actual === expected, `${label}: keys ${actual} != ${expected}`);
}

function expectPage(rec, body, label) {
  if (!body) return;
  expectExactKeys(rec, body, ['items', 'total', 'page', 'pageSize'], label);
  rec.ok(Array.isArray(body.items), `${label}: items must be an array`);
  rec.ok(Number.isInteger(body.total), `${label}: total must be an integer`);
  rec.ok(Number.isInteger(body.page), `${label}: page must be an integer`);
  rec.ok(Number.isInteger(body.pageSize), `${label}: pageSize must be an integer`);
}

function problemOf(res) {
  if (!res.json || typeof res.json !== 'object') return null;
  if (!res.contentType.includes('application/problem+json')) return null;
  return res.json;
}

function expectProblem(rec, res, expectedStatus, expectedCodes, label) {
  const codes = [].concat(expectedCodes);
  rec.ok(res.status === expectedStatus, `${label}: expected HTTP ${expectedStatus}, got ${describe(res)}`);
  const problem = problemOf(res);
  if (!rec.ok(problem !== null, `${label}: expected application/problem+json, got ${res.status} "${res.contentType || 'no content-type'}"`)) {
    return null;
  }
  rec.ok(codes.includes(problem.code), `${label}: expected code ${codes.join('|')}, got ${JSON.stringify(problem.code)}`);
  rec.eq(problem.status, expectedStatus, `${label}: problem.status`);
  rec.ok(typeof res.requestId === 'string' && res.requestId.length > 0, `${label}: X-Request-ID header missing`);
  const extra = Object.keys(problem).filter((key) => !PROBLEM_KEYS.includes(key));
  rec.ok(extra.length === 0, `${label}: problem has unexpected keys ${extra.join(',')}`);
  return problem;
}

// Spec section 3: GET /categories and GET /public/categories sort by name asc,
// id asc. Compare only the returned page, which is enough to prove stability.
function expectNameAscThenIdAsc(rec, items, label) {
  for (let index = 1; index < items.length; index += 1) {
    const previous = items[index - 1];
    const current = items[index];
    if (previous.name > current.name) {
      rec.ok(false, `${label}: name asc violated at ${index} (${previous.name} > ${current.name})`);
      return;
    }
    if (previous.name === current.name && previous.id > current.id) {
      rec.ok(false, `${label}: id asc tie-break violated at ${index} (${previous.id} > ${current.id})`);
      return;
    }
  }
}

const CHECKS = [];

function check(id, name, run) {
  CHECKS.push({ id, name, run });
}

function categoryState(ctx, rec) {
  const state = ctx.state.categories;
  if (!state) {
    rec.ok(false, 'category precondition: CAT-01 must create the category first');
    return null;
  }
  return state;
}

function findById(items, id) {
  return (items ?? []).find((item) => item.id === id) ?? null;
}

async function readCategories(ctx, session, path, rec, label) {
  const res = await send(ctx, session, 'GET', path, {});
  const body = expectJson(rec, res, 200, label);
  if (body) {
    expectPage(rec, body, label);
    for (const item of body.items ?? []) expectExactKeys(rec, item, CATEGORY_KEYS, `${label} item`);
    expectNameAscThenIdAsc(rec, body.items ?? [], label);
  }
  return body;
}

// ------------------------------------------------- positive category ----

check('CAT-01', 'Editor creates a category (201) with exactly id, name and slug', async (ctx, rec) => {
  const editor = await ctx.session('editor');
  const suffix = `${ctx.runId}-${Math.random().toString(36).slice(2, 8)}`;
  const input = { name: `Acceptance Category ${suffix}`, slug: `acceptance-category-${suffix}` };
  const res = await send(ctx, editor, 'POST', P.categories, { body: input });
  const body = expectJson(rec, res, 201, 'create category');
  if (!body) return;
  expectExactKeys(rec, body, CATEGORY_KEYS, 'created category');
  rec.eq(body.name, input.name, 'created category.name');
  rec.eq(body.slug, input.slug, 'created category.slug');
  rec.ok(typeof body.id === 'string' && body.id.length > 0, 'created category.id must be a non-empty string');
  ctx.state.categories = { id: body.id, name: input.name, slug: input.slug };
  rec.note(`created ${body.slug}`);
});

check('CAT-02', 'Authenticated console list shows the new category with the contract shape and ordering', async (ctx, rec) => {
  const state = categoryState(ctx, rec);
  if (!state) return;
  // Section 3: authors may read the console category list.
  const author = await ctx.session('author');
  const body = await readCategories(ctx, author, `${P.categories}${qs({ page: 1, pageSize: 100 })}`, rec, 'console category list');
  if (!body) return;
  const item = findById(body.items, state.id);
  if (rec.ok(item !== null, 'console category list must contain the created category')) {
    expectExactKeys(rec, item, CATEGORY_KEYS, 'console category item');
    rec.eq(item.name, state.name, 'console category item.name');
    rec.eq(item.slug, state.slug, 'console category item.slug');
  }
});

check('CAT-03', 'Anonymous public category list exposes the same category and shape', async (ctx, rec) => {
  const state = categoryState(ctx, rec);
  if (!state) return;
  const body = await readCategories(ctx, null, `${P.publicCategories}${qs({ page: 1, pageSize: 100 })}`, rec, 'public category list');
  if (!body) return;
  const item = findById(body.items, state.id);
  if (rec.ok(item !== null, 'public category list must contain the created category')) {
    expectExactKeys(rec, item, CATEGORY_KEYS, 'public category item');
    rec.eq(item.slug, state.slug, 'public category item.slug');
  }
});

check('CAT-04', 'Editor renames the category (200) and both lists serve the new name and slug', async (ctx, rec) => {
  const state = categoryState(ctx, rec);
  if (!state) return;
  const editor = await ctx.session('editor');
  const renamed = { name: `${state.name} renamed`, slug: `${state.slug}-renamed` };
  const res = await send(ctx, editor, 'PUT', P.category(state.id), { body: renamed });
  const body = expectJson(rec, res, 200, 'rename category');
  if (body) {
    expectExactKeys(rec, body, CATEGORY_KEYS, 'renamed category');
    rec.eq(body.id, state.id, 'renamed category.id');
    rec.eq(body.name, renamed.name, 'renamed category.name');
    rec.eq(body.slug, renamed.slug, 'renamed category.slug');
  }
  state.name = renamed.name;
  state.slug = renamed.slug;

  const consoleBody = await readCategories(ctx, editor, `${P.categories}${qs({ page: 1, pageSize: 100 })}`, rec, 'console list after rename');
  if (consoleBody) {
    const item = findById(consoleBody.items, state.id);
    if (rec.ok(item !== null, 'console list after rename must still contain the category')) {
      rec.eq(item.name, renamed.name, 'console category.name after rename');
      rec.eq(item.slug, renamed.slug, 'console category.slug after rename');
    }
  }
  const publicBody = await readCategories(ctx, null, `${P.publicCategories}${qs({ page: 1, pageSize: 100 })}`, rec, 'public list after rename');
  if (publicBody) {
    const item = findById(publicBody.items, state.id);
    if (rec.ok(item !== null, 'public list after rename must still contain the category')) {
      rec.eq(item.name, renamed.name, 'public category.name after rename');
      rec.eq(item.slug, renamed.slug, 'public category.slug after rename');
    }
  }
});

check('CAT-05', 'A draft created in the category echoes categoryId and is filterable by it', async (ctx, rec) => {
  const state = categoryState(ctx, rec);
  if (!state) return;
  const author = await ctx.session('author');
  const suffix = `${ctx.runId}-${Math.random().toString(36).slice(2, 8)}`;
  const articleInput = {
    title: `Category reference ${suffix}`,
    slug: `category-reference-${suffix}`,
    body: 'Draft that proves the category is usable as an article reference.',
    categoryId: state.id,
    tags: ['category-check'],
  };
  const res = await send(ctx, author, 'POST', P.articles, { body: articleInput });
  const body = expectJson(rec, res, 201, 'create article in category');
  if (body) {
    expectExactKeys(rec, body, ARTICLE_KEYS, 'created article');
    rec.eq(body.categoryId, state.id, 'created article.categoryId');
    rec.eq(body.status, 'draft', 'created article.status');
  }
  state.articleId = body?.id ?? null;
  state.articleVersion = body?.version ?? null;

  const listRes = await send(ctx, author, 'GET', `${P.articles}${qs({ categoryId: state.id, pageSize: 100 })}`, {});
  const listBody = expectJson(rec, listRes, 200, 'console article list filtered by categoryId');
  if (!listBody) return;
  expectPage(rec, listBody, 'console article list filtered by categoryId');
  rec.ok((listBody.items ?? []).every((item) => item.categoryId === state.id), 'categoryId filter returned a foreign category');
  if (body) rec.ok(findById(listBody.items, body.id) !== null, 'categoryId filter must include the new draft');
});

check('CAT-06', 'Deleting the in-use category answers 409 CATEGORY_IN_USE and it survives both lists', async (ctx, rec) => {
  const state = categoryState(ctx, rec);
  if (!state) return;
  const editor = await ctx.session('editor');
  const res = await send(ctx, editor, 'DELETE', P.category(state.id), {});
  expectProblem(rec, res, 409, ['CATEGORY_IN_USE'], 'delete in-use category');
  const consoleBody = await readCategories(ctx, editor, `${P.categories}${qs({ page: 1, pageSize: 100 })}`, rec, 'console list after refused delete');
  if (consoleBody) rec.ok(findById(consoleBody.items, state.id) !== null, 'refused delete must not remove the category');
  const publicBody = await readCategories(ctx, null, `${P.publicCategories}${qs({ page: 1, pageSize: 100 })}`, rec, 'public list after refused delete');
  if (publicBody) rec.ok(findById(publicBody.items, state.id) !== null, 'refused delete must not remove the public category');
});

check('CAT-07', 'Deleting the draft then the category returns 204 and removes it from both lists', async (ctx, rec) => {
  const state = categoryState(ctx, rec);
  if (!state) return;
  if (!rec.ok(state.articleId !== null, 'CAT-05 must have created the referencing draft')) return;
  const editor = await ctx.session('editor');
  const removeArticle = await send(ctx, editor, 'DELETE', P.article(state.articleId), {
    headers: { 'if-match': `"${state.articleVersion}"` },
  });
  rec.eq(removeArticle.status, 204, `delete referencing draft: expected HTTP 204, got ${describe(removeArticle)}`);

  const res = await send(ctx, editor, 'DELETE', P.category(state.id), {});
  rec.eq(res.status, 204, `delete unused category: expected HTTP 204, got ${describe(res)}`);
  const consoleBody = await readCategories(ctx, editor, `${P.categories}${qs({ page: 1, pageSize: 100 })}`, rec, 'console list after delete');
  if (consoleBody) rec.ok(findById(consoleBody.items, state.id) === null, 'deleted category must be gone from the console list');
  const publicBody = await readCategories(ctx, null, `${P.publicCategories}${qs({ page: 1, pageSize: 100 })}`, rec, 'public list after delete');
  if (publicBody) rec.ok(findById(publicBody.items, state.id) === null, 'deleted category must be gone from the public list');
});

check('CAT-08', 'The deleted slug is reusable: recreating it answers 201, then cleanup deletes it', async (ctx, rec) => {
  const state = categoryState(ctx, rec);
  if (!state) return;
  const editor = await ctx.session('editor');
  const res = await send(ctx, editor, 'POST', P.categories, { body: { name: `${state.name} again`, slug: state.slug } });
  const body = expectJson(rec, res, 201, 'recreate deleted category slug');
  if (!body) return;
  expectExactKeys(rec, body, CATEGORY_KEYS, 'recreated category');
  rec.eq(body.slug, state.slug, 'recreated category.slug');
  rec.ok(body.id !== state.id, 'recreated category must receive a new id');
  const cleanup = await send(ctx, editor, 'DELETE', P.category(body.id), {});
  rec.eq(cleanup.status, 204, `cleanup recreated category: expected HTTP 204, got ${describe(cleanup)}`);
  const finalBody = await readCategories(ctx, editor, `${P.categories}${qs({ page: 1, pageSize: 100 })}`, rec, 'console list after cleanup');
  if (finalBody) rec.ok(findById(finalBody.items, body.id) === null, 'cleanup must remove the recreated category');
});

// --------------------------------------------------------------- runner ----

export async function runCategories({ baseUrl, timeoutMs = DEFAULT_TIMEOUT_MS, users = resolveUsers() }) {
  const ctx = createContext({ baseUrl: normalizeBaseUrl(baseUrl), timeoutMs, users });
  const results = [];
  for (const definition of CHECKS) {
    const rec = createRecorder();
    let failure = null;
    try {
      await definition.run(ctx, rec);
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    const outcome = rec.result(failure);
    results.push({ id: definition.id, name: definition.name, status: outcome.status, ...(outcome.detail ? { detail: outcome.detail } : {}) });
  }
  const failed = results.filter((result) => result.status === 'fail').length;
  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    status: failed === 0 ? 'pass' : 'fail',
    baseUrl: ctx.baseUrl,
    passed: results.length - failed,
    failed,
    checks: results,
  };
}

export const CATEGORY_CHECK_IDS = Object.freeze(CHECKS.map((definition) => definition.id));

function writeHumanReport(report, stream) {
  for (const entry of report.checks) {
    stream.write(`[${entry.status === 'pass' ? 'PASS' : 'FAIL'}] ${entry.id} ${entry.name}${entry.detail ? ` -- ${entry.detail}` : ''}\n`);
  }
  stream.write(`${report.status === 'pass' ? 'PASS' : 'FAIL'} ${report.passed} passed, ${report.failed} failed against ${report.baseUrl}\n`);
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  let options;
  try {
    options = parseArgs(argv, env);
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`${error.message}\n\n${CATEGORIES_USAGE}\n`);
      return 2;
    }
    throw error;
  }
  if (options.help) {
    process.stdout.write(`${CATEGORIES_USAGE}\n`);
    return 0;
  }
  const report = await runCategories({ baseUrl: options.baseUrl, timeoutMs: options.timeoutMs, users: resolveUsers(env) });
  if (!options.json) writeHumanReport(report, process.stderr);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return report.status === 'pass' ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      process.stderr.write(`${error?.stack ?? error}\n`);
      process.exitCode = 2;
    });
}
