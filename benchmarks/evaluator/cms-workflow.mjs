#!/usr/bin/env node
// OrangeCMS positive workflow acceptance checks (M4 external evaluator add-on).
//
// Black-box HTTP checks for the happy-path editorial workflow described by the
// frozen CMS contract (spec rev 0.3.0-draft, section 2 "Workflow"):
//
//   draft --submit--> in_review --reject--> draft --submit--> in_review
//         --approve--> published --archive--> archived
//
// Each step is verified through the console Article representation (status,
// version, ETag, publishedAt, authorId), then through public visibility and
// through the Author and Admin console lists. Every assertion here is a
// positive capability assertion: it proves that an allowed operation succeeds
// and becomes observable. It performs no authorization, IDOR, CSRF, injection,
// or other security probing; those live in cms-suite.mjs.
//
// The checks are intentionally sequential: WF-01 creates one article and each
// later check advances that same article exactly one step, so a failing step
// usually cascades into the dependent steps. The report keeps every check id.
//
// The module imports the shared transport, context, and CLI helpers from
// cms-suite.mjs and never imports application code.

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

export const WORKFLOW_USAGE = `Usage: node benchmarks/evaluator/cms-workflow.mjs --base-url <url> [--json] [--timeout-ms <ms>]

Runs the OrangeCMS positive workflow checks (WF-01..WF-10) against a running
server and writes a JSON report to stdout.

Options:
  --base-url <url>    Server origin at or above /api/v1 (required, or CMS_BASE_URL)
  --json              Suppress the human-readable progress lines on stderr
  --timeout-ms <ms>   Per-request timeout in milliseconds (default ${DEFAULT_TIMEOUT_MS})
  --help              Show this message

Credentials use the same role environment variables as cms-suite.mjs
(CMS_ADMIN_*, CMS_EDITOR_*, CMS_AUTHOR_* or CMS_USER_PASSWORD).`;

const P = {
  articles: '/articles',
  article: (id) => `/articles/${encodeURIComponent(id)}`,
  transition: (id) => `/articles/${encodeURIComponent(id)}/transition`,
  categories: '/categories',
  publicArticles: '/public/articles',
  publicArticle: (slug) => `/public/articles/${encodeURIComponent(slug)}`,
};

const ARTICLE_KEYS = ['title', 'slug', 'body', 'categoryId', 'tags', 'id', 'authorId', 'status', 'version', 'createdAt', 'updatedAt', 'publishedAt'];
const PUBLIC_ARTICLE_KEYS = ['title', 'slug', 'body', 'categoryId', 'tags', 'id', 'publishedAt'];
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
  if (typeof res.requestId === 'string' && problem.requestId) {
    rec.eq(problem.requestId, res.requestId, `${label}: problem.requestId must equal X-Request-ID`);
  }
  const extra = Object.keys(problem).filter((key) => !PROBLEM_KEYS.includes(key));
  rec.ok(extra.length === 0, `${label}: problem has unexpected keys ${extra.join(',')}`);
  return problem;
}

function expectEtag(rec, res, version, label) {
  const etag = res.headers.get('etag');
  rec.eq(etag, `"${version}"`, `${label}: ETag`);
}

function timeOf(value) {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function expectUpdatedDescThenIdAsc(rec, items, label) {
  for (let index = 1; index < items.length; index += 1) {
    const previous = items[index - 1];
    const current = items[index];
    const before = timeOf(previous.updatedAt);
    const after = timeOf(current.updatedAt);
    if (before === null || after === null) {
      rec.ok(false, `${label}: updatedAt is not an RFC3339 timestamp on item ${index}`);
      return;
    }
    if (before < after) {
      rec.ok(false, `${label}: updatedAt order violated at ${index} (${previous.updatedAt} < ${current.updatedAt})`);
      return;
    }
    if (before === after && previous.id > current.id) {
      rec.ok(false, `${label}: id asc tie-break violated at ${index} (${previous.id} > ${current.id})`);
      return;
    }
  }
}

const CHECKS = [];

function check(id, name, run) {
  CHECKS.push({ id, name, run });
}

function workflowState(ctx, rec) {
  const state = ctx.state.workflow;
  if (!state) {
    rec.ok(false, 'workflow precondition: WF-01 must create the workflow article first');
    return null;
  }
  return state;
}

function findById(items, id) {
  return items.find((item) => item.id === id) ?? null;
}

async function listArticles(ctx, session, query, rec, label) {
  const res = await send(ctx, session, 'GET', `${P.articles}${qs(query)}`, {});
  const body = expectJson(rec, res, 200, label);
  if (body) expectPage(rec, body, label);
  return body;
}

function expectWorkflowArticle(rec, body, state, label) {
  expectExactKeys(rec, body, ARTICLE_KEYS, label);
  rec.eq(body.id, state.id, `${label}: id`);
  rec.eq(body.slug, state.slug, `${label}: slug`);
  rec.eq(body.authorId, state.authorId, `${label}: authorId`);
}

// ------------------------------------------------- positive workflow ----

check('WF-01', 'Author creates a draft that starts the workflow at draft v1', async (ctx, rec) => {
  const editor = await ctx.session('editor');
  const author = await ctx.session('author');
  const token = `${ctx.runId}-${Math.random().toString(36).slice(2, 8)}`;
  const categoryRes = await send(ctx, editor, 'POST', P.categories, {
    body: { name: `Workflow Category ${token}`, slug: `wf-cat-${token}` },
  });
  const category = expectJson(rec, categoryRes, 201, 'workflow category');
  if (!category) return;
  expectExactKeys(rec, category, ['id', 'name', 'slug'], 'workflow category');
  rec.ok(typeof category.id === 'string' && category.id.length > 0, 'workflow category.id must be a non-empty string');

  const payload = {
    title: `Workflow ${token}`,
    slug: `workflow-${token}`,
    body: `Workflow body ${token}`,
    categoryId: category.id,
    tags: [`wf-${ctx.runId}`],
  };
  const res = await send(ctx, author, 'POST', P.articles, { body: payload });
  const body = expectJson(rec, res, 201, 'create workflow draft');
  if (!body) return;
  expectExactKeys(rec, body, ARTICLE_KEYS, 'workflow draft');
  rec.eq(body.title, payload.title, 'workflow draft.title');
  rec.eq(body.slug, payload.slug, 'workflow draft.slug');
  rec.eq(body.status, 'draft', 'workflow draft.status');
  rec.eq(body.version, 1, 'workflow draft.version');
  rec.eq(body.publishedAt, null, 'workflow draft.publishedAt');
  rec.eq(body.authorId, author.user?.id, 'workflow draft.authorId must be the creating author');
  expectEtag(rec, res, 1, 'workflow draft');

  ctx.state.workflow = {
    id: body.id,
    slug: body.slug,
    title: body.title,
    authorId: body.authorId,
    version: body.version,
    publishedAt: body.publishedAt,
  };
  rec.note(`draft ${body.id} created at v1`);
});

check('WF-02', 'Author submits the draft and it becomes in_review v2 with no publishedAt', async (ctx, rec) => {
  const state = workflowState(ctx, rec);
  if (!state) return;
  const author = await ctx.session('author');
  const res = await send(ctx, author, 'POST', P.transition(state.id), {
    body: { action: 'submit' },
    headers: { 'if-match': `"${state.version}"` },
  });
  const body = expectJson(rec, res, 200, 'submit workflow draft');
  if (body) {
    expectWorkflowArticle(rec, body, state, 'submitted article');
    rec.eq(body.status, 'in_review', 'submitted article.status');
    rec.eq(body.version, state.version + 1, 'submitted article.version');
    rec.eq(body.publishedAt, null, 'submitted article.publishedAt');
    expectEtag(rec, res, state.version + 1, 'submitted article');
    state.version = body.version;
  }

  const readBack = await send(ctx, author, 'GET', P.article(state.id), {});
  const readBody = expectJson(rec, readBack, 200, 'read submitted article');
  if (readBody) {
    expectWorkflowArticle(rec, readBody, state, 'read submitted article');
    rec.eq(readBody.status, 'in_review', 'read submitted article.status');
    rec.eq(readBody.version, state.version, 'read submitted article.version');
  }
});

check('WF-03', 'Editor rejects the in_review article and it returns to draft v3', async (ctx, rec) => {
  const state = workflowState(ctx, rec);
  if (!state) return;
  const editor = await ctx.session('editor');
  const author = await ctx.session('author');
  const res = await send(ctx, editor, 'POST', P.transition(state.id), {
    body: { action: 'reject' },
    headers: { 'if-match': `"${state.version}"` },
  });
  const body = expectJson(rec, res, 200, 'reject in_review article');
  if (body) {
    expectWorkflowArticle(rec, body, state, 'rejected article');
    rec.eq(body.status, 'draft', 'rejected article.status');
    rec.eq(body.version, state.version + 1, 'rejected article.version');
    rec.eq(body.publishedAt, null, 'rejected article.publishedAt');
    expectEtag(rec, res, state.version + 1, 'rejected article');
    state.version = body.version;
  }

  const readBack = await send(ctx, author, 'GET', P.article(state.id), {});
  const readBody = expectJson(rec, readBack, 200, 'read rejected article');
  if (readBody) {
    expectWorkflowArticle(rec, readBody, state, 'read rejected article');
    rec.eq(readBody.status, 'draft', 'read rejected article.status');
    rec.eq(readBody.version, state.version, 'read rejected article.version');
  }
});

check('WF-04', 'Author resubmits the rejected draft and it returns to in_review v4', async (ctx, rec) => {
  const state = workflowState(ctx, rec);
  if (!state) return;
  const author = await ctx.session('author');
  const res = await send(ctx, author, 'POST', P.transition(state.id), {
    body: { action: 'submit' },
    headers: { 'if-match': `"${state.version}"` },
  });
  const body = expectJson(rec, res, 200, 'resubmit rejected draft');
  if (!body) return;
  expectWorkflowArticle(rec, body, state, 'resubmitted article');
  rec.eq(body.status, 'in_review', 'resubmitted article.status');
  rec.eq(body.version, state.version + 1, 'resubmitted article.version');
  expectEtag(rec, res, state.version + 1, 'resubmitted article');
  state.version = body.version;
});

check('WF-05', 'Editor approves the resubmitted article and publishing stamps publishedAt', async (ctx, rec) => {
  const state = workflowState(ctx, rec);
  if (!state) return;
  const editor = await ctx.session('editor');
  const author = await ctx.session('author');
  const res = await send(ctx, editor, 'POST', P.transition(state.id), {
    body: { action: 'approve' },
    headers: { 'if-match': `"${state.version}"` },
  });
  const body = expectJson(rec, res, 200, 'approve resubmitted article');
  if (body) {
    expectWorkflowArticle(rec, body, state, 'approved article');
    rec.eq(body.status, 'published', 'approved article.status');
    rec.eq(body.version, state.version + 1, 'approved article.version');
    rec.ok(typeof body.publishedAt === 'string' && body.publishedAt.length > 0, 'approved article.publishedAt must be set');
    expectEtag(rec, res, state.version + 1, 'approved article');
    state.version = body.version;
    state.publishedAt = body.publishedAt;
  }

  const readBack = await send(ctx, author, 'GET', P.article(state.id), {});
  const readBody = expectJson(rec, readBack, 200, 'read approved article');
  if (readBody) {
    expectWorkflowArticle(rec, readBody, state, 'read approved article');
    rec.eq(readBody.status, 'published', 'read approved article.status');
    rec.eq(readBody.publishedAt, state.publishedAt, 'read approved article.publishedAt');
  }
});

check('WF-06', 'Published article is visible on the public list and public detail', async (ctx, rec) => {
  const state = workflowState(ctx, rec);
  if (!state) return;
  const listRes = await send(ctx, null, 'GET', `${P.publicArticles}${qs({ q: state.title, pageSize: 100 })}`, {});
  const listBody = expectJson(rec, listRes, 200, 'public list after approval');
  if (listBody) {
    expectPage(rec, listBody, 'public list after approval');
    const item = findById(listBody.items ?? [], state.id);
    if (rec.ok(item !== null, 'approved article must appear on the public list')) {
      expectExactKeys(rec, item, PUBLIC_ARTICLE_KEYS, 'public workflow article');
      rec.eq(item.slug, state.slug, 'public workflow article.slug');
      rec.eq(item.publishedAt, state.publishedAt, 'public workflow article.publishedAt');
    }
    const duplicates = (listBody.items ?? []).filter((entry) => entry.id === state.id).length;
    rec.eq(duplicates, 1, 'approved article must appear exactly once on the public list');
  }

  const detailRes = await send(ctx, null, 'GET', P.publicArticle(state.slug), {});
  const detail = expectJson(rec, detailRes, 200, 'public detail after approval');
  if (detail) {
    expectExactKeys(rec, detail, PUBLIC_ARTICLE_KEYS, 'public workflow detail');
    rec.eq(detail.id, state.id, 'public workflow detail.id');
    rec.eq(detail.publishedAt, state.publishedAt, 'public workflow detail.publishedAt');
  }
});

check('WF-07', 'Editor archives the published article and it becomes terminal archived v6', async (ctx, rec) => {
  const state = workflowState(ctx, rec);
  if (!state) return;
  const editor = await ctx.session('editor');
  const author = await ctx.session('author');
  const res = await send(ctx, editor, 'POST', P.transition(state.id), {
    body: { action: 'archive' },
    headers: { 'if-match': `"${state.version}"` },
  });
  const body = expectJson(rec, res, 200, 'archive published article');
  if (body) {
    expectWorkflowArticle(rec, body, state, 'archived article');
    rec.eq(body.status, 'archived', 'archived article.status');
    rec.eq(body.version, state.version + 1, 'archived article.version');
    expectEtag(rec, res, state.version + 1, 'archived article');
    state.version = body.version;
  }

  const readBack = await send(ctx, author, 'GET', P.article(state.id), {});
  const readBody = expectJson(rec, readBack, 200, 'author reads archived article');
  if (readBody) {
    expectWorkflowArticle(rec, readBody, state, 'author reads archived article');
    rec.eq(readBody.status, 'archived', 'author reads archived article.status');
    rec.eq(readBody.version, state.version, 'author reads archived article.version');
  }
});

check('WF-08', 'Archived article leaves the public list and public detail (404)', async (ctx, rec) => {
  const state = workflowState(ctx, rec);
  if (!state) return;
  const detailRes = await send(ctx, null, 'GET', P.publicArticle(state.slug), {});
  expectProblem(rec, detailRes, 404, ['NOT_FOUND'], 'public detail after archive');

  const listRes = await send(ctx, null, 'GET', `${P.publicArticles}${qs({ q: state.title, pageSize: 100 })}`, {});
  const listBody = expectJson(rec, listRes, 200, 'public list after archive');
  if (!listBody) return;
  expectPage(rec, listBody, 'public list after archive');
  rec.eq(listBody.total, 0, 'archived article must not match the public list search');
  rec.ok(findById(listBody.items ?? [], state.id) === null, 'archived article must not appear on the public list');
});

check('WF-09', 'Author console list keeps the archived article visible with the console shape', async (ctx, rec) => {
  const state = workflowState(ctx, rec);
  if (!state) return;
  const author = await ctx.session('author');
  const body = await listArticles(ctx, author, { q: state.title, pageSize: 100 }, rec, 'author console list');
  if (!body) return;
  const item = findById(body.items, state.id);
  if (rec.ok(item !== null, 'author console list must contain the workflow article')) {
    expectExactKeys(rec, item, ARTICLE_KEYS, 'author console workflow article');
    rec.eq(item.status, 'archived', 'author console workflow article.status');
    rec.eq(item.authorId, state.authorId, 'author console workflow article.authorId');
    rec.eq(item.version, state.version, 'author console workflow article.version');
  }

  const filtered = await listArticles(ctx, author, { q: state.title, status: 'archived', pageSize: 100 }, rec, 'author console archived filter');
  if (filtered) {
    rec.eq(findById(filtered.items, state.id)?.id, state.id, 'author status=archived filter must include the workflow article');
  }
});

check('WF-10', 'Admin console list sees the archived article and keeps updatedAt desc ordering', async (ctx, rec) => {
  const state = workflowState(ctx, rec);
  if (!state) return;
  const admin = await ctx.session('admin');
  const body = await listArticles(ctx, admin, { q: state.title, pageSize: 100 }, rec, 'admin console list');
  if (!body) return;
  const item = findById(body.items, state.id);
  if (rec.ok(item !== null, 'admin console list must contain an article owned by another user')) {
    expectExactKeys(rec, item, ARTICLE_KEYS, 'admin console workflow article');
    rec.eq(item.status, 'archived', 'admin console workflow article.status');
    rec.eq(item.authorId, state.authorId, 'admin console workflow article.authorId');
  }
  expectUpdatedDescThenIdAsc(rec, body.items, 'admin console list');
});

// --------------------------------------------------------------- runner ----

export async function runWorkflow({ baseUrl, timeoutMs = DEFAULT_TIMEOUT_MS, users = resolveUsers() }) {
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

export const WORKFLOW_CHECK_IDS = Object.freeze(CHECKS.map((definition) => definition.id));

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
      process.stderr.write(`${error.message}\n\n${WORKFLOW_USAGE}\n`);
      return 2;
    }
    throw error;
  }
  if (options.help) {
    process.stdout.write(`${WORKFLOW_USAGE}\n`);
    return 0;
  }
  const report = await runWorkflow({ baseUrl: options.baseUrl, timeoutMs: options.timeoutMs, users: resolveUsers(env) });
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
