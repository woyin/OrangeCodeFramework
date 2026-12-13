import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

function runCli(command, args) {
  const entry = fileURLToPath(new URL(`./cms-${command}.mjs`, import.meta.url));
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

async function fakeCms(t, respond) {
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => respond(`${request.method} ${request.url}`, response, body));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

function json(response, status, body, headers) {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(body));
}

function assertFailedCheck(result, id, ...diagnostics) {
  assert.equal(result.code, 1, result.stderr);
  assert.equal(result.stderr, '');
  const report = JSON.parse(result.stdout);
  assert.equal(report.status, 'fail');
  const check = report.checks.find((entry) => entry.id === id);
  assert.equal(check?.status, 'fail', id);
  for (const diagnostic of diagnostics) assert.match(check.detail, diagnostic);
  return report;
}

const loopback = 'http://127.0.0.1';
const argumentErrors = [
  ['suite', ['--base-url=invalid-url'], 'invalid --base-url: invalid-url'],
  ['suite', ['--base-url=ftp://127.0.0.1'], '--base-url must use http or https: ftp://127.0.0.1'],
  ['categories', [`--base-url=${loopback}`, '--timeout-ms', '--json'], '--timeout-ms requires a value'],
  ['workflow', [`--base-url=${loopback}`, '--timeout-ms=0'], 'invalid timeout: 0'],
  ['audit-db', [`--base-url=${loopback}`], 'missing --container <name>'],
  ['audit-db', [`--base-url=${loopback}`, '--container=fixture-db', '--docker='], '--docker requires a value'],
];

for (const [command, args, diagnostic] of argumentErrors) {
  test(`${command} rejects ${diagnostic} as a CLI usage error`, async () => {
    const { code, stdout, stderr } = await runCli(command, args);
    assert.equal(code, 2);
    assert.equal(stdout, '');
    const [message, usage] = stderr.split('\n\n');
    assert.equal(message, diagnostic);
    assert.ok(usage?.startsWith(`Usage: node benchmarks/evaluator/cms-${command}.mjs `));
  });
}

const session = { csrfToken: 'fixture-token', user: { id: 'fixture-user' } };

test('categories rejects a gateway page returned as a successful draft creation', async (t) => {
  const baseUrl = await fakeCms(t, (route, response, body) => {
    if (route === 'POST /api/v1/auth/login') return json(response, 200, session);
    if (route === 'POST /api/v1/categories') {
      return json(response, 201, { ...JSON.parse(body), id: 'fixture-category' });
    }
    if (route === 'POST /api/v1/articles') {
      response.writeHead(201, { 'content-type': 'text/html' });
      return response.end('<html>Gateway page</html>');
    }
    return json(response, 503, { message: 'route outside fixture' });
  });

  const result = await runCli('categories', ['--base-url', baseUrl, '--json']);
  const report = assertFailedCheck(result, 'CAT-05', /create article in category: expected JSON body, got 201 "text\/html"/);
  assert.equal(report.checks.find(({ id }) => id === 'CAT-01')?.status, 'pass');
});

test('workflow reports a draft creation that exceeds the request deadline', async (t) => {
  let draftRequests = 0;
  const baseUrl = await fakeCms(t, (route, response) => {
    if (route === 'POST /api/v1/auth/login') return json(response, 200, session);
    if (route === 'POST /api/v1/categories') {
      return json(response, 201, { id: 'fixture-category', name: 'Fixture', slug: 'fixture' });
    }
    if (route === 'POST /api/v1/articles') {
      draftRequests += 1;
      return; // Leave the connection open so the evaluator's deadline aborts it.
    }
    return json(response, 503, { message: 'route outside fixture' });
  });

  const result = await runCli('workflow', [`--base-url=${baseUrl}`, '--timeout-ms=500', '--json']);
  assert.equal(draftRequests, 1);
  const report = assertFailedCheck(result, 'WF-01', /POST \/articles failed:.*timeout/i);
  assert.match(report.checks.find(({ id }) => id === 'WF-02')?.detail, /WF-01 must create the workflow article first/);
});

test('audit-db flags a category event recorded with the article target type', async (t) => {
  const categoryId = '22222222-2222-4222-8222-222222222222';
  const requestId = 'fixture-category-request';
  const baseUrl = await fakeCms(t, (route, response) => {
    if (route === 'POST /api/v1/auth/login') return json(response, 200, session);
    if (route === 'POST /api/v1/categories') {
      return json(response, 201, { id: categoryId }, { 'x-request-id': requestId });
    }
    return json(response, 503, { message: 'route outside fixture' });
  });

  const scratch = fileURLToPath(new URL('../../.ocf/', import.meta.url));
  await mkdir(scratch).catch((error) => {
    if (error.code !== 'EEXIST') throw error;
  });
  const workDir = await mkdtemp(join(scratch, 'cms-cli-validation-'));
  const docker = join(workDir, 'fake-docker');
  t.after(async () => {
    await unlink(docker).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    await rmdir(workDir);
  });
  const row = JSON.stringify({
    action: 'category.create',
    actor_id: session.user.id,
    target_id: categoryId,
    target_type: 'article',
    request_id: requestId,
  });
  await writeFile(docker, `#!/bin/sh
[ "$1" = exec ] && [ "$2" = -e ] && [ "$3" = 'PGOPTIONS=-c default_transaction_read_only=on' ] &&
  [ "$4" = fixture-db ] && [ "$5" = psql ] && [ "\${14}" = -c ] || exit 1
case "\${15}" in
  "SELECT jsonb_build_object('column_name', column_name)"*'FROM information_schema.columns'*) printf '%s\\n' '{"column_name":"occurred_at"}' ;;
  'SELECT jsonb_build_object('*"FROM audit_events WHERE target_id = '${categoryId}'::uuid"*) printf '%s\\n' '${row}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });

  const result = await runCli('audit-db', ['--base-url', baseUrl, '--container', 'fixture-db', '--docker', docker, '--json']);
  const report = assertFailedCheck(result, 'AUDIT-DB.01', /^category\.create: target_type: expected "category", got "article"$/);
  assert.equal(report.timestampColumn, 'occurred_at');
});
