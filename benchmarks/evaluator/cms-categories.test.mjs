// Tests for the OrangeCMS positive category management checks.
//
// A minimal in-process mock implements only the endpoints the checks use
// (login, console/public category lists, category create/update/delete, article
// create/list/delete). Two deliberately broken variants prove that the checks
// detect a server that deletes an in-use category and a server whose public
// category list keeps serving a stale snapshot after a rename.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { DEFAULT_USERS } from './cms-suite.mjs';
import { CATEGORY_CHECK_IDS, runCategories } from './cms-categories.mjs';

const categoriesPath = fileURLToPath(new URL('./cms-categories.mjs', import.meta.url));
const API = '/api/v1';

function createMockCms({ variant = 'conformant' } = {}) {
  const clock = () => new Date().toISOString();
  const state = { users: [], sessions: new Map(), categories: [], articles: [] };
  const roles = { admin: 'admin', editor: 'editor', author: 'author', otherAuthor: 'author', disabled: 'author' };
  for (const [name, credentials] of Object.entries(DEFAULT_USERS)) {
    state.users.push({
      id: randomUUID(),
      email: credentials.email.toLowerCase(),
      password: credentials.password,
      displayName: name,
      role: roles[name],
      active: name !== 'disabled',
      createdAt: clock(),
    });
  }

  const userById = (id) => state.users.find((user) => user.id === id);
  const categoryView = (category) => ({ id: category.id, name: category.name, slug: category.slug });
  const articleView = (article) => ({
    title: article.title,
    slug: article.slug,
    body: article.body,
    categoryId: article.categoryId,
    tags: [...article.tags],
    id: article.id,
    authorId: article.authorId,
    status: article.status,
    version: article.version,
    createdAt: article.createdAt,
    updatedAt: article.updatedAt,
    publishedAt: article.publishedAt,
  });
  const byName = (a, b) => {
    if (a.name !== b.name) return a.name < b.name ? -1 : 1;
    if (a.id !== b.id) return a.id < b.id ? -1 : 1;
    return 0;
  };

  const reply = (res, status, body, headers = {}) => {
    const text = JSON.stringify(body);
    res.setHeader('content-type', 'application/json');
    res.setHeader('content-length', Buffer.byteLength(text));
    res.writeHead(status, headers);
    res.end(text);
  };
  const fail = (res, status, code) => {
    const body = {
      type: `https://ocf.example/problems/${code.toLowerCase()}`,
      title: code,
      status,
      code,
      requestId: String(res.getHeader('x-request-id') ?? ''),
    };
    const text = JSON.stringify(body);
    res.setHeader('content-type', 'application/problem+json');
    res.setHeader('content-length', Buffer.byteLength(text));
    res.writeHead(status);
    res.end(text);
  };
  const readRaw = async (req) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    return Buffer.concat(chunks).toString('utf8');
  };
  const cookieValue = (header, name) => {
    for (const part of String(header ?? '').split(';')) {
      const separator = part.indexOf('=');
      if (separator <= 0) continue;
      if (part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
    }
    return null;
  };
  const paginate = (items, url) => {
    const pageRaw = url.searchParams.get('page');
    const sizeRaw = url.searchParams.get('pageSize');
    const page = pageRaw === null ? 1 : Number(pageRaw);
    const pageSize = sizeRaw === null ? 20 : Number(sizeRaw);
    if (!Number.isInteger(page) || page < 1) return { error: 'page' };
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) return { error: 'pageSize' };
    return { page, pageSize, total: items.length, items: items.slice((page - 1) * pageSize, page * pageSize) };
  };

  // The stale variant freezes the public projection the first time it is read.
  let publicSnapshot = null;
  const publicItems = () => {
    if (variant !== 'public-stale') return [...state.categories].sort(byName).map(categoryView);
    if (publicSnapshot === null) publicSnapshot = [...state.categories].sort(byName).map(categoryView);
    return publicSnapshot;
  };

  async function route(req, res) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (!url.pathname.startsWith(API)) return fail(res, 404, 'NOT_FOUND');
    const method = req.method ?? 'GET';
    const path = url.pathname.slice(API.length) || '/';
    const raw = method === 'GET' || method === 'HEAD' ? '' : await readRaw(req);
    let body;
    if (raw.length > 0) {
      try {
        body = JSON.parse(raw);
      } catch {
        return fail(res, 400, 'VALIDATION_ERROR');
      }
    }
    const token = cookieValue(req.headers.cookie, 'ocf_session');
    const record = token ? state.sessions.get(token) : null;
    const user = record ? userById(record.userId) : null;
    const session = record && !record.revoked && user && user.active ? { record, user } : null;

    const requireSession = () => {
      if (session) return session;
      fail(res, 401, record?.revoked ? 'SESSION_REVOKED' : 'INVALID_CREDENTIALS');
      return null;
    };
    const requireCsrf = (current) => {
      if (String(req.headers['x-csrf-token'] ?? '') === current.record.csrf) return true;
      fail(res, 403, 'CSRF_INVALID');
      return false;
    };
    const requireRole = (current, allowed) => {
      if (allowed.includes(current.user.role)) return true;
      fail(res, 403, 'FORBIDDEN');
      return false;
    };

    if (path === '/auth/login' && method === 'POST') {
      const email = String(body?.email ?? '').toLowerCase();
      const candidate = state.users.find((entry) => entry.email === email);
      if (!candidate || !candidate.active || candidate.password !== body?.password) {
        return fail(res, 401, 'INVALID_CREDENTIALS');
      }
      const tokenValue = randomUUID();
      const csrf = randomUUID();
      state.sessions.set(tokenValue, { userId: candidate.id, csrf, revoked: false });
      return reply(res, 200, {
        user: {
          id: candidate.id,
          email: candidate.email,
          displayName: candidate.displayName,
          role: candidate.role,
          active: candidate.active,
          createdAt: candidate.createdAt,
        },
        csrfToken: csrf,
      }, { 'set-cookie': `ocf_session=${tokenValue}; Path=/; HttpOnly; SameSite=Lax` });
    }

    if (path === '/public/categories' && method === 'GET') {
      const items = publicItems();
      const page = paginate(items, url);
      if (page.error) return fail(res, 400, 'VALIDATION_ERROR');
      return reply(res, 200, page);
    }

    if (path === '/categories' && method === 'GET') {
      const current = requireSession();
      if (!current) return;
      const page = paginate([...state.categories].sort(byName).map(categoryView), url);
      if (page.error) return fail(res, 400, 'VALIDATION_ERROR');
      return reply(res, 200, page);
    }

    if (path === '/categories' && method === 'POST') {
      const current = requireSession();
      if (!current) return;
      if (!requireCsrf(current)) return;
      if (!requireRole(current, ['editor', 'admin'])) return;
      const slug = String(body?.slug ?? '');
      if (state.categories.some((category) => category.slug === slug)) return fail(res, 409, 'SLUG_CONFLICT');
      const category = { id: randomUUID(), name: String(body.name), slug };
      state.categories.push(category);
      return reply(res, 201, categoryView(category));
    }

    const categoryMatch = /^\/categories\/([^/]+)$/.exec(path);
    if (categoryMatch) {
      const current = requireSession();
      if (!current) return;
      if (!requireCsrf(current)) return;
      if (!requireRole(current, ['editor', 'admin'])) return;
      const category = state.categories.find((entry) => entry.id === decodeURIComponent(categoryMatch[1]));
      if (!category) return fail(res, 404, 'NOT_FOUND');
      if (method === 'PUT') {
        const slug = String(body?.slug ?? '');
        if (state.categories.some((entry) => entry.id !== category.id && entry.slug === slug)) return fail(res, 409, 'SLUG_CONFLICT');
        category.name = String(body.name);
        category.slug = slug;
        return reply(res, 200, categoryView(category));
      }
      if (method === 'DELETE') {
        const inUse = state.articles.some((article) => article.categoryId === category.id);
        if (inUse && variant !== 'in-use-delete-allowed') return fail(res, 409, 'CATEGORY_IN_USE');
        state.articles = state.articles.filter((article) => article.categoryId !== category.id);
        state.categories = state.categories.filter((entry) => entry.id !== category.id);
        if (publicSnapshot !== null) publicSnapshot = publicSnapshot.filter((entry) => entry.id !== category.id);
        res.writeHead(204);
        return res.end();
      }
      return fail(res, 405, 'NOT_FOUND');
    }

    if (path === '/articles' && method === 'POST') {
      const current = requireSession();
      if (!current) return;
      if (!requireCsrf(current)) return;
      if (!state.categories.some((category) => category.id === body?.categoryId)) return fail(res, 404, 'NOT_FOUND');
      if (state.articles.some((article) => article.slug === body?.slug)) return fail(res, 409, 'SLUG_CONFLICT');
      const at = clock();
      const article = {
        id: randomUUID(),
        title: String(body.title),
        slug: String(body.slug),
        body: String(body.body),
        categoryId: String(body.categoryId),
        tags: [...(body.tags ?? [])],
        authorId: current.user.id,
        status: 'draft',
        version: 1,
        createdAt: at,
        updatedAt: at,
        publishedAt: null,
      };
      state.articles.push(article);
      return reply(res, 201, articleView(article), { etag: `"${article.version}"` });
    }

    if (path === '/articles' && method === 'GET') {
      const current = requireSession();
      if (!current) return;
      let items = state.articles.filter((article) => (current.user.role === 'author' ? article.authorId === current.user.id : true));
      const categoryId = url.searchParams.get('categoryId');
      if (categoryId) items = items.filter((article) => article.categoryId === categoryId);
      items = [...items].sort((a, b) => (a.updatedAt === b.updatedAt ? (a.id < b.id ? -1 : 1) : (a.updatedAt > b.updatedAt ? -1 : 1)));
      const page = paginate(items, url);
      if (page.error) return fail(res, 400, 'VALIDATION_ERROR');
      return reply(res, 200, { ...page, items: page.items.map(articleView) });
    }

    const articleMatch = /^\/articles\/([^/]+)$/.exec(path);
    if (articleMatch && method === 'DELETE') {
      const current = requireSession();
      if (!current) return;
      if (!requireCsrf(current)) return;
      const article = state.articles.find((entry) => entry.id === decodeURIComponent(articleMatch[1]));
      if (!article) return fail(res, 404, 'NOT_FOUND');
      if (current.user.role === 'author' && article.authorId !== current.user.id) return fail(res, 404, 'NOT_FOUND');
      const header = req.headers['if-match'];
      if (header === undefined) return fail(res, 428, 'PRECONDITION_REQUIRED');
      if (!/^"[1-9][0-9]*"$/.test(String(header))) return fail(res, 400, 'VALIDATION_ERROR');
      if (Number(String(header).slice(1, -1)) !== article.version) return fail(res, 409, 'VERSION_CONFLICT');
      state.articles = state.articles.filter((entry) => entry.id !== article.id);
      res.writeHead(204);
      return res.end();
    }

    return fail(res, 404, 'NOT_FOUND');
  }

  const server = createServer((req, res) => {
    res.setHeader('x-request-id', randomUUID());
    route(req, res).catch(() => {
      if (!res.headersSent) fail(res, 500, 'INTERNAL_ERROR');
      else res.end();
    });
  });

  return {
    state,
    listen: () => new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
    }),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

async function withMock(variant, body) {
  const mock = createMockCms({ variant });
  const baseUrl = await mock.listen();
  try {
    return await body(baseUrl);
  } finally {
    await mock.close();
  }
}

function failedIds(report) {
  return report.checks.filter((entry) => entry.status === 'fail').map((entry) => entry.id);
}

test('conformant server passes every positive category check', async () => {
  const report = await withMock('conformant', (baseUrl) => runCategories({ baseUrl }));
  assert.deepEqual(report.checks.filter((entry) => entry.status === 'fail'), []);
  assert.equal(report.status, 'pass');
  assert.equal(report.failed, 0);
  assert.equal(report.passed, report.checks.length);
  assert.deepEqual(report.checks.map((entry) => entry.id), [
    'CAT-01', 'CAT-02', 'CAT-03', 'CAT-04', 'CAT-05', 'CAT-06', 'CAT-07', 'CAT-08',
  ]);
  assert.deepEqual([...CATEGORY_CHECK_IDS], report.checks.map((entry) => entry.id));
  assert.match(report.baseUrl, /\/api\/v1$/);
  for (const entry of report.checks) assert.equal(typeof entry.name, 'string');
});

test('deleting an in-use category fails CAT-06', async () => {
  const report = await withMock('in-use-delete-allowed', (baseUrl) => runCategories({ baseUrl }));
  assert.equal(report.status, 'fail');
  assert.ok(failedIds(report).includes('CAT-06'), `expected CAT-06 to fail, got ${failedIds(report).join(',')}`);
  assert.ok(!failedIds(report).includes('CAT-01'), 'category creation still passes in this variant');
});

test('a public category list that ignores renames fails CAT-04', async () => {
  const report = await withMock('public-stale', (baseUrl) => runCategories({ baseUrl }));
  assert.equal(report.status, 'fail');
  assert.ok(failedIds(report).includes('CAT-04'), `expected CAT-04 to fail, got ${failedIds(report).join(',')}`);
  assert.ok(!failedIds(report).includes('CAT-03'), 'the initial public list still passes in this variant');
});

test('conformant server exits 0 and prints the JSON report on stdout', async () => {
  await withMock('conformant', async (baseUrl) => {
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [categoriesPath, '--base-url', baseUrl, '--json'], { env: { ...process.env } });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr, '');
    const report = JSON.parse(result.stdout);
    assert.equal(report.status, 'pass');
    assert.equal(report.failed, 0);
  });
});

test('missing --base-url is a usage error with exit code 2', async () => {
  const env = { ...process.env };
  delete env.CMS_BASE_URL;
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [categoriesPath], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  assert.equal(result.code, 2);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Usage:/);
});
