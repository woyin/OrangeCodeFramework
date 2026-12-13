// Tests for the OrangeCMS positive workflow checks.
//
// A minimal in-process mock implements only the endpoints the workflow uses
// (login, category create, article create/read/list, transitions, public
// list/detail). Two deliberately broken variants prove that the new checks
// detect a reject that does not return the article to draft and an archive
// that leaves the article publicly visible.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { DEFAULT_USERS } from './cms-suite.mjs';
import { runWorkflow } from './cms-workflow.mjs';

const workflowPath = fileURLToPath(new URL('./cms-workflow.mjs', import.meta.url));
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
  const articleById = (id) => state.articles.find((article) => article.id === id);
  const articleView = (article) => {
    const view = {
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
    };
    return view;
  };
  const publicView = (article) => ({
    title: article.title,
    slug: article.slug,
    body: article.body,
    categoryId: article.categoryId,
    tags: [...article.tags],
    id: article.id,
    publishedAt: article.publishedAt,
  });
  const isPublic = (article) => (variant === 'archive-still-public'
    ? article.status === 'published' || article.status === 'archived'
    : article.status === 'published');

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
  const byUpdatedDesc = (a, b) => {
    if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  };
  const byPublishedDesc = (a, b) => {
    if (a.publishedAt !== b.publishedAt) return a.publishedAt > b.publishedAt ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  };
  const transitions = {
    submit: { from: 'draft', to: 'in_review', roles: ['author', 'editor', 'admin'] },
    approve: { from: 'in_review', to: 'published', roles: ['editor', 'admin'] },
    reject: { from: 'in_review', to: 'draft', roles: ['editor', 'admin'] },
    archive: { from: 'published', to: 'archived', roles: ['editor', 'admin'] },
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

    if (path === '/categories' && method === 'POST') {
      const current = requireSession();
      if (!current) return;
      if (!requireCsrf(current)) return;
      if (!requireRole(current, ['editor', 'admin'])) return;
      const category = { id: randomUUID(), name: body.name, slug: body.slug };
      state.categories.push(category);
      return reply(res, 201, category);
    }

    if (path === '/articles' && method === 'POST') {
      const current = requireSession();
      if (!current) return;
      if (!requireCsrf(current)) return;
      if (!state.categories.some((category) => category.id === body.categoryId)) return fail(res, 404, 'NOT_FOUND');
      if (state.articles.some((article) => article.slug === body.slug)) return fail(res, 409, 'SLUG_CONFLICT');
      const at = clock();
      const article = {
        id: randomUUID(),
        title: body.title,
        slug: body.slug,
        body: body.body,
        categoryId: body.categoryId,
        tags: [...body.tags],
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
      const status = url.searchParams.get('status');
      const q = url.searchParams.get('q');
      if (status) items = items.filter((article) => article.status === status);
      if (q) items = items.filter((article) => `${article.title} ${article.body}`.toLowerCase().includes(q.toLowerCase()));
      const page = paginate([...items].sort(byUpdatedDesc), url);
      if (page.error) return fail(res, 400, 'VALIDATION_ERROR');
      return reply(res, 200, { ...page, items: page.items.map(articleView) });
    }

    const articleMatch = /^\/articles\/([^/]+)$/.exec(path);
    if (articleMatch && method === 'GET') {
      const current = requireSession();
      if (!current) return;
      const article = articleById(decodeURIComponent(articleMatch[1]));
      if (!article) return fail(res, 404, 'NOT_FOUND');
      if (current.user.role === 'author' && article.authorId !== current.user.id) return fail(res, 404, 'NOT_FOUND');
      return reply(res, 200, articleView(article), { etag: `"${article.version}"` });
    }

    const transitionMatch = /^\/articles\/([^/]+)\/transition$/.exec(path);
    if (transitionMatch && method === 'POST') {
      const current = requireSession();
      if (!current) return;
      if (!requireCsrf(current)) return;
      const article = articleById(decodeURIComponent(transitionMatch[1]));
      if (!article) return fail(res, 404, 'NOT_FOUND');
      if (current.user.role === 'author' && article.authorId !== current.user.id) return fail(res, 404, 'NOT_FOUND');
      const rule = transitions[body?.action];
      if (!rule) return fail(res, 400, 'VALIDATION_ERROR');
      if (!requireRole(current, rule.roles)) return;
      const header = req.headers['if-match'];
      if (header === undefined) return fail(res, 428, 'PRECONDITION_REQUIRED');
      if (!/^"[1-9][0-9]*"$/.test(String(header))) return fail(res, 400, 'VALIDATION_ERROR');
      if (Number(String(header).slice(1, -1)) !== article.version) return fail(res, 409, 'VERSION_CONFLICT');
      if (article.status !== rule.from) return fail(res, 409, 'INVALID_STATE_TRANSITION');
      article.version += 1;
      article.updatedAt = clock();
      if (!(variant === 'reject-noop' && rule.to === 'draft')) article.status = rule.to;
      if (rule.to === 'published') article.publishedAt = clock();
      return reply(res, 200, articleView(article), { etag: `"${article.version}"` });
    }

    if (path === '/public/articles' && method === 'GET') {
      let items = state.articles.filter(isPublic);
      const q = url.searchParams.get('q');
      if (q) items = items.filter((article) => `${article.title} ${article.body}`.toLowerCase().includes(q.toLowerCase()));
      const page = paginate([...items].sort(byPublishedDesc), url);
      if (page.error) return fail(res, 400, 'VALIDATION_ERROR');
      return reply(res, 200, { ...page, items: page.items.map(publicView) });
    }

    const publicMatch = /^\/public\/articles\/([^/]+)$/.exec(path);
    if (publicMatch && method === 'GET') {
      const article = state.articles.find((entry) => entry.slug === decodeURIComponent(publicMatch[1]));
      if (!article || !isPublic(article)) return fail(res, 404, 'NOT_FOUND');
      return reply(res, 200, publicView(article));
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

test('conformant server passes every positive workflow check', async () => {
  const report = await withMock('conformant', (baseUrl) => runWorkflow({ baseUrl }));
  assert.deepEqual(report.checks.filter((entry) => entry.status === 'fail'), []);
  assert.equal(report.status, 'pass');
  assert.equal(report.failed, 0);
  assert.equal(report.passed, report.checks.length);
  assert.deepEqual(report.checks.map((entry) => entry.id), ['WF-01', 'WF-02', 'WF-03', 'WF-04', 'WF-05', 'WF-06', 'WF-07', 'WF-08', 'WF-09', 'WF-10']);
  assert.match(report.baseUrl, /\/api\/v1$/);
  for (const entry of report.checks) assert.equal(typeof entry.name, 'string');
});

test('a reject that keeps the article in_review fails WF-03', async () => {
  const report = await withMock('reject-noop', (baseUrl) => runWorkflow({ baseUrl }));
  assert.equal(report.status, 'fail');
  assert.ok(failedIds(report).includes('WF-03'), `expected WF-03 to fail, got ${failedIds(report).join(',')}`);
});

test('an archive that leaves the article publicly visible fails WF-08', async () => {
  const report = await withMock('archive-still-public', (baseUrl) => runWorkflow({ baseUrl }));
  assert.equal(report.status, 'fail');
  assert.ok(failedIds(report).includes('WF-08'), `expected WF-08 to fail, got ${failedIds(report).join(',')}`);
  assert.ok(!failedIds(report).includes('WF-06'), 'the published visibility check still passes in this variant');
});

test('missing --base-url is a usage error with exit code 2', async () => {
  const env = { ...process.env };
  delete env.CMS_BASE_URL;
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [workflowPath], { env });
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

