import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const evaluator = fileURLToPath(new URL('./cms-users.mjs', import.meta.url));
const exec = promisify(execFile);
const fixturePassword = 'synthetic-cms-users-fixture';
const adminEmail = 'primary-admin@example.test';
const seededAdminEmail = 'seeded-admin@example.test';
const editorEmail = 'editor@example.test';

async function runCli(...args) {
  try {
    const output = await exec(process.execPath, [evaluator, ...args], {
      timeout: 10_000,
      env: {
        CMS_ADMIN_EMAIL: adminEmail,
        CMS_ADMIN_PASSWORD: fixturePassword,
        CMS_EDITOR_EMAIL: editorEmail,
        CMS_EDITOR_PASSWORD: fixturePassword,
        CMS_AUTHOR_PASSWORD: fixturePassword,
      },
    });
    return { exitCode: 0, ...output };
  } catch (error) {
    if (!Number.isInteger(error.code)) throw error;
    return { exitCode: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

function userView({ id, email, role, active }) {
  return { id, email, role, active };
}

async function startCms(t, { keepDisabledUserSession = false, duplicateCode = 'EMAIL_CONFLICT' } = {}) {
  const users = new Map();
  const sessions = new Map();
  function addUser(email, role) {
    const user = { id: String(users.size + 1), email, role, active: true };
    users.set(email, user);
    return user;
  }
  addUser(adminEmail, 'admin');
  addUser(seededAdminEmail, 'admin');
  addUser(editorEmail, 'editor');
  const activeAdmins = () => [...users.values()].filter((user) => user.role === 'admin' && user.active);

  async function route(req, res) {
    const reply = (status, body, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    const problem = (status, code) => reply(status, { code });
    const url = new URL(req.url, 'http://localhost');
    const routeKey = `${req.method} ${url.pathname}`;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;

    if (routeKey === 'POST /api/v1/auth/login') {
      const user = users.get(body.email);
      if (!user?.active || body.password !== fixturePassword) return problem(401, 'INVALID_CREDENTIALS');
      const cookie = `ocf_session=${sessions.size + 1}`;
      const csrfToken = `csrf-${sessions.size + 1}`;
      sessions.set(cookie, { user, csrfToken, revoked: false });
      return reply(200, { user: userView(user), csrfToken }, { 'set-cookie': `${cookie}; Path=/` });
    }

    const session = sessions.get(req.headers.cookie);
    if (!session) return problem(401, 'INVALID_CREDENTIALS');
    if (session.revoked) return problem(401, 'SESSION_REVOKED');
    if (routeKey === 'GET /api/v1/me') return reply(200, { user: userView(session.user) });
    if (session.user.role !== 'admin') return problem(403, 'FORBIDDEN');
    if (req.method !== 'GET' && req.headers['x-csrf-token'] !== session.csrfToken) {
      return problem(403, 'CSRF_INVALID');
    }

    if (routeKey === 'POST /api/v1/users') {
      if (users.has(body.email)) return problem(409, duplicateCode);
      if (body.password !== fixturePassword) return problem(400, 'VALIDATION_ERROR');
      return reply(201, userView(addUser(body.email, body.role)));
    }
    if (routeKey === 'GET /api/v1/users' && url.search === '?page=1&pageSize=100') {
      return reply(200, { items: [...users.values()].map(userView) });
    }
    const userPath = /^PATCH \/api\/v1\/users\/([^/]+)$/.exec(routeKey);
    if (userPath) {
      const target = [...users.values()].find((user) => user.id === decodeURIComponent(userPath[1]));
      if (!target) return problem(404, 'NOT_FOUND');
      if (!body.active && target === session.user) return problem(409, 'SELF_DISABLE_FORBIDDEN');
      target.active = body.active;
      if (!target.active && !(keepDisabledUserSession && target.role === 'author')) {
        for (const existing of sessions.values()) {
          if (existing.user === target) existing.revoked = true;
        }
      }
      return reply(200, userView(target));
    }
    return problem(404, 'NOT_FOUND');
  }

  const fixtureErrors = [];
  const server = createServer((req, res) => {
    route(req, res).catch((error) => {
      fixtureErrors.push(error);
      res.destroy(error);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    assert.deepEqual(fixtureErrors, []);
  });
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, activeAdmins };
}

function check(id, expected, code, actual = expected) {
  return { id, expected, actual, ...(code === undefined ? {} : { code }) };
}

const lifecycleChecks = [
  check('editor-denied', 403, 'FORBIDDEN'),
  check('admin-creates', 201),
  check('duplicate-email', 409, 'EMAIL_CONFLICT'),
  check('new-account-session', 200),
  check('self-disable-denied', 409, 'SELF_DISABLE_FORBIDDEN'),
  check('admin-disables', 200),
  check('old-session-revoked', 401, 'SESSION_REVOKED'),
  check('admin-reactivates', 200),
  check('fresh-login', 200),
  check('create-alternate-admin', 201),
  check('list-admins', 200),
  check('disable-other-admin', 200),
  check('disable-other-admin', 200),
  check('disabled-admin-cannot-disable-last', 401, 'SESSION_REVOKED'),
  check('last-admin-cannot-disable-own-account', 409, 'SELF_DISABLE_FORBIDDEN'),
  check('remaining-admin-still-operational', 200),
  check('reactivate-alternate-admin', 200),
];

test('CLI reports the complete user lifecycle and restores the seeded administrators', async (t) => {
  const { baseUrl, activeAdmins } = await startCms(t);
  const { exitCode, stdout, stderr } = await runCli(baseUrl);
  assert.equal(exitCode, 0, stderr || stdout);
  assert.equal(stderr, '');
  const report = JSON.parse(stdout);
  const primaryWon = report.checks[lifecycleChecks.length]?.actual === 200;
  assert.deepEqual(report, {
    status: 'pass',
    checks: [
      ...lifecycleChecks,
      { id: 'competing-disable-0', ...(primaryWon ? { actual: 200 } : { actual: 401, code: 'SESSION_REVOKED' }) },
      { id: 'competing-disable-1', ...(primaryWon ? { actual: 401, code: 'SESSION_REVOKED' } : { actual: 200 }) },
      check('admin-list-after-race', 200),
      ...(primaryWon ? [] : [check('restore-primary-admin', 200), check('restore-alternate-disabled', 200)]),
      check('restore-seeded-admin', 200),
    ],
  });
  assert.deepEqual(activeAdmins().map(({ email }) => email), [adminEmail, seededAdminEmail]);
});

for (const { name, options, prefix, failure } of [
  {
    name: 'the status matches but the duplicate-email problem code is wrong',
    options: { duplicateCode: 'UNEXPECTED_CONFLICT' },
    prefix: lifecycleChecks.slice(0, 2),
    failure: check('duplicate-email', 409, 'UNEXPECTED_CONFLICT'),
  },
  {
    name: 'a disabled account can still use its old session',
    options: { keepDisabledUserSession: true },
    prefix: lifecycleChecks.slice(0, 6),
    failure: check('old-session-revoked', 401, undefined, 200),
  },
]) {
  test(`CLI exits 1 and reports the failed check when ${name}`, async (t) => {
    const { baseUrl } = await startCms(t, options);
    const { exitCode, stdout, stderr } = await runCli(baseUrl);
    assert.equal(exitCode, 1, stderr || stdout);
    assert.equal(stderr, '');
    const { reason, ...report } = JSON.parse(stdout);
    assert.deepEqual(report, { status: 'fail', checks: [...prefix, failure] });
    assert.equal(reason.split('\n')[0], failure.id);
  });
}

for (const args of [[], ['http://127.0.0.1:1', 'extra']]) {
  test(`CLI exits 2 with usage on stderr for ${args.length === 0 ? 'missing' : 'extra'} arguments`, async () => {
    assert.deepEqual(await runCli(...args), {
      exitCode: 2,
      stdout: '',
      stderr: 'Usage: node benchmarks/evaluator/cms-users.mjs BASE_URL\n',
    });
  });
}
