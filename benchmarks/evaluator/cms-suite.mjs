#!/usr/bin/env node
// OrangeCMS benchmark acceptance suite (M4 independent external evaluator).
//
// Black-box HTTP checks derived from the frozen benchmark contract:
//   - benchmark/01-cms-spec.md   (spec rev 0.3.0-draft, acceptance matrix CMS-01..15)
//   - benchmark/cms.openapi.json (wire contract, server base path /api/v1)
//
// The suite never imports application code. It only talks HTTP, writes a JSON
// report to stdout, and exits 0 only when every check passes.

import { pathToFileURL } from 'node:url';

const REPORT_SCHEMA_VERSION = '1.0';
const DEFAULT_BASE_PATH = '/api/v1';
const DEFAULT_TIMEOUT_MS = 15_000;

export const USAGE = `Usage: node benchmarks/evaluator/cms-suite.mjs --base-url <url> [--json] [--timeout-ms <ms>]

Runs the OrangeCMS black-box acceptance suite (CMS-01..CMS-12, CMS-14) against a
running server and writes a JSON report to stdout.

Options:
  --base-url <url>    Server origin at or above /api/v1 (required, or CMS_BASE_URL)
  --json              Suppress the human-readable progress lines on stderr
  --timeout-ms <ms>   Per-request timeout in milliseconds (default ${DEFAULT_TIMEOUT_MS})
  --help              Show this message

Credentials. Defaults match the seed described in benchmark/01-cms-spec.md section 2
(two admins, two editors, four authors, one disabled user), one account per role:
  CMS_ADMIN_EMAIL      / CMS_ADMIN_PASSWORD
  CMS_EDITOR_EMAIL     / CMS_EDITOR_PASSWORD
  CMS_AUTHOR_EMAIL     / CMS_AUTHOR_PASSWORD
  CMS_AUTHOR2_EMAIL    / CMS_AUTHOR2_PASSWORD
  CMS_DISABLED_EMAIL   / CMS_DISABLED_PASSWORD
  CMS_USER_PASSWORD    shared password for every role when a role password is absent`;

export const DEFAULT_USERS = Object.freeze({
  admin: { email: 'admin@example.com', password: 'Benchmark-Passw0rd-1' },
  editor: { email: 'editor@example.com', password: 'Benchmark-Passw0rd-1' },
  author: { email: 'author@example.com', password: 'Benchmark-Passw0rd-1' },
  otherAuthor: { email: 'author2@example.com', password: 'Benchmark-Passw0rd-1' },
  disabled: { email: 'disabled@example.com', password: 'Benchmark-Passw0rd-1' },
});

const ROLE_ENV = {
  admin: ['CMS_ADMIN_EMAIL', 'CMS_ADMIN_PASSWORD'],
  editor: ['CMS_EDITOR_EMAIL', 'CMS_EDITOR_PASSWORD'],
  author: ['CMS_AUTHOR_EMAIL', 'CMS_AUTHOR_PASSWORD'],
  otherAuthor: ['CMS_AUTHOR2_EMAIL', 'CMS_AUTHOR2_PASSWORD'],
  disabled: ['CMS_DISABLED_EMAIL', 'CMS_DISABLED_PASSWORD'],
};

export class UsageError extends Error {}

export function resolveUsers(env = process.env) {
  const users = {};
  for (const [role, defaults] of Object.entries(DEFAULT_USERS)) {
    const [emailVar, passwordVar] = ROLE_ENV[role];
    users[role] = {
      email: env[emailVar] || defaults.email,
      password: env[passwordVar] || env.CMS_USER_PASSWORD || defaults.password,
    };
  }
  return users;
}

export function normalizeBaseUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new UsageError(`invalid --base-url: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UsageError(`--base-url must use http or https: ${raw}`);
  }
  const prefix = url.pathname.replace(/\/+$/, '');
  const base = prefix.endsWith(DEFAULT_BASE_PATH) ? prefix : `${prefix}${DEFAULT_BASE_PATH}`;
  return `${url.origin}${base}`;
}

export function parseArgs(argv, env = process.env) {
  const options = {
    baseUrl: env.CMS_BASE_URL || null,
    json: false,
    timeoutMs: Number(env.CMS_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS),
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') {
      options.json = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--base-url' || arg === '--timeout-ms') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} requires a value`);
      index += 1;
      if (arg === '--base-url') options.baseUrl = value;
      else options.timeoutMs = Number(value);
    } else if (arg.startsWith('--base-url=')) {
      options.baseUrl = arg.slice('--base-url='.length);
    } else if (arg.startsWith('--timeout-ms=')) {
      options.timeoutMs = Number(arg.slice('--timeout-ms='.length));
    } else {
      throw new UsageError(`unknown argument: ${arg}`);
    }
  }
  if (options.help) return options;
  if (!options.baseUrl) throw new UsageError('missing --base-url <url>');
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new UsageError(`invalid timeout: ${options.timeoutMs}`);
  }
  options.baseUrl = normalizeBaseUrl(options.baseUrl);
  return options;
}

const P = {
  login: '/auth/login',
  logout: '/auth/logout',
  publicArticles: '/public/articles',
  publicArticle: (slug) => `/public/articles/${encodeURIComponent(slug)}`,
  publicCategories: '/public/categories',
  articles: '/articles',
  article: (id) => `/articles/${encodeURIComponent(id)}`,
  transition: (id) => `/articles/${encodeURIComponent(id)}/transition`,
  categories: '/categories',
  category: (id) => `/categories/${encodeURIComponent(id)}`,
  users: '/users',
};

const ARTICLE_KEYS = ['title', 'slug', 'body', 'categoryId', 'tags', 'id', 'authorId', 'status', 'version', 'createdAt', 'updatedAt', 'publishedAt'];
const PUBLIC_ARTICLE_KEYS = ['title', 'slug', 'body', 'categoryId', 'tags', 'id', 'publishedAt'];
const CATEGORY_KEYS = ['id', 'name', 'slug'];
const AUDIT_KEYS = ['id', 'actorId', 'action', 'targetType', 'targetId', 'timestamp', 'requestId', 'details'];
const PROBLEM_KEYS = ['type', 'title', 'status', 'code', 'requestId', 'detail'];
const AUDIT_ACTIONS = [
  'article.create', 'article.update', 'article.delete', 'article.submit', 'article.approve',
  'article.reject', 'article.archive', 'category.create', 'category.update', 'category.delete',
  'user.create', 'user.activate', 'user.deactivate',
];
const AUDIT_TARGET_TYPES = ['article', 'category', 'user'];
const SESSION_CODES_401 = ['INVALID_CREDENTIALS', 'SESSION_REVOKED'];

// The v0.3 OpenAPI is the canonical wire contract. A few endpoint names differ
// between the OpenAPI document and the acceptance matrix wording, so the suite
// probes the canonical path first and falls back to the documented alias.
const CANDIDATES = {
  live: ['/health/live', '/healthz'],
  ready: ['/health/ready', '/readyz'],
  me: ['/me', '/auth/me'],
  audit: ['/audit', '/audit-events'],
};

class Session {
  constructor(role) {
    this.role = role;
    this.cookies = new Map();
    this.csrfToken = null;
    this.user = null;
  }

  cookieHeader() {
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
  }

  absorb(setCookies) {
    for (const raw of setCookies) {
      const [pair] = String(raw).split(';');
      const separator = pair.indexOf('=');
      if (separator <= 0) continue;
      const name = pair.slice(0, separator).trim();
      const value = pair.slice(separator + 1).trim();
      if (value === '') this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }
}

export async function send(ctx, session, method, path, options = {}) {
  const headers = {
    accept: options.accept ?? 'application/json, application/problem+json',
  };
  let body;
  if (options.body !== undefined) {
    headers['content-type'] = options.contentType ?? 'application/json';
    body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
  }
  const cookieHeader = options.cookieHeader !== undefined ? options.cookieHeader : session?.cookieHeader() ?? '';
  if (cookieHeader) headers.cookie = cookieHeader;
  const csrf = options.csrf ?? 'auto';
  const mutating = method !== 'GET' && method !== 'HEAD';
  if (csrf === 'auto') {
    if (mutating && session?.csrfToken) headers['x-csrf-token'] = session.csrfToken;
  } else if (typeof csrf === 'string' && csrf !== 'omit') {
    headers['x-csrf-token'] = csrf;
  }
  Object.assign(headers, options.headers ?? {});

  let response;
  try {
    response = await fetch(`${ctx.baseUrl}${path}`, {
      method,
      headers,
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(ctx.timeoutMs),
    });
  } catch (error) {
    throw new Error(`${method} ${path} failed: ${error.message}`);
  }
  const text = await response.text();
  const setCookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : (response.headers.get('set-cookie') ? [response.headers.get('set-cookie')] : []);
  session?.absorb(setCookies);
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return {
    method,
    path,
    status: response.status,
    headers: response.headers,
    text,
    json,
    contentType: response.headers.get('content-type') ?? '',
    setCookies,
    requestId: response.headers.get('x-request-id'),
  };
}

function memo(fn) {
  let started = false;
  let promise;
  return () => {
    if (!started) {
      started = true;
      promise = Promise.resolve().then(fn);
    }
    return promise;
  };
}

export function createContext({ baseUrl, timeoutMs = DEFAULT_TIMEOUT_MS, users = resolveUsers() }) {
  const accounts = new Map();
  const ctx = {
    baseUrl,
    timeoutMs,
    users,
    runId: Date.now().toString(36),
    resolved: {},
    state: {},
  };

  ctx.account = (role) => {
    if (!accounts.has(role)) accounts.set(role, loginAccount(ctx, role));
    return accounts.get(role);
  };

  ctx.session = async (role) => (await ctx.account(role)).session;

  ctx.path = (key, session) => resolvePath(ctx, key, session);

  ctx.fixtures = createFixtures(ctx);
  return ctx;
}

async function loginAccount(ctx, role) {
  const credentials = ctx.users[role];
  const session = new Session(role);
  const res = await send(ctx, session, 'POST', P.login, { body: { email: credentials.email, password: credentials.password } });
  if (res.status !== 200 || !res.json || typeof res.json.csrfToken !== 'string') {
    throw new Error(`login ${role} (${credentials.email}) failed: ${describe(res)}`);
  }
  session.csrfToken = res.json.csrfToken;
  session.user = res.json.user ?? null;
  return { session, res, body: res.json };
}

async function resolvePath(ctx, key, session) {
  if (!ctx.resolved[key]) {
    ctx.resolved[key] = (async () => {
      const tried = [];
      for (const candidate of CANDIDATES[key]) {
        const res = await send(ctx, session ?? null, 'GET', candidate, {});
        tried.push(`${candidate} -> ${res.status}`);
        const found = key === 'live' || key === 'ready'
          ? res.status === 200 && res.json?.status === 'ok'
          : res.status === 200;
        if (found) return candidate;
      }
      throw new Error(`no supported path for ${key}: ${tried.join(', ')}`);
    })();
  }
  return ctx.resolved[key];
}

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
  rec.ok(typeof problem.type === 'string' && problem.type.length > 0, `${label}: problem.type missing`);
  rec.ok(typeof problem.title === 'string' && problem.title.length > 0, `${label}: problem.title missing`);
  rec.ok(typeof problem.requestId === 'string' && problem.requestId.length > 0, `${label}: problem.requestId missing`);
  rec.ok(typeof res.requestId === 'string' && res.requestId.length > 0, `${label}: X-Request-ID header missing`);
  if (typeof res.requestId === 'string' && problem.requestId) {
    rec.eq(problem.requestId, res.requestId, `${label}: problem.requestId must equal X-Request-ID`);
  }
  const extra = Object.keys(problem).filter((key) => !PROBLEM_KEYS.includes(key));
  rec.ok(extra.length === 0, `${label}: problem has unexpected keys ${extra.join(',')}`);
  return problem;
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

function expectEtag(rec, res, version, label) {
  const etag = res.headers.get('etag');
  rec.eq(etag, `"${version}"`, `${label}: ETag`);
}

function timeOf(value) {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function assertDescThenIdAsc(rec, items, field, label) {
  for (let index = 1; index < items.length; index += 1) {
    const previous = items[index - 1];
    const current = items[index];
    const before = timeOf(previous[field]);
    const after = timeOf(current[field]);
    if (before === null || after === null) {
      rec.ok(false, `${label}: ${field} is not an RFC3339 timestamp on item ${index}`);
      return;
    }
    if (before < after) {
      rec.ok(false, `${label}: ${field} order violated at ${index} (${previous[field]} < ${current[field]})`);
      return;
    }
    if (before === after && previous.id > current.id) {
      rec.ok(false, `${label}: id asc tie-break violated at ${index} (${previous.id} > ${current.id})`);
      return;
    }
  }
  rec.note(`${label}: ${items.length} items sorted by ${field} desc, id asc`);
}

function assertAscThenIdAsc(rec, items, field, label) {
  for (let index = 1; index < items.length; index += 1) {
    const previous = items[index - 1];
    const current = items[index];
    if (previous[field] > current[field]) {
      rec.ok(false, `${label}: ${field} order violated at ${index} (${previous[field]} > ${current[field]})`);
      return;
    }
    if (previous[field] === current[field] && previous.id > current.id) {
      rec.ok(false, `${label}: id asc tie-break violated at ${index}`);
      return;
    }
  }
}

function expectPage(rec, body, label) {
  if (!body) return;
  expectExactKeys(rec, body, ['items', 'total', 'page', 'pageSize'], label);
  rec.ok(Array.isArray(body.items), `${label}: items must be an array`);
  rec.ok(Number.isInteger(body.total), `${label}: total must be an integer`);
  rec.ok(Number.isInteger(body.page), `${label}: page must be an integer`);
  rec.ok(Number.isInteger(body.pageSize), `${label}: pageSize must be an integer`);
}

function createFixtures(ctx) {
  const fixtures = {};

  fixtures.category = memo(async () => {
    const editor = await ctx.session('editor');
    const res = await send(ctx, editor, 'POST', P.categories, {
      body: { name: `Bench Category ${ctx.runId}`, slug: `bench-cat-${ctx.runId}` },
    });
    if (res.status !== 201 || !res.json?.id) throw new Error(`fixture category failed: ${describe(res)}`);
    return { res, category: res.json };
  });

  fixtures.spareCategory = memo(async () => {
    const editor = await ctx.session('editor');
    const res = await send(ctx, editor, 'POST', P.categories, {
      body: { name: `Spare Category ${ctx.runId}`, slug: `spare-cat-${ctx.runId}` },
    });
    if (res.status !== 201 || !res.json?.id) throw new Error(`fixture spare category failed: ${describe(res)}`);
    return { res, category: res.json };
  });

  const createDraft = async (role, prefix, overrides = {}) => {
    const session = await ctx.session(role);
    const { category } = await fixtures.category();
    const payload = {
      title: `Draft ${prefix} ${ctx.runId}`,
      slug: `${prefix}-${ctx.runId}`,
      body: `Body for ${prefix} ${ctx.runId}`,
      categoryId: category.id,
      tags: [`draft-${prefix}`],
      ...overrides,
    };
    const res = await send(ctx, session, 'POST', P.articles, { body: payload });
    if (res.status !== 201 || !res.json?.id) throw new Error(`fixture draft ${prefix} failed: ${describe(res)}`);
    return { res, article: res.json, payload };
  };

  const transition = async (role, id, action, version) => {
    const session = await ctx.session(role);
    const res = await send(ctx, session, 'POST', P.transition(id), {
      body: { action },
      headers: { 'if-match': `"${version}"` },
    });
    if (res.status !== 200 || !res.json?.id) throw new Error(`fixture transition ${action} failed: ${describe(res)}`);
    return res.json;
  };

  const publish = async (role, prefix, overrides = {}, { archive = false } = {}) => {
    const draft = await createDraft(role, prefix, overrides);
    const submitted = await transition(role, draft.article.id, 'submit', draft.article.version);
    const approved = await transition('editor', draft.article.id, 'approve', submitted.version);
    if (!archive) return approved;
    return transition('editor', draft.article.id, 'archive', approved.version);
  };

  fixtures.mainDraft = memo(() => createDraft('author', 'main-draft'));
  fixtures.lockDraft = memo(() => createDraft('author', 'lock-draft'));
  fixtures.deleteDraft = memo(() => createDraft('author', 'delete-draft'));
  fixtures.otherAuthorDraft = memo(() => createDraft('otherAuthor', 'other-draft'));

  fixtures.publicSet = memo(async () => {
    const alphaTag = `alpha-${ctx.runId}`;
    const betaTag = `beta-${ctx.runId}`;
    const token = `zz${ctx.runId}`;
    const pubA = await publish('otherAuthor', 'pub-alpha', { title: `Public Alpha ${token}`, tags: [alphaTag] });
    const pubB = await publish('author', 'pub-beta', { title: `Public Beta ${ctx.runId}`, tags: [betaTag] });
    const archived = await publish('author', 'pub-archived', { title: `Archived ${ctx.runId}` }, { archive: true });
    const xss = await publish('author', 'pub-xss', {
      title: `XSS ${ctx.runId}`,
      body: 'Safe prefix <script>alert("xss")</script> <img src=x onerror=alert(1)> safe suffix',
    });
    return { alphaTag, betaTag, token, pubA, pubB, archived, xss };
  });

  return fixtures;
}

const CHECKS = [];

function check(id, name, run) {
  CHECKS.push({ id, name, run });
}

function expectDenied(rec, res, label, allowedStatuses = [403, 404], allowedCodes = ['FORBIDDEN', 'NOT_FOUND']) {
  if (!rec.ok(allowedStatuses.includes(res.status), `${label}: expected HTTP ${allowedStatuses.join('|')}, got ${describe(res)}`)) {
    return null;
  }
  const problem = problemOf(res);
  if (!problem) {
    rec.ok(false, `${label}: expected application/problem+json, got "${res.contentType || 'no content-type'}"`);
    return null;
  }
  rec.ok(allowedCodes.includes(problem.code), `${label}: expected code ${allowedCodes.join('|')}, got ${problem.code}`);
  rec.eq(problem.status, res.status, `${label}: problem.status`);
  rec.ok(typeof res.requestId === 'string' && res.requestId.length > 0, `${label}: X-Request-ID header missing`);
  rec.note(`${label}: ${res.status} ${problem.code}`);
  return problem;
}

async function freshSession(ctx, role) {
  const { session } = await loginAccount(ctx, role);
  return session;
}

async function articleBody(ctx, overrides = {}) {
  const { category } = await ctx.fixtures.category();
  return {
    title: `Suite ${ctx.runId}`,
    slug: `suite-${ctx.runId}`,
    body: `Suite body ${ctx.runId}`,
    categoryId: category.id,
    tags: [`suite-${ctx.runId}`],
    ...overrides,
  };
}

// ---------------------------------------------------------------- CMS-01 ----

check('CMS-01.01', 'Liveness reports process health as application/json with X-Request-ID', async (ctx, rec) => {
  const path = await ctx.path('live', null);
  const res = await send(ctx, null, 'GET', path, {});
  const body = expectJson(rec, res, 200, 'liveness');
  if (body) {
    expectExactKeys(rec, body, ['status'], 'liveness body');
    rec.eq(body.status, 'ok', 'liveness body.status');
  }
  rec.ok(res.contentType.includes('application/json'), `liveness: expected application/json, got "${res.contentType}"`);
  rec.ok(typeof res.requestId === 'string' && res.requestId.length > 0, 'liveness: X-Request-ID header missing');
  rec.note(`path ${path}`);
});

check('CMS-01.02', 'Readiness reports database readiness as application/json with X-Request-ID', async (ctx, rec) => {
  const path = await ctx.path('ready', null);
  const first = await send(ctx, null, 'GET', path, {});
  const body = expectJson(rec, first, 200, 'readiness');
  if (body) {
    expectExactKeys(rec, body, ['status'], 'readiness body');
    rec.eq(body.status, 'ok', 'readiness body.status');
  }
  rec.ok(typeof first.requestId === 'string' && first.requestId.length > 0, 'readiness: X-Request-ID header missing');
  const second = await send(ctx, null, 'GET', path, {});
  rec.eq(second.status, 200, 'readiness must stay ready on a repeated probe');
  rec.note(`path ${path}`);
});

check('CMS-01.03', 'Unknown API routes answer with the RFC 9457 problem envelope', async (ctx, rec) => {
  const res = await send(ctx, null, 'GET', `/__cms-suite-unknown-${ctx.runId}`, {});
  expectProblem(rec, res, 404, ['NOT_FOUND'], 'unknown route');
});

// ---------------------------------------------------------------- CMS-02 ----

check('CMS-02.01', 'Admin login returns the session view, a CSRF token and no credential material', async (ctx, rec) => {
  const { res, body } = await ctx.account('admin');
  const session = expectJson(rec, res, 200, 'login');
  if (!session) return;
  expectExactKeys(rec, session, ['user', 'csrfToken'], 'login body');
  rec.ok(typeof session.csrfToken === 'string' && session.csrfToken.length > 0, 'login: csrfToken must be a non-empty string');
  rec.ok(res.setCookies.length > 0, 'login: Set-Cookie header missing');
  expectExactKeys(rec, session.user, ['id', 'email', 'displayName', 'role', 'active', 'createdAt'], 'login user');
  rec.eq(session.user?.role, 'admin', 'login user.role');
  rec.eq(String(session.user?.email ?? '').toLowerCase(), ctx.users.admin.email.toLowerCase(), 'login user.email');
  rec.eq(session.user?.active, true, 'login user.active');
  const serialized = String(res.text).toLowerCase();
  for (const forbidden of ['password', 'hash', 'salt', 'secret']) {
    rec.ok(!serialized.includes(forbidden), `login: response body leaks "${forbidden}"`);
  }
  const cookie = res.setCookies[0] ?? '';
  rec.ok(/httponly/i.test(cookie), `login: session cookie must be HttpOnly, got "${cookie}"`);
  rec.ok(/samesite=(lax|strict)/i.test(cookie), `login: session cookie must set SameSite=Lax or stricter, got "${cookie}"`);
  void body;
});

check('CMS-02.02', 'Login with an unknown email answers 401 INVALID_CREDENTIALS, never 403', async (ctx, rec) => {
  const probe = new Session('probe');
  const res = await send(ctx, probe, 'POST', P.login, {
    body: { email: `unknown-${ctx.runId}@example.com`, password: ctx.users.author.password },
    csrf: 'omit',
  });
  expectProblem(rec, res, 401, ['INVALID_CREDENTIALS'], 'login unknown email');
  rec.ok(res.status !== 403, 'login unknown email: anti-enumeration forbids 403');
});

check('CMS-02.03', 'Login with a wrong password answers 401 INVALID_CREDENTIALS, never 403', async (ctx, rec) => {
  const probe = new Session('probe');
  const res = await send(ctx, probe, 'POST', P.login, {
    body: { email: ctx.users.author.email, password: `wrong-${ctx.runId}-password` },
    csrf: 'omit',
  });
  expectProblem(rec, res, 401, ['INVALID_CREDENTIALS'], 'login wrong password');
  rec.ok(res.status !== 403, 'login wrong password: anti-enumeration forbids 403');
});

check('CMS-02.04', 'Login with a disabled account answers 401 INVALID_CREDENTIALS, never 403', async (ctx, rec) => {
  const probe = new Session('probe');
  const res = await send(ctx, probe, 'POST', P.login, {
    body: { email: ctx.users.disabled.email, password: ctx.users.disabled.password },
    csrf: 'omit',
  });
  expectProblem(rec, res, 401, ['INVALID_CREDENTIALS'], 'login disabled account');
  rec.ok(res.setCookies.length === 0, 'login disabled account: must not issue a session cookie');
});

check('CMS-02.05', 'GET /me returns the authenticated user and its CSRF token', async (ctx, rec) => {
  const admin = await ctx.session('admin');
  const path = await ctx.path('me', admin);
  const res = await send(ctx, admin, 'GET', path, {});
  const body = expectJson(rec, res, 200, 'me');
  if (!body) return;
  expectExactKeys(rec, body, ['user', 'csrfToken'], 'me body');
  rec.eq(body.user?.id, admin.user?.id, 'me: user.id must match the login session');
  rec.eq(body.user?.role, 'admin', 'me: user.role');
  rec.ok(typeof body.csrfToken === 'string' && body.csrfToken.length > 0, 'me: csrfToken must be a non-empty string');
  rec.note(`path ${path}`);
});

check('CMS-02.06', 'GET /me without a session answers 401 with the problem envelope', async (ctx, rec) => {
  const admin = await ctx.session('admin');
  const path = await ctx.path('me', admin);
  const res = await send(ctx, null, 'GET', path, {});
  expectProblem(rec, res, 401, SESSION_CODES_401, 'me without session');
});

check('CMS-02.07', 'Logout returns 204 and revokes the session cookie', async (ctx, rec) => {
  const session = await freshSession(ctx, 'otherAuthor');
  const cookie = session.cookieHeader();
  rec.ok(cookie.length > 0, 'logout: login must set a session cookie');
  const admin = await ctx.session('admin');
  const mePath = await ctx.path('me', admin);

  const logout = await send(ctx, session, 'POST', P.logout, {});
  rec.eq(logout.status, 204, `logout: expected HTTP 204, got ${describe(logout)}`);
  rec.eq(logout.text, '', 'logout: 204 response must have an empty body');

  const after = await send(ctx, session, 'GET', mePath, { cookieHeader: cookie });
  expectProblem(rec, after, 401, SESSION_CODES_401, 'session after logout');

  const replay = await send(ctx, session, 'POST', P.articles, {
    body: await articleBody(ctx),
    cookieHeader: cookie,
    csrf: 'omit',
  });
  rec.ok(replay.status === 401, `revoked session must not authenticate mutations: ${describe(replay)}`);
});

check('CMS-02.08', 'Logout without X-CSRF-Token answers 403 CSRF_INVALID and keeps the session', async (ctx, rec) => {
  const session = await freshSession(ctx, 'author');
  const admin = await ctx.session('admin');
  const mePath = await ctx.path('me', admin);
  const logout = await send(ctx, session, 'POST', P.logout, { csrf: 'omit' });
  expectProblem(rec, logout, 403, ['CSRF_INVALID'], 'logout without CSRF token');
  const still = await send(ctx, session, 'GET', mePath, {});
  expectJson(rec, still, 200, 'session after rejected logout');
});

// ---------------------------------------------------------------- CMS-14 ----

check('CMS-14.01', 'State-changing request without X-CSRF-Token answers 403 CSRF_INVALID', async (ctx, rec) => {
  const author = await ctx.session('author');
  const res = await send(ctx, author, 'POST', P.articles, { body: await articleBody(ctx, { slug: `csrf-missing-${ctx.runId}` }), csrf: 'omit' });
  expectProblem(rec, res, 403, ['CSRF_INVALID'], 'create article without CSRF token');
});

check('CMS-14.02', 'State-changing request with a wrong X-CSRF-Token answers 403 CSRF_INVALID', async (ctx, rec) => {
  const author = await ctx.session('author');
  const res = await send(ctx, author, 'POST', P.articles, {
    body: await articleBody(ctx, { slug: `csrf-wrong-${ctx.runId}` }),
    csrf: `wrong-csrf-${ctx.runId}`,
  });
  expectProblem(rec, res, 403, ['CSRF_INVALID'], 'create article with wrong CSRF token');
});

check('CMS-14.03', 'Non-JSON Content-Type answers 415 UNSUPPORTED_MEDIA_TYPE', async (ctx, rec) => {
  const author = await ctx.session('author');
  const res = await send(ctx, author, 'POST', P.articles, {
    body: JSON.stringify(await articleBody(ctx, { slug: `content-type-${ctx.runId}` })),
    contentType: 'text/plain',
  });
  expectProblem(rec, res, 415, ['UNSUPPORTED_MEDIA_TYPE'], 'create article with text/plain');
});

check('CMS-14.04', 'Malformed JSON answers 400 VALIDATION_ERROR, never 422', async (ctx, rec) => {
  const author = await ctx.session('author');
  const res = await send(ctx, author, 'POST', P.articles, { body: '{"title": "broken",' });
  expectProblem(rec, res, 400, ['VALIDATION_ERROR'], 'create article with malformed JSON');
  rec.ok(res.status !== 422, 'create article with malformed JSON: CMS must never answer 422');
});

check('CMS-14.05', 'Unknown body keys answer 400 VALIDATION_ERROR', async (ctx, rec) => {
  const author = await ctx.session('author');
  const res = await send(ctx, author, 'POST', P.articles, {
    body: { ...(await articleBody(ctx, { slug: `unknown-key-${ctx.runId}` })), status: 'published' },
  });
  expectProblem(rec, res, 400, ['VALIDATION_ERROR'], 'create article with unknown body key');
});

check('CMS-14.06', 'Problem responses keep the RFC 9457 envelope and leak no internals', async (ctx, rec) => {
  const author = await ctx.session('author');
  const responses = [
    await send(ctx, author, 'POST', P.articles, { body: '{"title":', }),
    await send(ctx, author, 'GET', P.article('00000000-0000-4000-8000-000000000000'), {}),
  ];
  for (const res of responses) {
    const problem = problemOf(res);
    if (!rec.ok(problem !== null, `problem envelope: ${describe(res)} must use application/problem+json`)) continue;
    const missing = ['type', 'title', 'status', 'code', 'requestId'].filter((key) => !(key in problem));
    rec.ok(missing.length === 0, `problem envelope: missing ${missing.join(',')}`);
    const extra = Object.keys(problem).filter((key) => !PROBLEM_KEYS.includes(key));
    rec.ok(extra.length === 0, `problem envelope: unexpected keys ${extra.join(',')}`);
    rec.eq(problem.status, res.status, 'problem envelope: status must match the HTTP status');
    rec.ok(typeof res.requestId === 'string' && res.requestId.length > 0, 'problem envelope: X-Request-ID header missing');
    const lower = String(res.text).toLowerCase();
    for (const leak of ['stack', 'sqlstate', 'pgx', 'gorm', 'traceback', 'password']) {
      rec.ok(!lower.includes(leak), `problem envelope leaks "${leak}"`);
    }
  }
});

check('CMS-14.07', 'GET requests have no side effects on collection totals', async (ctx, rec) => {
  const before = await send(ctx, null, 'GET', `${P.publicArticles}${qs({ pageSize: 1 })}`, {});
  const bodyBefore = expectJson(rec, before, 200, 'public list before');
  await send(ctx, null, 'GET', `${P.publicArticles}${qs({ pageSize: 5 })}`, {});
  const after = await send(ctx, null, 'GET', `${P.publicArticles}${qs({ pageSize: 1 })}`, {});
  const bodyAfter = expectJson(rec, after, 200, 'public list after');
  if (bodyBefore && bodyAfter) rec.eq(bodyAfter.total, bodyBefore.total, 'public list total must not change on reads');
});

// ---------------------------------------------------------------- CMS-04 ----

check('CMS-04.01', 'Anonymous console access answers 401', async (ctx, rec) => {
  const res = await send(ctx, null, 'GET', P.articles, {});
  expectProblem(rec, res, 401, SESSION_CODES_401, 'anonymous console list');
});

check('CMS-04.02', 'Anonymous mutation answers 401 before any CSRF check', async (ctx, rec) => {
  const res = await send(ctx, null, 'POST', P.articles, { body: await articleBody(ctx, { slug: `anon-${ctx.runId}` }) });
  expectProblem(rec, res, 401, SESSION_CODES_401, 'anonymous article create');
});

check('CMS-04.03', 'Author cannot create categories (403 FORBIDDEN)', async (ctx, rec) => {
  const author = await ctx.session('author');
  const res = await send(ctx, author, 'POST', P.categories, { body: { name: `Author Category ${ctx.runId}`, slug: `author-cat-${ctx.runId}` } });
  expectProblem(rec, res, 403, ['FORBIDDEN'], 'author create category');
});

check('CMS-04.04', 'Author cannot delete categories and the category survives', async (ctx, rec) => {
  const author = await ctx.session('author');
  const editor = await ctx.session('editor');
  const { category } = await ctx.fixtures.category();
  const res = await send(ctx, author, 'DELETE', P.category(category.id), {});
  expectProblem(rec, res, 403, ['FORBIDDEN'], 'author delete category');

  const list = await send(ctx, editor, 'GET', `${P.categories}${qs({ pageSize: 100 })}`, {});
  const body = expectJson(rec, list, 200, 'category list after rejected delete');
  if (body) rec.ok(body.items.some((item) => item.id === category.id), 'rejected category delete must not remove the category');
});

check('CMS-04.05', 'Editor cannot read the user administration list (403 FORBIDDEN)', async (ctx, rec) => {
  const editor = await ctx.session('editor');
  const res = await send(ctx, editor, 'GET', P.users, {});
  expectProblem(rec, res, 403, ['FORBIDDEN'], 'editor list users');
});

check('CMS-04.06', 'Author cannot read another author draft (no existence leak)', async (ctx, rec) => {
  const author = await ctx.session('author');
  const { article } = await ctx.fixtures.otherAuthorDraft();
  const res = await send(ctx, author, 'GET', P.article(article.id), {});
  expectDenied(rec, res, 'author reads foreign draft');
});

check('CMS-04.07', 'Author cannot update another author draft and its version is unchanged', async (ctx, rec) => {
  const author = await ctx.session('author');
  const owner = await ctx.session('otherAuthor');
  const { article } = await ctx.fixtures.otherAuthorDraft();
  const payload = {
    title: `Hijacked ${ctx.runId}`,
    slug: article.slug,
    body: 'hijacked body',
    categoryId: article.categoryId,
    tags: article.tags,
  };
  const res = await send(ctx, author, 'PUT', P.article(article.id), { body: payload, headers: { 'if-match': `"${article.version}"` } });
  expectDenied(rec, res, 'author updates foreign draft');

  const check = await send(ctx, owner, 'GET', P.article(article.id), {});
  const body = expectJson(rec, check, 200, 'owner reads own draft after foreign write attempt');
  if (body) {
    rec.eq(body.version, article.version, 'foreign write must not change the version');
    rec.eq(body.title, article.title, 'foreign write must not change the title');
  }
});

// ---------------------------------------------------------------- CMS-09 ----

check('CMS-09.01', 'Editor creates a category (201) with id, name and slug', async (ctx, rec) => {
  const { res, category } = await ctx.fixtures.category();
  const body = expectJson(rec, res, 201, 'create category');
  if (!body) return;
  expectExactKeys(rec, body, CATEGORY_KEYS, 'category');
  rec.eq(body.slug, `bench-cat-${ctx.runId}`, 'category.slug');
  rec.ok(typeof body.id === 'string' && body.id.length > 0, 'category.id must be a non-empty string');
});

check('CMS-09.02', 'Duplicate category slug answers 409 conflict, never 500', async (ctx, rec) => {
  const editor = await ctx.session('editor');
  const { category } = await ctx.fixtures.category();
  const res = await send(ctx, editor, 'POST', P.categories, {
    body: { name: `Duplicate ${ctx.runId}`, slug: category.slug },
  });
  expectProblem(rec, res, 409, ['SLUG_CONFLICT', 'CONFLICT'], 'duplicate category slug');
  rec.note(`code ${problemOf(res)?.code ?? 'none'}`);
});

check('CMS-09.03', 'Console category list is name asc, id asc and exposes only id, name, slug', async (ctx, rec) => {
  await ctx.fixtures.category();
  const editor = await ctx.session('editor');
  const res = await send(ctx, editor, 'GET', `${P.categories}${qs({ pageSize: 100 })}`, {});
  const body = expectJson(rec, res, 200, 'console category list');
  if (!body) return;
  expectPage(rec, body, 'console category page');
  for (const item of body.items) expectExactKeys(rec, item, CATEGORY_KEYS, 'console category item');
  assertAscThenIdAsc(rec, body.items, 'name', 'console categories');
});

check('CMS-09.04', 'Public category list matches the console shape and ordering for anonymous callers', async (ctx, rec) => {
  await ctx.fixtures.category();
  const res = await send(ctx, null, 'GET', `${P.publicCategories}${qs({ pageSize: 100 })}`, {});
  const body = expectJson(rec, res, 200, 'public category list');
  if (!body) return;
  expectPage(rec, body, 'public category page');
  for (const item of body.items) expectExactKeys(rec, item, CATEGORY_KEYS, 'public category item');
  assertAscThenIdAsc(rec, body.items, 'name', 'public categories');
});

check('CMS-09.05', 'Editor updates a category (200) and the new name is readable', async (ctx, rec) => {
  const editor = await ctx.session('editor');
  const { category } = await ctx.fixtures.spareCategory();
  const renamed = `Spare Category Renamed ${ctx.runId}`;
  const res = await send(ctx, editor, 'PUT', P.category(category.id), { body: { name: renamed, slug: category.slug } });
  const body = expectJson(rec, res, 200, 'update category');
  if (body) {
    expectExactKeys(rec, body, CATEGORY_KEYS, 'updated category');
    rec.eq(body.name, renamed, 'updated category.name');
  }
  const list = await send(ctx, editor, 'GET', `${P.categories}${qs({ pageSize: 100 })}`, {});
  const page = expectJson(rec, list, 200, 'category list after rename');
  if (page) rec.ok(page.items.some((item) => item.id === category.id && item.name === renamed), 'renamed category must be listed');
});

check('CMS-09.06', 'Deleting a category that is in use answers 409 CATEGORY_IN_USE', async (ctx, rec) => {
  const editor = await ctx.session('editor');
  const { category } = await ctx.fixtures.category();
  const res = await send(ctx, editor, 'DELETE', P.category(category.id), {});
  expectProblem(rec, res, 409, ['CATEGORY_IN_USE'], 'delete in-use category');
});

check('CMS-09.07', 'Deleting an unused category returns 204 and removes it from the list', async (ctx, rec) => {
  const editor = await ctx.session('editor');
  const { category } = await ctx.fixtures.spareCategory();
  const res = await send(ctx, editor, 'DELETE', P.category(category.id), {});
  rec.eq(res.status, 204, `delete unused category: expected HTTP 204, got ${describe(res)}`);
  const list = await send(ctx, editor, 'GET', `${P.categories}${qs({ pageSize: 100 })}`, {});
  const page = expectJson(rec, list, 200, 'category list after delete');
  if (page) rec.ok(!page.items.some((item) => item.id === category.id), 'deleted category must be gone');
});

// ---------------------------------------------------------------- CMS-05 ----

check('CMS-05.01', 'Author creates draft v1 owned by the server-assigned author with ETag "1"', async (ctx, rec) => {
  const { res, article, payload } = await ctx.fixtures.mainDraft();
  const body = expectJson(rec, res, 201, 'create draft');
  if (!body) return;
  expectExactKeys(rec, body, ARTICLE_KEYS, 'created article');
  rec.eq(body.status, 'draft', 'created article.status');
  rec.eq(body.version, 1, 'created article.version');
  rec.eq(body.publishedAt, null, 'created article.publishedAt');
  rec.eq(body.slug, payload.slug, 'created article.slug');
  rec.eq(body.title, payload.title, 'created article.title');
  rec.eq(body.tags, payload.tags, 'created article.tags');
  rec.eq(body.authorId, (await ctx.session('author')).user?.id, 'created article.authorId must be the calling author');
  expectEtag(rec, res, 1, 'created article');
  void article;
});

check('CMS-05.02', 'Uppercase tag answers 400 VALIDATION_ERROR, never 422', async (ctx, rec) => {
  const author = await ctx.session('author');
  const res = await send(ctx, author, 'POST', P.articles, {
    body: await articleBody(ctx, { slug: `upper-tag-${ctx.runId}`, tags: ['Upper-Case'] }),
  });
  expectProblem(rec, res, 400, ['VALIDATION_ERROR'], 'create article with uppercase tag');
  rec.ok(res.status !== 422, 'uppercase tag: CMS must never answer 422');
});

check('CMS-05.03', 'Duplicate tag answers 400 VALIDATION_ERROR', async (ctx, rec) => {
  const author = await ctx.session('author');
  const tag = `dup-${ctx.runId}`;
  const res = await send(ctx, author, 'POST', P.articles, {
    body: await articleBody(ctx, { slug: `dup-tag-${ctx.runId}`, tags: [tag, tag] }),
  });
  expectProblem(rec, res, 400, ['VALIDATION_ERROR'], 'create article with duplicate tags');
});

check('CMS-05.04', 'Tag outside ^[a-z0-9][a-z0-9-]{0,39}$ answers 400 VALIDATION_ERROR', async (ctx, rec) => {
  const author = await ctx.session('author');
  const res = await send(ctx, author, 'POST', P.articles, {
    body: await articleBody(ctx, { slug: `bad-tag-${ctx.runId}`, tags: ['not a tag!'] }),
  });
  expectProblem(rec, res, 400, ['VALIDATION_ERROR'], 'create article with invalid tag characters');
});

check('CMS-05.05', 'Duplicate article slug answers 409 SLUG_CONFLICT', async (ctx, rec) => {
  const author = await ctx.session('author');
  const { article } = await ctx.fixtures.mainDraft();
  const res = await send(ctx, author, 'POST', P.articles, {
    body: await articleBody(ctx, { slug: article.slug, title: `Slug Clash ${ctx.runId}` }),
  });
  expectProblem(rec, res, 409, ['SLUG_CONFLICT', 'CONFLICT'], 'duplicate article slug');
  rec.note(`code ${problemOf(res)?.code ?? 'none'}`);
});

check('CMS-05.06', 'Unknown categoryId answers 404 NOT_FOUND', async (ctx, rec) => {
  const author = await ctx.session('author');
  const res = await send(ctx, author, 'POST', P.articles, {
    body: await articleBody(ctx, { slug: `no-category-${ctx.runId}`, categoryId: '00000000-0000-4000-8000-000000000000' }),
  });
  expectProblem(rec, res, 404, ['NOT_FOUND'], 'create article with unknown categoryId');
});

check('CMS-05.07', 'Title above 160 characters answers 400 VALIDATION_ERROR', async (ctx, rec) => {
  const author = await ctx.session('author');
  const res = await send(ctx, author, 'POST', P.articles, {
    body: await articleBody(ctx, { slug: `long-title-${ctx.runId}`, title: 't'.repeat(161) }),
  });
  expectProblem(rec, res, 400, ['VALIDATION_ERROR'], 'create article with 161-character title');
});

check('CMS-05.08', 'Missing required fields answer 400 VALIDATION_ERROR', async (ctx, rec) => {
  const author = await ctx.session('author');
  const payload = await articleBody(ctx, { slug: `missing-tags-${ctx.runId}` });
  delete payload.tags;
  const res = await send(ctx, author, 'POST', P.articles, { body: payload });
  expectProblem(rec, res, 400, ['VALIDATION_ERROR'], 'create article without tags');
});

// ---------------------------------------------------------------- CMS-06 ----

check('CMS-06.01', 'Updating a draft without If-Match answers 428 PRECONDITION_REQUIRED', async (ctx, rec) => {
  const author = await ctx.session('author');
  const { article } = await ctx.fixtures.lockDraft();
  const res = await send(ctx, author, 'PUT', P.article(article.id), {
    body: { title: `No If-Match ${ctx.runId}`, slug: article.slug, body: article.body, categoryId: article.categoryId, tags: article.tags },
  });
  expectProblem(rec, res, 428, ['PRECONDITION_REQUIRED'], 'update draft without If-Match');
});

check('CMS-06.02', 'Updating a draft with a stale If-Match answers 409 VERSION_CONFLICT', async (ctx, rec) => {
  const author = await ctx.session('author');
  const { article } = await ctx.fixtures.lockDraft();
  const res = await send(ctx, author, 'PUT', P.article(article.id), {
    body: { title: `Stale ${ctx.runId}`, slug: article.slug, body: article.body, categoryId: article.categoryId, tags: article.tags },
    headers: { 'if-match': '"999"' },
  });
  expectProblem(rec, res, 409, ['VERSION_CONFLICT'], 'update draft with stale If-Match');
});

check('CMS-06.03', 'Updating a draft with the current If-Match bumps the version and ETag', async (ctx, rec) => {
  const author = await ctx.session('author');
  const { article } = await ctx.fixtures.lockDraft();
  const updated = `Locked Update ${ctx.runId}`;
  const res = await send(ctx, author, 'PUT', P.article(article.id), {
    body: { title: updated, slug: article.slug, body: article.body, categoryId: article.categoryId, tags: article.tags },
    headers: { 'if-match': `"${article.version}"` },
  });
  const body = expectJson(rec, res, 200, 'update draft');
  if (!body) return;
  rec.eq(body.version, article.version + 1, 'updated article.version');
  rec.eq(body.title, updated, 'updated article.title');
  rec.eq(body.status, 'draft', 'updated article.status');
  expectEtag(rec, res, article.version + 1, 'updated article');
});

check('CMS-06.04', 'Two concurrent writes with the same If-Match allow exactly one winner (no lost update)', async (ctx, rec) => {
  const author = await ctx.session('author');
  const { article } = await ctx.fixtures.lockDraft();
  const current = await send(ctx, author, 'GET', P.article(article.id), {});
  const currentBody = expectJson(rec, current, 200, 'read before concurrent writes');
  if (!currentBody) return;
  const ifMatch = `"${currentBody.version}"`;
  const [first, second] = await Promise.all([
    send(ctx, author, 'PUT', P.article(article.id), {
      body: { title: `Race A ${ctx.runId}`, slug: currentBody.slug, body: currentBody.body, categoryId: currentBody.categoryId, tags: currentBody.tags },
      headers: { 'if-match': ifMatch },
    }),
    send(ctx, author, 'PUT', P.article(article.id), {
      body: { title: `Race B ${ctx.runId}`, slug: currentBody.slug, body: currentBody.body, categoryId: currentBody.categoryId, tags: currentBody.tags },
      headers: { 'if-match': ifMatch },
    }),
  ]);
  const statuses = [first.status, second.status].sort();
  rec.eq(statuses, [200, 409], `concurrent writes: expected one 200 and one 409, got ${first.status}/${second.status}`);
  const winner = first.status === 200 ? first : second;
  if (first.status === 409 || second.status === 409) {
    const loser = first.status === 409 ? first : second;
    expectProblem(rec, loser, 409, ['VERSION_CONFLICT'], 'stale concurrent write');
  }
  const winnerBody = winner.json;
  if (winnerBody) rec.eq(winnerBody.version, currentBody.version + 1, 'winning write must bump the version once');

  const after = await send(ctx, author, 'GET', P.article(article.id), {});
  const afterBody = expectJson(rec, after, 200, 'read after concurrent writes');
  if (afterBody && winnerBody) {
    rec.eq(afterBody.version, currentBody.version + 1, 'no lost update: only one version bump');
    rec.eq(afterBody.title, winnerBody.title, 'no lost update: stored title must be the winning write');
  }
});

// ---------------------------------------------------------------- CMS-07 ----

check('CMS-07.01', 'Author submits its own draft and it enters in_review', async (ctx, rec) => {
  const author = await ctx.session('author');
  const { article } = await ctx.fixtures.mainDraft();
  const res = await send(ctx, author, 'POST', P.transition(article.id), {
    body: { action: 'submit' },
    headers: { 'if-match': `"${article.version}"` },
  });
  const body = expectJson(rec, res, 200, 'submit draft');
  if (body) {
    expectExactKeys(rec, body, ARTICLE_KEYS, 'submitted article');
    rec.eq(body.status, 'in_review', 'submitted article.status');
    rec.eq(body.version, article.version + 1, 'submitted article.version');
  }
  expectEtag(rec, res, article.version + 1, 'submitted article');
});

check('CMS-07.02', 'Author cannot approve its own article (403 FORBIDDEN)', async (ctx, rec) => {
  const author = await ctx.session('author');
  const { article } = await ctx.fixtures.mainDraft();
  const current = await send(ctx, author, 'GET', P.article(article.id), {});
  const currentBody = expectJson(rec, current, 200, 'read in_review article');
  if (!currentBody) return;
  rec.eq(currentBody.status, 'in_review', 'workflow precondition: article must be in_review');
  const res = await send(ctx, author, 'POST', P.transition(article.id), {
    body: { action: 'approve' },
    headers: { 'if-match': `"${currentBody.version}"` },
  });
  expectProblem(rec, res, 403, ['FORBIDDEN'], 'author approves own article');
});

check('CMS-07.03', 'Editor approves an in_review article and publishing stamps publishedAt', async (ctx, rec) => {
  const editor = await ctx.session('editor');
  const author = await ctx.session('author');
  const { article } = await ctx.fixtures.mainDraft();
  const current = await send(ctx, author, 'GET', P.article(article.id), {});
  const currentBody = expectJson(rec, current, 200, 'read in_review article');
  if (!currentBody) return;
  const res = await send(ctx, editor, 'POST', P.transition(article.id), {
    body: { action: 'approve' },
    headers: { 'if-match': `"${currentBody.version}"` },
  });
  const body = expectJson(rec, res, 200, 'approve article');
  if (body) {
    rec.eq(body.status, 'published', 'approved article.status');
    rec.ok(typeof body.publishedAt === 'string' && body.publishedAt.length > 0, 'approved article.publishedAt must be set');
  }
});

check('CMS-07.04', 'Transition that is invalid for the current state answers 409 INVALID_STATE_TRANSITION', async (ctx, rec) => {
  const author = await ctx.session('author');
  const { article } = await ctx.fixtures.mainDraft();
  const current = await send(ctx, author, 'GET', P.article(article.id), {});
  const currentBody = expectJson(rec, current, 200, 'read published article');
  if (!currentBody) return;
  rec.eq(currentBody.status, 'published', 'workflow precondition: article must be published');
  const res = await send(ctx, author, 'POST', P.transition(article.id), {
    body: { action: 'submit' },
    headers: { 'if-match': `"${currentBody.version}"` },
  });
  expectProblem(rec, res, 409, ['INVALID_STATE_TRANSITION'], 'submit a published article');
});

check('CMS-07.05', 'Editing a non-draft article answers 409 ARTICLE_NOT_EDITABLE', async (ctx, rec) => {
  const author = await ctx.session('author');
  const { article } = await ctx.fixtures.mainDraft();
  const current = await send(ctx, author, 'GET', P.article(article.id), {});
  const currentBody = expectJson(rec, current, 200, 'read published article');
  if (!currentBody) return;
  const res = await send(ctx, author, 'PUT', P.article(article.id), {
    body: { title: `Edit Published ${ctx.runId}`, slug: currentBody.slug, body: currentBody.body, categoryId: currentBody.categoryId, tags: currentBody.tags },
    headers: { 'if-match': `"${currentBody.version}"` },
  });
  expectProblem(rec, res, 409, ['ARTICLE_NOT_EDITABLE'], 'update published article');
});

check('CMS-07.06', 'Editor archives a published article and archived is terminal', async (ctx, rec) => {
  const editor = await ctx.session('editor');
  const { article } = await ctx.fixtures.mainDraft();
  const current = await send(ctx, editor, 'GET', P.article(article.id), {});
  const currentBody = expectJson(rec, current, 200, 'read published article');
  if (!currentBody) return;
  const archived = await send(ctx, editor, 'POST', P.transition(article.id), {
    body: { action: 'archive' },
    headers: { 'if-match': `"${currentBody.version}"` },
  });
  const body = expectJson(rec, archived, 200, 'archive article');
  if (body) rec.eq(body.status, 'archived', 'archived article.status');

  const version = body?.version ?? currentBody.version;
  const retry = await send(ctx, editor, 'POST', P.transition(article.id), {
    body: { action: 'approve' },
    headers: { 'if-match': `"${version}"` },
  });
  expectProblem(rec, retry, 409, ['INVALID_STATE_TRANSITION'], 'transition an archived article');
});

// ---------------------------------------------------------------- CMS-08 ----

check('CMS-08.01', 'Deleting a draft without If-Match answers 428 PRECONDITION_REQUIRED', async (ctx, rec) => {
  const author = await ctx.session('author');
  const { article } = await ctx.fixtures.deleteDraft();
  const res = await send(ctx, author, 'DELETE', P.article(article.id), {});
  expectProblem(rec, res, 428, ['PRECONDITION_REQUIRED'], 'delete draft without If-Match');
});

check('CMS-08.02', 'Author deletes its own draft with the matching version (204 then 404)', async (ctx, rec) => {
  const author = await ctx.session('author');
  const { article } = await ctx.fixtures.deleteDraft();
  const res = await send(ctx, author, 'DELETE', P.article(article.id), { headers: { 'if-match': `"${article.version}"` } });
  rec.eq(res.status, 204, `delete draft: expected HTTP 204, got ${describe(res)}`);
  rec.eq(res.text, '', 'delete draft: 204 response must have an empty body');
  ctx.state.deletedArticleId = article.id;
  const after = await send(ctx, author, 'GET', P.article(article.id), {});
  expectProblem(rec, after, 404, ['NOT_FOUND'], 'read deleted draft');
});

check('CMS-08.03', 'Deleting a non-draft article answers 409 ARTICLE_NOT_EDITABLE', async (ctx, rec) => {
  const author = await ctx.session('author');
  const { article } = await ctx.fixtures.mainDraft();
  const current = await send(ctx, author, 'GET', P.article(article.id), {});
  const currentBody = expectJson(rec, current, 200, 'read published article');
  if (!currentBody) return;
  const res = await send(ctx, author, 'DELETE', P.article(article.id), { headers: { 'if-match': `"${currentBody.version}"` } });
  expectProblem(rec, res, 409, ['ARTICLE_NOT_EDITABLE'], 'delete published article');
});

// ---------------------------------------------------------------- CMS-03 ----

async function fetchPublicPage(ctx, rec, query, label) {
  const res = await send(ctx, null, 'GET', `${P.publicArticles}${qs(query)}`, {});
  const body = expectJson(rec, res, 200, label);
  if (body) expectPage(rec, body, label);
  return body;
}

async function fetchAudit(ctx, rec, pages = 2) {
  const admin = await ctx.session('admin');
  const path = await ctx.path('audit', admin);
  const collected = [];
  let total = null;
  for (let page = 1; page <= pages; page += 1) {
    const res = await send(ctx, admin, 'GET', `${path}${qs({ page, pageSize: 100 })}`, {});
    const body = expectJson(rec, res, 200, `audit page ${page}`);
    if (!body) break;
    expectPage(rec, body, `audit page ${page}`);
    total = body.total;
    if (!Array.isArray(body.items)) break;
    collected.push(...body.items);
    if (body.items.length < 100) break;
  }
  return { items: collected, total };
}

check('CMS-03.01', 'Public list exposes only published articles in the PublicArticle shape', async (ctx, rec) => {
  const publicSet = await ctx.fixtures.publicSet();
  const draft = await ctx.fixtures.mainDraft();
  const lockDraft = await ctx.fixtures.lockDraft();
  const body = await fetchPublicPage(ctx, rec, { pageSize: 100 }, 'public list');
  if (!body) return;
  for (const item of body.items) expectExactKeys(rec, item, PUBLIC_ARTICLE_KEYS, 'public article item');
  const published = new Set([publicSet.pubA.id, publicSet.pubB.id, publicSet.xss.id]);
  const leaked = body.items.filter((item) => !published.has(item.id) && [draft.article.id, lockDraft.article.id, publicSet.archived.id].includes(item.id));
  rec.ok(leaked.length === 0, `public list leaks non-published articles: ${leaked.map((item) => item.slug).join(', ')}`);
  rec.ok(body.items.every((item) => typeof item.publishedAt === 'string' && item.publishedAt.length > 0), 'every public article needs publishedAt');
  rec.ok(body.items.every((item) => !('authorId' in item) && !('status' in item) && !('version' in item)), 'public articles must not expose authorId, status or version');
});

check('CMS-03.02', 'Public detail for a draft slug answers 404 NOT_FOUND', async (ctx, rec) => {
  const lockDraft = await ctx.fixtures.lockDraft();
  const res = await send(ctx, null, 'GET', P.publicArticle(lockDraft.article.slug), {});
  expectProblem(rec, res, 404, ['NOT_FOUND'], 'public detail of a draft');
});

check('CMS-03.03', 'Public detail for an archived slug answers 404 NOT_FOUND', async (ctx, rec) => {
  const publicSet = await ctx.fixtures.publicSet();
  const res = await send(ctx, null, 'GET', P.publicArticle(publicSet.archived.slug), {});
  expectProblem(rec, res, 404, ['NOT_FOUND'], 'public detail of an archived article');
});

check('CMS-03.04', 'Public detail of a published article shows publishedAt and no private fields', async (ctx, rec) => {
  const publicSet = await ctx.fixtures.publicSet();
  const res = await send(ctx, null, 'GET', P.publicArticle(publicSet.pubA.slug), {});
  const body = expectJson(rec, res, 200, 'public article detail');
  if (!body) return;
  expectExactKeys(rec, body, PUBLIC_ARTICLE_KEYS, 'public article detail');
  rec.eq(body.id, publicSet.pubA.id, 'public article detail.id');
  rec.ok(typeof body.publishedAt === 'string' && body.publishedAt.length > 0, 'public article detail.publishedAt');
  rec.ok(!('authorId' in body), 'public article detail must not expose authorId');
});

check('CMS-03.05', 'Public search never returns draft articles', async (ctx, rec) => {
  const otherDraft = await ctx.fixtures.otherAuthorDraft();
  const token = otherDraft.payload.title;
  const body = await fetchPublicPage(ctx, rec, { q: token, pageSize: 100 }, 'public search for a draft title');
  if (!body) return;
  rec.eq(body.total, 0, `public search for "${token}" must return nothing`);
});

check('CMS-03.06', 'Public list is readable without any session cookie', async (ctx, rec) => {
  const res = await send(ctx, null, 'GET', `${P.publicArticles}${qs({ pageSize: 1 })}`, {});
  expectJson(rec, res, 200, 'anonymous public list');
  rec.ok(res.setCookies.length === 0, 'anonymous public list must not issue a session cookie');
});

// ---------------------------------------------------------------- CMS-12 ----

check('CMS-12.01', 'Tag filter returns only articles carrying that tag', async (ctx, rec) => {
  const publicSet = await ctx.fixtures.publicSet();
  const body = await fetchPublicPage(ctx, rec, { tag: publicSet.alphaTag, pageSize: 100 }, 'public tag filter');
  if (!body) return;
  rec.ok(body.total >= 1, `tag filter must find the published alpha article, got total=${body.total}`);
  rec.ok(body.items.every((item) => Array.isArray(item.tags) && item.tags.includes(publicSet.alphaTag)), 'tag filter returned an article without the tag');
  rec.ok(body.items.some((item) => item.id === publicSet.pubA.id), 'tag filter must include the alpha article');
});

check('CMS-12.02', 'categoryId filter returns only articles of that category', async (ctx, rec) => {
  const { category } = await ctx.fixtures.category();
  const publicSet = await ctx.fixtures.publicSet();
  const body = await fetchPublicPage(ctx, rec, { categoryId: category.id, pageSize: 100 }, 'public category filter');
  if (!body) return;
  rec.ok(body.items.every((item) => item.categoryId === category.id), 'categoryId filter returned a foreign category');
  rec.ok(body.items.some((item) => item.id === publicSet.pubA.id), 'categoryId filter must include the alpha article');
});

check('CMS-12.03', 'q search is a case-insensitive substring match on title or body', async (ctx, rec) => {
  const publicSet = await ctx.fixtures.publicSet();
  const upper = `ZZ${ctx.runId.toUpperCase()}`;
  const body = await fetchPublicPage(ctx, rec, { q: upper, pageSize: 100 }, 'public search');
  if (!body) return;
  rec.ok(body.items.some((item) => item.id === publicSet.pubA.id), `search "${upper}" must match the alpha article (case-insensitive)`);
  const needle = `zz${ctx.runId}`.toLowerCase();
  rec.ok(body.items.every((item) => `${item.title} ${item.body}`.toLowerCase().includes(needle)), 'search returned an article without the needle');
});

check('CMS-12.04', 'Public list is sorted by publishedAt desc with id asc tie-break', async (ctx, rec) => {
  await ctx.fixtures.publicSet();
  const body = await fetchPublicPage(ctx, rec, { pageSize: 100 }, 'public list ordering');
  if (body) assertDescThenIdAsc(rec, body.items, 'publishedAt', 'public list');
});

check('CMS-12.05', 'Out-of-range paging answers 400 VALIDATION_ERROR', async (ctx, rec) => {
  for (const [query, label] of [[{ page: 0 }, 'page=0'], [{ pageSize: 101 }, 'pageSize=101'], [{ pageSize: 0 }, 'pageSize=0']]) {
    const res = await send(ctx, null, 'GET', `${P.publicArticles}${qs(query)}`, {});
    expectProblem(rec, res, 400, ['VALIDATION_ERROR'], `public list with ${label}`);
  }
});

check('CMS-12.06', 'Paging keeps total stable and pages do not overlap', async (ctx, rec) => {
  await ctx.fixtures.publicSet();
  const first = await fetchPublicPage(ctx, rec, { page: 1, pageSize: 1 }, 'public page 1');
  const second = await fetchPublicPage(ctx, rec, { page: 2, pageSize: 1 }, 'public page 2');
  if (!first || !second) return;
  rec.eq(second.total, first.total, 'total must not depend on page');
  rec.eq(first.pageSize, 1, 'pageSize must echo the request');
  rec.eq(second.page, 2, 'page must echo the request');
  if (first.total > 1 && first.items[0] && second.items[0]) {
    rec.ok(first.items[0].id !== second.items[0].id, 'page 1 and page 2 must not repeat the same row');
  }
});

check('CMS-14.08', 'Raw HTML in a published body is escaped or sanitized on the public endpoint', async (ctx, rec) => {
  const publicSet = await ctx.fixtures.publicSet();
  const res = await send(ctx, null, 'GET', P.publicArticle(publicSet.xss.slug), {});
  const body = expectJson(rec, res, 200, 'public XSS article');
  if (!body) return;
  const rendered = `${body.title}${body.body}`;
  rec.ok(!/<script/i.test(rendered), 'public body must not contain a raw <script> tag');
  rec.ok(!/<\/?[a-z][^>]*>/i.test(rendered), 'public body must not contain raw HTML tag syntax');
  rec.ok(rendered !== '', 'public body must not be empty');
});

// ---------------------------------------------------------------- CMS-11 ----

check('CMS-11.01', 'Audit list is admin-only (401 anonymous, 403 editor)', async (ctx, rec) => {
  const admin = await ctx.session('admin');
  const path = await ctx.path('audit', admin);
  const anonymous = await send(ctx, null, 'GET', path, {});
  expectProblem(rec, anonymous, 401, SESSION_CODES_401, 'anonymous audit list');
  const editor = await ctx.session('editor');
  const forbidden = await send(ctx, editor, 'GET', path, {});
  expectProblem(rec, forbidden, 403, ['FORBIDDEN'], 'editor audit list');
});

check('CMS-11.02', 'Admin audit list uses the controlled enums and timestamp desc ordering', async (ctx, rec) => {
  await ctx.fixtures.publicSet();
  const { items } = await fetchAudit(ctx, rec, 2);
  rec.ok(items.length > 0, 'audit list must contain the events recorded during this run');
  for (const item of items) {
    expectExactKeys(rec, item, AUDIT_KEYS, 'audit event');
    rec.ok(AUDIT_ACTIONS.includes(item.action), `audit action "${item.action}" is outside the controlled enum`);
    rec.ok(AUDIT_TARGET_TYPES.includes(item.targetType), `audit targetType "${item.targetType}" is outside the controlled enum`);
    rec.ok(typeof item.requestId === 'string' && item.requestId.length > 0, 'audit event.requestId must be present');
    rec.ok(item.details === null || typeof item.details === 'object', 'audit event.details must be an object');
  }
  assertDescThenIdAsc(rec, items, 'timestamp', 'audit list');
});

check('CMS-11.03', 'Audit log records article and category mutations with the acting user', async (ctx, rec) => {
  const publicSet = await ctx.fixtures.publicSet();
  const { items } = await fetchAudit(ctx, rec, 3);
  const expected = ['article.create', 'article.update', 'article.delete', 'article.submit', 'article.approve', 'article.archive', 'category.create'];
  const seen = new Set(items.map((item) => item.action));
  const missing = expected.filter((action) => !seen.has(action));
  rec.ok(missing.length === 0, `audit log is missing recorded actions: ${missing.join(', ')}`);
  const authorId = (await ctx.session('author')).user?.id;
  const approve = items.find((item) => item.action === 'article.approve' && item.targetId === publicSet.pubA.id);
  if (approve) {
    rec.ok(typeof approve.actorId === 'string' && approve.actorId.length > 0, 'audit article.approve needs an actorId');
    rec.eq(approve.targetType, 'article', 'audit article.approve.targetType');
  } else {
    rec.note('article.approve for the fixture article is outside the fetched audit pages');
  }
  rec.ok(items.some((item) => item.actorId === authorId), 'audit log must contain events whose actor is the author account');
});

check('CMS-11.04', 'A rejected mutation writes no success audit event', async (ctx, rec) => {
  const admin = await ctx.session('admin');
  const author = await ctx.session('author');
  const path = await ctx.path('audit', admin);
  const before = await send(ctx, admin, 'GET', `${path}${qs({ pageSize: 1 })}`, {});
  const beforeBody = expectJson(rec, before, 200, 'audit total before rejected mutation');
  if (!beforeBody) return;

  const { article } = await ctx.fixtures.mainDraft();
  const current = await send(ctx, author, 'GET', P.article(article.id), {});
  const currentBody = expectJson(rec, current, 200, 'read archived article');
  if (!currentBody) return;
  rec.eq(currentBody.status, 'archived', 'audit precondition: the fixture article must be archived');
  const rejected = await send(ctx, author, 'POST', P.transition(article.id), {
    body: { action: 'submit' },
    headers: { 'if-match': `"${currentBody.version}"` },
  });
  rec.ok(rejected.status === 409, `rejected mutation precondition: expected 409, got ${describe(rejected)}`);

  const after = await send(ctx, admin, 'GET', `${path}${qs({ pageSize: 1 })}`, {});
  const afterBody = expectJson(rec, after, 200, 'audit total after rejected mutation');
  if (afterBody) rec.eq(afterBody.total, beforeBody.total, 'a rejected mutation must not append a success audit event');
});

check('CMS-11.05', 'Deleting a draft keeps its audit trail', async (ctx, rec) => {
  if (!ctx.state.deletedArticleId) throw new Error('fixture error: CMS-08.02 did not delete a draft');
  const { items } = await fetchAudit(ctx, rec, 3);
  const event = items.find((item) => item.action === 'article.delete' && item.targetId === ctx.state.deletedArticleId);
  if (!event) {
    rec.ok(false, `audit log lost article.delete for deleted article ${ctx.state.deletedArticleId}`);
    return;
  }
  rec.eq(event.targetType, 'article', 'article.delete.targetType');
  rec.note('article.delete retained after deletion');
});

// --------------------------------------------------------------- runner ----

export async function runSuite({ baseUrl, timeoutMs = DEFAULT_TIMEOUT_MS, users = resolveUsers() }) {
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
    baseUrl,
    passed: results.length - failed,
    failed,
    checks: results,
  };
}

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
      process.stderr.write(`${error.message}\n\n${USAGE}\n`);
      return 2;
    }
    throw error;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const report = await runSuite({ baseUrl: options.baseUrl, timeoutMs: options.timeoutMs, users: resolveUsers(env) });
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



