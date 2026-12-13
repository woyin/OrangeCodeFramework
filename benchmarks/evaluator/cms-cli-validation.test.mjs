import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

function runCli(command, args, { env, nodeArgs = [] } = {}) {
  const entry = fileURLToPath(new URL(`./cms-${command}.mjs`, import.meta.url));
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [...nodeArgs, entry, ...args], {
      env: { CMS_USER_PASSWORD: 'local-fixture-only', ...env },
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
  const windows = process.platform === 'win32';
  const docker = windows ? 'fake-docker' : join(workDir, 'fake-docker');
  const launcher = join(workDir, windows ? 'fake-docker.cmd' : 'fake-docker');
  const fixture = join(workDir, 'fake-docker.cjs');
  const preload = join(workDir, 'launch-cmd.cjs');
  t.after(async () => {
    for (const file of [launcher, fixture, preload]) {
      await unlink(file).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
    await rmdir(workDir);
  });
  const row = JSON.stringify({
    action: 'category.create',
    actor_id: session.user.id,
    target_id: categoryId,
    target_type: 'article',
    request_id: requestId,
  });
  await writeFile(fixture, `
const assert = require('node:assert/strict');
const args = process.env.FIXTURE_DOCKER_ARGS
  ? JSON.parse(process.env.FIXTURE_DOCKER_ARGS)
  : process.argv.slice(2);
assert.deepEqual(args.slice(0, 5), [
  'exec', '-e', 'PGOPTIONS=-c default_transaction_read_only=on', 'fixture-db', 'psql',
]);
assert.equal(args.length, 15);
assert.equal(args[13], '-c');
const sql = args[14];
if (sql.startsWith("SELECT jsonb_build_object('column_name', column_name)") &&
    sql.includes('FROM information_schema.columns')) {
  console.log('{"column_name":"occurred_at"}');
} else {
  assert.ok(sql.startsWith('SELECT jsonb_build_object('));
  assert.ok(sql.includes("FROM audit_events WHERE target_id = '${categoryId}'::uuid"));
  console.log(${JSON.stringify(row)});
}
`);

  const env = { FIXTURE_NODE: process.execPath };
  const nodeArgs = [];
  if (windows) {
    await writeFile(launcher, '@echo off\r\n"%FIXTURE_NODE%" "%~dp0fake-docker.cjs"\r\nexit /b %errorlevel%\r\n');
    // execFile cannot launch a batch file directly. Keep SQL out of cmd.exe's command line.
    await writeFile(preload, `
const childProcess = require('node:child_process');
const { syncBuiltinESMExports } = require('node:module');
const { execFile } = childProcess;
childProcess.execFile = (file, args, options, callback) => {
  if (file !== 'fake-docker') return execFile(file, args, options, callback);
  return execFile(process.env.FIXTURE_CMD, ['/d', '/c', file], {
    ...options,
    cwd: process.env.PATH,
    env: { ...process.env, FIXTURE_DOCKER_ARGS: JSON.stringify(args) },
  }, callback);
};
syncBuiltinESMExports();
`);
    Object.assign(env, {
      SystemRoot: process.env.SystemRoot,
      FIXTURE_CMD: process.env.ComSpec ?? join(process.env.SystemRoot, 'System32', 'cmd.exe'),
      PATH: workDir,
      PATHEXT: '.CMD',
    });
    nodeArgs.push('--require', preload);
  } else {
    await writeFile(launcher, '#!/bin/sh\nexec "$FIXTURE_NODE" "$0.cjs" "$@"\n', { mode: 0o700 });
  }

  const result = await runCli('audit-db', ['--base-url', baseUrl, '--container', 'fixture-db', '--docker', docker, '--json'], { env, nodeArgs });
  const report = assertFailedCheck(result, 'AUDIT-DB.01', /^category\.create: target_type: expected "category", got "article"$/);
  assert.equal(report.timestampColumn, 'occurred_at');
});
