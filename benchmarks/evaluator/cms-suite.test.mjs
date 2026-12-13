// Tests for the OrangeCMS black-box acceptance suite.
//
// A lightweight in-process mock CMS proves two properties:
//   1. a conformant server passes every check and the CLI exits 0;
//   2. deliberately broken variants fail with the matching acceptance IDs.
//
// The mock implements the HTTP surface only. It shares no code with the suite
// beyond the documented seed credentials.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { DEFAULT_USERS } from './cms-suite.mjs';

const suitePath = fileURLToPath(new URL('./cms-suite.mjs', import.meta.url));
const API = '/api/v1';
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TAG = /^[a-z0-9][a-z0-9-]{0,39}$/;
const PROBLEM_TITLES = {
  INVALID_CREDENTIALS: 'Invalid credentials',
  SESSION_REVOKED: 'Session revoked',
  CSRF_INVALID: 'CSRF token invalid',
  FORBIDDEN: 'Forbidden',
  NOT_FOUND: 'Not found',
  VALIDATION_ERROR: 'Validation failed',
  UNSUPPORTED_MEDIA_TYPE: 'Unsupported media type',
  PRECONDITION_REQUIRED: 'Precondition required',
  VERSION_CONFLICT: 'Version conflict',
  SLUG_CONFLICT: 'Slug conflict',
  INVALID_STATE_TRANSITION: 'Invalid state transition',
  ARTICLE_NOT_EDITABLE: 'Article not editable',
  CATEGORY_IN_USE: 'Category in use',
  INTERNAL_ERROR: 'Internal error',
};

function escapeHtml(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function createMockCms({ variant = 'conformant' } = {}) {
  const clock = () => new Date().toISOString();
  const state = { users: [], sessions: new Map(), categories: [], articles: [], audit: [] };

  const seedRoles = { admin: 'admin', editor: 'editor', author: 'author', otherAuthor: 'author', disabled: 'author' };
  for (const [name, credentials] of Object.entries(DEFAULT_USERS)) {
    state.users.push({
      id: randomUUID(),
      email: credentials.email.toLowerCase(),
      displayName: name,
      role: seedRoles[name],
      active: name !== 'disabled',
      password: credentials.password,
      createdAt: clock(),
    });
  }

  const publicUser = (user) => ({
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    role: user.role,
    active: user.active,
    createdAt: user.createdAt,
  });

  const byDescThenId = (field) => (a, b) => {
    const left = a[field] ?? '';
    const right = b[field] ?? '';
    if (left !== right) return left > right ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  };
  const byNameThenId = (a, b) => {
    if (a.name !== b.name) return a.name < b.name ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  };

  const recordAudit = (user, action, targetType, targetId, requestId) => {
    if (variant === 'no-audit') return;
    state.audit.push({ id: randomUUID(), actorId: user.id, action, targetType, targetId, timestamp: clock(), requestId, details: {} });
  };

  const reply = (res, status, body, headers = {}) => {
    const text = body === undefined ? '' : JSON.stringify(body);
    if (body !== undefined) res.setHeader('content-type', 'application/json');
    res.setHeader('content-length', Buffer.byteLength(text));
    res.writeHead(status, headers);
    res.end(text);
  };

  const fail = (res, status, code, detail) => {
    const body = {
      type: `https://ocf.example/problems/${code.toLowerCase()}`,
      title: PROBLEM_TITLES[code] ?? 'Request failed',
      status,
      code,
      requestId: String(res.getHeader('x-request-id') ?? ''),
      ...(detail ? { detail } : {}),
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
    if (!Number.isInteger(page) || page < 1) return { error: 'page must be >= 1' };
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) return { error: 'pageSize must be 1..100' };
    const start = (page - 1) * pageSize;
    return { page, pageSize, total: items.length, items: items.slice(start, start + pageSize) };
  };

  const articleBySlug = (slug) => state.articles.find((article) => article.slug === slug);
  const articleById = (id) => state.articles.find((article) => article.id === id);
  const findUser = (id) => state.users.find((user) => user.id === id);

  const filterArticles = (items, url) => {
    const q = url.searchParams.get('q');
    const categoryId = url.searchParams.get('categoryId');
    const tag = url.searchParams.get('tag');
    const status = url.searchParams.get('status');
    return items.filter((article) => {
      if (status && article.status !== status) return false;
      if (categoryId && article.categoryId !== categoryId) return false;
      if (tag && !article.tags.includes(tag)) return false;
      if (q) {
        const haystack = `${article.title} ${article.body}`.toLowerCase();
        if (!haystack.includes(q.toLowerCase())) return false;
      }
      return true;
    });
  };

  const validateArticleInput = (input, ignoreId) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return 'body must be an object';
    const unknown = Object.keys(input).filter((key) => !['title', 'slug', 'body', 'categoryId', 'tags'].includes(key));
    if (unknown.length > 0) return `unknown keys: ${unknown.join(',')}`;
    for (const key of ['title', 'slug', 'body', 'categoryId', 'tags']) {
      if (!(key in input)) return `missing ${key}`;
    }
    if (typeof input.title !== 'string' || input.title.length < 1 || input.title.length > 160) return 'title out of bounds';
    if (typeof input.slug !== 'string' || input.slug.length < 1 || input.slug.length > 120 || !SLUG.test(input.slug)) return 'slug invalid';
    if (typeof input.body !== 'string' || input.body.length < 1 || input.body.length > 50000) return 'body out of bounds';
    if (typeof input.categoryId !== 'string' || input.categoryId.length === 0) return 'categoryId invalid';
    if (!Array.isArray(input.tags) || input.tags.length > 10) return 'tags out of bounds';
    const seen = new Set();
    for (const tag of input.tags) {
      if (typeof tag !== 'string' || !TAG.test(tag)) return 'tag must be strict lowercase';
      if (seen.has(tag)) return 'duplicate tag';
      seen.add(tag);
    }
    const clash = articleBySlug(input.slug);
    if (clash && clash.id !== ignoreId) return { conflict: 'SLUG_CONFLICT' };
    return null;
  };

  const isTagProblem = (message) => typeof message === 'string' && (message.includes('tag') || message.includes('tags'));

  async function route(req, res) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (!url.pathname.startsWith(API)) return fail(res, 404, 'NOT_FOUND', 'unknown route');
    const method = req.method ?? 'GET';
    const path = url.pathname.slice(API.length) || '/';
    const raw = method === 'GET' || method === 'HEAD' ? '' : await readRaw(req);
    const requestId = String(res.getHeader('x-request-id') ?? '');

    if (raw.length > 0 && !String(req.headers['content-type'] ?? '').startsWith('application/json')) {
      return fail(res, 415, 'UNSUPPORTED_MEDIA_TYPE', 'expected application/json');
    }
    const parsed = (() => {
      if (raw.length === 0) return { value: {} };
      try {
        return { value: JSON.parse(raw) };
      } catch {
        return { error: 'malformed JSON' };
      }
    })();
    const token = cookieValue(req.headers.cookie, 'ocf_session');
    const record = token ? state.sessions.get(token) : null;
    const user = record ? findUser(record.userId) : null;
    const session = record && !record.revoked && user && user.active ? { record, user } : null;

    const requireSession = () => {
      if (session) return session;
      if (record?.revoked) {
        fail(res, 401, 'SESSION_REVOKED');
        return null;
      }
      fail(res, 401, 'INVALID_CREDENTIALS');
      return null;
    };
    const requireCsrf = (current) => {
      if (variant === 'no-csrf') return true;
      if (String(req.headers['x-csrf-token'] ?? '') !== current.record.csrf) {
        fail(res, 403, 'CSRF_INVALID');
        return false;
      }
      return true;
    };
    const requireRole = (current, allowed) => {
      if (allowed.includes(current.user.role)) return true;
      fail(res, 403, 'FORBIDDEN');
      return false;
    };
    const requireIfMatch = (article) => {
      const header = req.headers['if-match'];
      if (header === undefined || String(header).length === 0) {
        fail(res, 428, 'PRECONDITION_REQUIRED', 'If-Match required');
        return null;
      }
      const match = /^"([1-9][0-9]*)"$/.exec(String(header));
      if (!match) {
        fail(res, 400, 'VALIDATION_ERROR', 'If-Match must be a quoted version');
        return null;
      }
      if (Number(match[1]) !== article.version) {
        fail(res, 409, 'VERSION_CONFLICT', 'stale If-Match');
        return null;
      }
      return Number(match[1]);
    };
    const visibilityGuard = (article, current) => {
      if (current.user.role === 'author' && article.authorId !== current.user.id) {
        fail(res, 404, 'NOT_FOUND');
        return false;
      }
      return true;
    };

    if (path === '/health/live' && method === 'GET') return reply(res, 200, { status: 'ok' });
    if (path === '/health/ready' && method === 'GET') return reply(res, 200, { status: 'ok' });

    if (path === '/auth/login' && method === 'POST') {
      if (parsed.error) return fail(res, 400, 'VALIDATION_ERROR', parsed.error);
      const email = String(parsed.value?.email ?? '').toLowerCase();
      const candidate = state.users.find((entry) => entry.email === email);
      if (!candidate || !candidate.active || candidate.password !== parsed.value?.password) {
        return fail(res, 401, 'INVALID_CREDENTIALS');
      }
      const tokenValue = randomUUID();
      const csrf = randomUUID();
      state.sessions.set(tokenValue, { userId: candidate.id, csrf, revoked: false });
      return reply(res, 200, { user: publicUser(candidate), csrfToken: csrf }, {
        'set-cookie': `ocf_session=${tokenValue}; Path=/; HttpOnly; SameSite=Lax`,
      });
    }

    if (path === '/auth/logout' && method === 'POST') {
      const current = requireSession();
      if (!current) return;
      if (!requireCsrf(current)) return;
      current.record.revoked = true;
      res.writeHead(204, { 'set-cookie': 'ocf_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0' });
      return res.end();
    }

    if (path === '/me' && method === 'GET') {
      const current = requireSession();
      if (!current) return;
      return reply(res, 200, { user: publicUser(current.user), csrfToken: current.record.csrf });
    }

    if (path === '/public/categories' && method === 'GET') {
      const page = paginate([...state.categories].sort(byNameThenId), url);
      if (page.error) return fail(res, 400, 'VALIDATION_ERROR', page.error);
      return reply(res, 200, page);
    }

    if (path === '/public/articles' && method === 'GET') {
      const visible = variant === 'leak-drafts'
        ? state.articles
        : state.articles.filter((article) => article.status === 'published');
      const page = paginate(filterArticles(visible, url).sort(byDescThenId('publishedAt')), url);
      if (page.error) return fail(res, 400, 'VALIDATION_ERROR', page.error);
      return reply(res, 200, {
        ...page,
        items: page.items.map((article) => ({
          title: escapeHtml(article.title),
          slug: article.slug,
          body: escapeHtml(article.body),
          categoryId: article.categoryId,
          tags: article.tags,
          id: article.id,
          publishedAt: article.publishedAt,
        })),
      });
    }

    const publicSlug = /^\/public\/articles\/([^/]+)$/.exec(path);
    if (publicSlug && method === 'GET') {
      const wanted = decodeURIComponent(publicSlug[1]);
      const article = state.articles.find((entry) => entry.slug === wanted);
      const visible = article && (variant === 'leak-drafts' || article.status === 'published');
      if (!visible) return fail(res, 404, 'NOT_FOUND', 'article not found');
      return reply(res, 200, {
        title: escapeHtml(article.title),
        slug: article.slug,
        body: escapeHtml(article.body),
        categoryId: article.categoryId,
        tags: article.tags,
        id: article.id,
        publishedAt: article.publishedAt,
      });
    }

    if (path === '/categories' && method === 'GET') {
      const current = requireSession();
      if (!current) return;
      const page = paginate([...state.categories].sort(byNameThenId), url);
      if (page.error) return fail(res, 400, 'VALIDATION_ERROR', page.error);
      return reply(res, 200, page);
    }

    if (path === '/categories' && method === 'POST') {
      const current = requireSession();
      if (!current) return;
      if (!requireCsrf(current)) return;
      if (!requireRole(current, ['editor', 'admin'])) return;
      if (parsed.error) return fail(res, 400, 'VALIDATION_ERROR', parsed.error);
      const input = parsed.value ?? {};
      const unknown = Object.keys(input).filter((key) => !['name', 'slug'].includes(key));
      if (unknown.length > 0) return fail(res, 400, 'VALIDATION_ERROR', 'unknown keys');
      if (typeof input.name !== 'string' || input.name.length < 1 || input.name.length > 100) return fail(res, 400, 'VALIDATION_ERROR', 'name invalid');
      if (typeof input.slug !== 'string' || !SLUG.test(input.slug) || input.slug.length > 120) return fail(res, 400, 'VALIDATION_ERROR', 'slug invalid');
      if (state.categories.some((category) => category.slug === input.slug)) return fail(res, 409, 'SLUG_CONFLICT');
      const category = { id: randomUUID(), name: input.name, slug: input.slug };
      state.categories.push(category);
      recordAudit(current.user, 'category.create', 'category', category.id, requestId);
      return reply(res, 201, category);
    }

    const categoryPath = /^\/categories\/([^/]+)$/.exec(path);
    if (categoryPath) {
      const current = requireSession();
      if (!current) return;
      if (!requireCsrf(current)) return;
      if (!requireRole(current, ['editor', 'admin'])) return;
      const id = decodeURIComponent(categoryPath[1]);
      const category = state.categories.find((entry) => entry.id === id);
      if (!category) return fail(res, 404, 'NOT_FOUND');
      if (method === 'PUT') {
        if (parsed.error) return fail(res, 400, 'VALIDATION_ERROR', parsed.error);
        const input = parsed.value ?? {};
        const unknown = Object.keys(input).filter((key) => !['name', 'slug'].includes(key));
        if (unknown.length > 0) return fail(res, 400, 'VALIDATION_ERROR', 'unknown keys');
        if (typeof input.name !== 'string' || input.name.length < 1 || input.name.length > 100) return fail(res, 400, 'VALIDATION_ERROR', 'name invalid');
        if (typeof input.slug !== 'string' || !SLUG.test(input.slug)) return fail(res, 400, 'VALIDATION_ERROR', 'slug invalid');
        if (state.categories.some((entry) => entry.slug === input.slug && entry.id !== id)) return fail(res, 409, 'SLUG_CONFLICT');
        category.name = input.name;
        category.slug = input.slug;
        recordAudit(current.user, 'category.update', 'category', id, requestId);
        return reply(res, 200, category);
      }
      if (method === 'DELETE') {
        if (state.articles.some((article) => article.categoryId === id)) return fail(res, 409, 'CATEGORY_IN_USE');
        state.categories = state.categories.filter((entry) => entry.id !== id);
        recordAudit(current.user, 'category.delete', 'category', id, requestId);
        res.writeHead(204);
        return res.end();
      }
      return fail(res, 404, 'NOT_FOUND');
    }

    if (path === '/users' && method === 'GET') {
      const current = requireSession();
      if (!current) return;
      if (!requireRole(current, ['admin'])) return;
      const page = paginate([...state.users].sort(byDescThenId('createdAt')).map(publicUser), url);
      if (page.error) return fail(res, 400, 'VALIDATION_ERROR', page.error);
      return reply(res, 200, page);
    }

    if (path === '/audit' && method === 'GET') {
      const current = requireSession();
      if (!current) return;
      if (!requireRole(current, ['admin'])) return;
      const page = paginate([...state.audit].sort(byDescThenId('timestamp')), url);
      if (page.error) return fail(res, 400, 'VALIDATION_ERROR', page.error);
      return reply(res, 200, page);
    }

    if (path === '/articles' && method === 'GET') {
      const current = requireSession();
      if (!current) return;
      const visible = current.user.role === 'author'
        ? state.articles.filter((article) => article.authorId === current.user.id)
        : state.articles;
      const page = paginate(filterArticles(visible, url).sort(byDescThenId('updatedAt')), url);
      if (page.error) return fail(res, 400, 'VALIDATION_ERROR', page.error);
      return reply(res, 200, page);
    }

    if (path === '/articles' && method === 'POST') {
      const current = requireSession();
      if (!current) return;
      if (!requireCsrf(current)) return;
      if (parsed.error) return fail(res, 400, 'VALIDATION_ERROR', parsed.error);
      const verdict = validateArticleInput(parsed.value);
      if (typeof verdict === 'object' && verdict !== null) return fail(res, 409, verdict.conflict);
      if (typeof verdict === 'string') {
        if (variant === 'tags-422' && isTagProblem(verdict)) return fail(res, 422, 'VALIDATION_ERROR', verdict);
        return fail(res, 400, 'VALIDATION_ERROR', verdict);
      }
      const input = parsed.value;
      if (!state.categories.some((category) => category.id === input.categoryId)) return fail(res, 404, 'NOT_FOUND', 'category not found');
      const timestamp = clock();
      const article = {
        title: input.title,
        slug: input.slug,
        body: input.body,
        categoryId: input.categoryId,
        tags: input.tags,
        id: randomUUID(),
        authorId: current.user.id,
        status: 'draft',
        version: 1,
        createdAt: timestamp,
        updatedAt: timestamp,
        publishedAt: null,
      };
      state.articles.push(article);
      recordAudit(current.user, 'article.create', 'article', article.id, requestId);
      return reply(res, 201, article, { etag: '"1"' });
    }

    const articlePath = /^\/articles\/([^/]+)$/.exec(path);
    if (articlePath) {
      const current = requireSession();
      if (!current) return;
      const id = decodeURIComponent(articlePath[1]);
      const article = articleById(id);
      if (!article) return fail(res, 404, 'NOT_FOUND');
      if (!visibilityGuard(article, current)) return;
      if (method === 'GET') return reply(res, 200, article, { etag: `"${article.version}"` });

      if (!requireCsrf(current)) return;
      if (method === 'PUT') {
        const version = requireIfMatch(article);
        if (version === null) return;
        if (parsed.error) return fail(res, 400, 'VALIDATION_ERROR', parsed.error);
        const verdict = validateArticleInput(parsed.value, id);
        if (typeof verdict === 'object' && verdict !== null) return fail(res, 409, verdict.conflict);
        if (typeof verdict === 'string') {
          if (variant === 'tags-422' && isTagProblem(verdict)) return fail(res, 422, 'VALIDATION_ERROR', verdict);
          return fail(res, 400, 'VALIDATION_ERROR', verdict);
        }
        if (article.status !== 'draft') return fail(res, 409, 'ARTICLE_NOT_EDITABLE');
        const input = parsed.value;
        if (!state.categories.some((category) => category.id === input.categoryId)) return fail(res, 404, 'NOT_FOUND', 'category not found');
        Object.assign(article, {
          title: input.title,
          slug: input.slug,
          body: input.body,
          categoryId: input.categoryId,
          tags: input.tags,
          version: article.version + 1,
          updatedAt: clock(),
        });
        recordAudit(current.user, 'article.update', 'article', article.id, requestId);
        return reply(res, 200, article, { etag: `"${article.version}"` });
      }
      if (method === 'DELETE') {
        const version = requireIfMatch(article);
        if (version === null) return;
        if (article.status !== 'draft') return fail(res, 409, 'ARTICLE_NOT_EDITABLE');
        state.articles = state.articles.filter((entry) => entry.id !== article.id);
        recordAudit(current.user, 'article.delete', 'article', article.id, requestId);
        res.writeHead(204);
        return res.end();
      }
      return fail(res, 404, 'NOT_FOUND');
    }

    const transitionPath = /^\/articles\/([^/]+)\/transition$/.exec(path);
    if (transitionPath && method === 'POST') {
      const current = requireSession();
      if (!current) return;
      if (!requireCsrf(current)) return;
      const id = decodeURIComponent(transitionPath[1]);
      const article = articleById(id);
      if (!article) return fail(res, 404, 'NOT_FOUND');
      if (!visibilityGuard(article, current)) return;
      const version = requireIfMatch(article);
      if (version === null) return;
      if (parsed.error) return fail(res, 400, 'VALIDATION_ERROR', parsed.error);
      const action = parsed.value?.action;
      if (!['submit', 'approve', 'reject', 'archive'].includes(action)) return fail(res, 400, 'VALIDATION_ERROR', 'action invalid');
      const unknown = Object.keys(parsed.value ?? {}).filter((key) => key !== 'action');
      if (unknown.length > 0) return fail(res, 400, 'VALIDATION_ERROR', 'unknown keys');

      const editorAction = action !== 'submit';
      if (editorAction && !['editor', 'admin'].includes(current.user.role)) return fail(res, 403, 'FORBIDDEN');

      const transitions = {
        submit: { from: 'draft', to: 'in_review', audit: 'article.submit' },
        approve: { from: 'in_review', to: 'published', audit: 'article.approve' },
        reject: { from: 'in_review', to: 'draft', audit: 'article.reject' },
        archive: { from: 'published', to: 'archived', audit: 'article.archive' },
      };
      const rule = transitions[action];
      if (article.status !== rule.from) return fail(res, 409, 'INVALID_STATE_TRANSITION');
      article.status = rule.to;
      article.version += 1;
      article.updatedAt = clock();
      if (rule.to === 'published') article.publishedAt = clock();
      recordAudit(current.user, rule.audit, 'article', article.id, requestId);
      return reply(res, 200, article, { etag: `"${article.version}"` });
    }

    return fail(res, 404, 'NOT_FOUND', 'unknown route');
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
    server,
    listen: () => new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
    }),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function suiteEnv() {
  const env = { ...process.env };
  const mapping = {
    admin: ['CMS_ADMIN_EMAIL', 'CMS_ADMIN_PASSWORD'],
    editor: ['CMS_EDITOR_EMAIL', 'CMS_EDITOR_PASSWORD'],
    author: ['CMS_AUTHOR_EMAIL', 'CMS_AUTHOR_PASSWORD'],
    otherAuthor: ['CMS_AUTHOR2_EMAIL', 'CMS_AUTHOR2_PASSWORD'],
    disabled: ['CMS_DISABLED_EMAIL', 'CMS_DISABLED_PASSWORD'],
  };
  delete env.CMS_BASE_URL;
  delete env.CMS_USER_PASSWORD;
  for (const [role, [emailVar, passwordVar]] of Object.entries(mapping)) {
    env[emailVar] = DEFAULT_USERS[role].email;
    env[passwordVar] = DEFAULT_USERS[role].password;
  }
  return env;
}

function runSuiteCli(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [suitePath, ...args], { env: suiteEnv() });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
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

test('conformant server passes every check and exits 0', async () => {
  const result = await withMock('conformant', (baseUrl) => runSuiteCli(['--base-url', baseUrl, '--json']));
  const report = JSON.parse(result.stdout);
  assert.equal(result.code, 0, `suite failed:\n${result.stdout}\n${result.stderr}`);
  assert.equal(report.schemaVersion, '1.0');
  assert.equal(report.status, 'pass');
  assert.equal(report.failed, 0);
  assert.equal(report.passed, report.checks.length);
  assert.deepEqual(Object.keys(report), ['schemaVersion', 'status', 'baseUrl', 'passed', 'failed', 'checks']);
  assert.match(report.baseUrl, /\/api\/v1$/);
  for (const entry of report.checks) {
    assert.match(entry.id, /^CMS-\d{2}\.\d{2}$/);
    assert.equal(typeof entry.name, 'string');
    assert.equal(entry.status, 'pass');
  }
  const ids = report.checks.map((entry) => entry.id);
  for (const required of ['CMS-01.01', 'CMS-02.02', 'CMS-03.02', 'CMS-04.06', 'CMS-05.02', 'CMS-06.04', 'CMS-07.06', 'CMS-08.02', 'CMS-09.06', 'CMS-11.02', 'CMS-12.04', 'CMS-14.06']) {
    assert.ok(ids.includes(required), `missing acceptance check ${required}`);
  }
  assert.equal(result.stderr, '');
});

test('server without CSRF enforcement fails with the CSRF checks', async () => {
  const result = await withMock('no-csrf', (baseUrl) => runSuiteCli(['--base-url', baseUrl, '--json']));
  const report = JSON.parse(result.stdout);
  assert.equal(result.code, 1);
  assert.equal(report.status, 'fail');
  assert.ok(report.failed > 0, 'a non-conformant server must fail at least one check');
  const failedIds = report.checks.filter((entry) => entry.status === 'fail').map((entry) => entry.id);
  assert.ok(failedIds.includes('CMS-14.01'), `expected CMS-14.01 to fail, got ${failedIds.join(',')}`);
  assert.ok(failedIds.includes('CMS-14.02'), `expected CMS-14.02 to fail, got ${failedIds.join(',')}`);
  const detail = report.checks.find((entry) => entry.id === 'CMS-14.01').detail;
  assert.match(detail, /expected HTTP 403, got POST \/articles -> 201/);
});

test('server answering 422 for invalid tags fails the validation checks', async () => {
  const result = await withMock('tags-422', (baseUrl) => runSuiteCli(['--base-url', baseUrl, '--json']));
  const report = JSON.parse(result.stdout);
  assert.equal(result.code, 1);
  assert.equal(report.status, 'fail');
  const failedIds = report.checks.filter((entry) => entry.status === 'fail').map((entry) => entry.id);
  assert.ok(failedIds.includes('CMS-05.02'), `expected CMS-05.02 to fail, got ${failedIds.join(',')}`);
  assert.ok(failedIds.includes('CMS-14.04') === false, 'malformed JSON still answers 400 in this variant');
  const detail = report.checks.find((entry) => entry.id === 'CMS-05.02').detail;
  assert.match(detail, /422/);
});

test('server leaking draft articles fails the public visibility checks', async () => {
  const result = await withMock('leak-drafts', (baseUrl) => runSuiteCli(['--base-url', baseUrl, '--json']));
  const report = JSON.parse(result.stdout);
  assert.equal(result.code, 1);
  assert.equal(report.status, 'fail');
  const failedIds = report.checks.filter((entry) => entry.status === 'fail').map((entry) => entry.id);
  for (const expected of ['CMS-03.01', 'CMS-03.02', 'CMS-03.03', 'CMS-03.05']) {
    assert.ok(failedIds.includes(expected), `expected ${expected} to fail, got ${failedIds.join(',')}`);
  }
});

test('server without audit persistence fails the audit checks', async () => {
  const result = await withMock('no-audit', (baseUrl) => runSuiteCli(['--base-url', baseUrl, '--json']));
  const report = JSON.parse(result.stdout);
  assert.equal(result.code, 1);
  const failedIds = report.checks.filter((entry) => entry.status === 'fail').map((entry) => entry.id);
  assert.ok(failedIds.includes('CMS-11.03'), `expected CMS-11.03 to fail, got ${failedIds.join(',')}`);
  assert.ok(failedIds.includes('CMS-11.05'), `expected CMS-11.05 to fail, got ${failedIds.join(',')}`);
});

test('missing --base-url is a usage error with exit code 2', async () => {
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [suitePath], { env: suiteEnv() });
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
