import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

function runCli(script, args) {
  const entry = fileURLToPath(new URL(`./cms-${script}.mjs`, import.meta.url));
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [entry, ...args], {
      env: { CMS_USER_PASSWORD: 'local-fixture-only' },
      timeout: 15_000,
    }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') return reject(error);
      resolve({ code: error?.code ?? 0, stdout, stderr });
    });
  });
}

async function fakeCms(t, routes) {
  const server = createServer(async (request, response) => {
    const { pathname } = new URL(request.url, 'http://127.0.0.1');
    const reply = routes[`${request.method} ${pathname.replace(/^\/api\/v1/, '')}`];
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const input = reply && chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
      const [status, body, headers] = reply?.(input) ?? [503, { message: 'route outside fixture' }];
      response.writeHead(status, { 'content-type': 'application/json', ...headers });
      response.end(typeof body === 'string' ? body : JSON.stringify(body));
    } catch (error) {
      t.diagnostic(`Fake CMS handler failed: ${error.message}`);
      response.writeHead(500).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

const login = () => [200, { csrfToken: 'fixture-token', user: { id: 'fixture-user' } }];
const page = (items) => ({ items, total: items.length, page: 1, pageSize: 100 });

function assertHumanReport({ code, stdout, stderr }, baseUrl) {
  assert.equal(code, 1, stderr);
  const report = JSON.parse(stdout);
  assert.equal(report.status, 'fail');
  assert.equal(report.baseUrl, `${baseUrl}/api/v1`);
  assert.equal(report.passed, report.checks.filter(({ status }) => status === 'pass').length);
  assert.equal(report.failed, report.checks.filter(({ status }) => status === 'fail').length);
  assert.equal(report.passed + report.failed, report.checks.length);
  assert.ok(report.passed > 0);
  assert.ok(report.failed > 0);

  const lines = stderr.trimEnd().split('\n');
  assert.equal(lines.length, report.checks.length + 1);
  assert.equal(lines.at(-1), `FAIL ${report.passed} passed, ${report.failed} failed against ${report.baseUrl}`);
  for (const [index, { id, name, status, detail }] of report.checks.entries()) {
    const suffix = detail ? ` -- ${detail}` : '';
    assert.equal(lines[index], `[${status.toUpperCase()}] ${id} ${name}${suffix}`);
  }
  return new Map(report.checks.map((check) => [check.id, check]));
}

function assertFailure(checks, id, ...diagnostics) {
  const check = checks.get(id);
  assert.equal(check?.status, 'fail', id);
  for (const diagnostic of diagnostics) assert.match(check.detail, diagnostic);
}

for (const script of ['suite', 'workflow', 'categories']) {
  test(`${script} prints help on stdout and argument errors on stderr`, async () => {
    const help = await runCli(script, ['-h']);
    assert.equal(help.code, 0);
    assert.equal(help.stderr, '');
    assert.match(help.stdout, new RegExp(`^Usage: node benchmarks/evaluator/cms-${script}\\.mjs`));
    assert.match(help.stdout, /--json/);

    const invalid = await runCli(script, ['--base-url', '--json']);
    assert.equal(invalid.code, 2);
    assert.equal(invalid.stdout, '');
    assert.ok(invalid.stderr.startsWith('--base-url requires a value\n\n'));
    assert.equal(invalid.stderr.split('\n\n').slice(1).join('\n\n'), help.stdout);
  });
}

test('suite reports a liveness alias and both unsupported readiness responses', async (t) => {
  let redirectFollowed = false;
  const baseUrl = await fakeCms(t, {
    'GET /health/live': () => [200, { status: 'starting' }],
    'GET /healthz': () => [200, { status: 'ok' }, { 'x-request-id': 'fixture-live' }],
    'GET /health/ready': () => [302, undefined, { location: '/api/v1/ready-target' }],
    'GET /ready-target': () => {
      redirectFollowed = true;
      return [200, { status: 'ok' }];
    },
    'GET /readyz': () => [200, '{"status":'],
  });

  const checks = assertHumanReport(await runCli('suite', [`--base-url=${baseUrl}/api/v1/`]), baseUrl);
  assert.equal(checks.get('CMS-01.01')?.status, 'pass');
  assert.equal(checks.get('CMS-01.01')?.detail, 'path /healthz');
  assertFailure(checks, 'CMS-01.02', /no supported path for ready: \/health\/ready -> 302, \/readyz -> 200/);
  assert.equal(redirectFollowed, false);
});

test('workflow reports malformed transition JSON, inconsistent problem metadata and invalid ordering', async (t) => {
  const timestamp = '2025-01-01T00:00:00Z';
  let draft;
  const routes = {
    'POST /auth/login': login,
    'POST /categories': (input) => [201, { ...input, id: 'fixture-category' }],
    'POST /articles': (input) => {
      routes[`GET /public/articles/${input.slug}`] = () => [404, {
        status: 410, code: 'GONE', requestId: 'fixture-body-id',
      }, { 'content-type': 'application/problem+json', 'x-request-id': 'fixture-header-id' }];
      draft = { ...input, id: 'fixture-draft', authorId: 'fixture-user', status: 'draft',
        version: 1, createdAt: timestamp, updatedAt: timestamp, publishedAt: null };
      return [201, draft, { etag: '"1"' }];
    },
    'POST /articles/fixture-draft/transition': () => [502, '{"status":'],
    'GET /articles/fixture-draft': () => [200, draft],
    'GET /public/articles': () => [200, page([])],
    'GET /articles': () => [200, page([
      { ...draft, status: 'archived' },
      { ...draft, id: 'earlier-id', updatedAt: 'invalid-timestamp', status: 'archived' },
    ])],
  };
  const baseUrl = await fakeCms(t, routes);

  const checks = assertHumanReport(await runCli('workflow', ['--base-url', baseUrl]), baseUrl);
  assert.equal(checks.get('WF-01')?.detail, 'draft fixture-draft created at v1');
  assertFailure(checks, 'WF-02',
    /submit workflow draft: expected HTTP 200, got POST \/articles\/fixture-draft\/transition -> 502 \{"status":/,
    /submit workflow draft: expected JSON body, got 502 "application\/json"/,
    /read submitted article.status: expected "in_review", got "draft"/);
  assertFailure(checks, 'WF-08',
    /public detail after archive: expected code NOT_FOUND, got "GONE"/,
    /public detail after archive: problem.status: expected 404, got 410/,
    /public detail after archive: problem.requestId must equal X-Request-ID: expected "fixture-header-id", got "fixture-body-id"/);
  assertFailure(checks, 'WF-10', /admin console list: updatedAt is not an RFC3339 timestamp/);
});

test('categories reports a malformed page, a reversed name tie and a non-problem conflict response', async (t) => {
  let category;
  const baseUrl = await fakeCms(t, {
    'POST /auth/login': login,
    'POST /categories': (input) => [201, category = { ...input, id: 'category-z' }],
    'PUT /categories/category-z': (input) => [200, category = { ...input, id: 'category-z' }],
    'GET /categories': () => [200, { ...page([category]), total: '1' }],
    'GET /public/categories': () => [200, page([category, { ...category, id: 'category-a' }])],
    'DELETE /categories/category-z': () => [409, { status: 409, code: 'CATEGORY_IN_USE' }],
  });

  const checks = assertHumanReport(await runCli('categories', ['--base-url', baseUrl]), baseUrl);
  assert.equal(checks.get('CAT-01')?.status, 'pass');
  assertFailure(checks, 'CAT-02', /console category list: total must be an integer/);
  assertFailure(checks, 'CAT-03', /public category list: id asc tie-break violated/);
  assertFailure(checks, 'CAT-06', /delete in-use category: expected application\/problem\+json, got 409 "application\/json"/);
});
