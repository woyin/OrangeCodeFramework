import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rmdir, unlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, relative, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const auth = ['--auth-email', 'synthetic@example.test'];

async function scratch(t) {
  const parent = join(root, '.ocf');
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(join(parent, 'bench-runtime-edge-'));
  t.after(async () => {
    for (const name of await readdir(dir)) await unlink(join(dir, name));
    await rmdir(dir);
  });
  return dir;
}

async function bench(args, extraEnv = {}) {
  const child = spawn(process.execPath, ['scripts/bench.mjs', ...args], {
    cwd: root,
    env: { ...process.env, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5000,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const [code, signal] = await once(child, 'close');
  assert.equal(signal, null, stderr);
  return { code, stdout, stderr };
}

async function receipt(args, expectedCode, env) {
  const { code, stdout, stderr } = await bench([...args, '--json'], env);
  assert.equal(code, expectedCode, stderr || stdout);
  assert.equal(stderr, '');
  return JSON.parse(stdout);
}

async function loopback(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  return `http://127.0.0.1:${server.address().port}`;
}

function runtime(url, out, args = []) {
  return ['runtime', '--arm', 'B', '--base-url', url, '--out', out, ...args];
}

test('runtime rejects incompatible load options before contacting the server or writing evidence', async (t) => {
  const dir = await scratch(t);
  let requests = 0;
  const url = await loopback(t, (_request, response) => {
    requests += 1;
    response.writeHead(500).end();
  });
  const cases = [
    ['relative/path', [], /absolute http\(s\) URL/],
    ['ftp://127.0.0.1', [], /must use http or https/],
    [url, ['--mode', 'unknown'], /--mode must be closed-loop or open-loop/],
    [url, ['--rates', '1'], /--rates requires --mode open-loop/],
    [url, ['--mode', 'open-loop', '--concurrency', '1'], /--concurrency requires --mode closed-loop/],
    [url, ['--mode', 'open-loop', '--rates', '1e16', '--warmup-sec', '1'], /safe arrival counts/],
    [url, ['--workload', 'unknown'], /Unknown --workload/],
    [url, ['--mode', 'open-loop', '--workload', 'seeded-read'], /require authentication and --mode open-loop/],
    [url, [...auth, '--workload', 'seeded-read'], /require authentication and --mode open-loop/],
    [url, auth, /--auth-email requires .*OCF_RUNTIME_AUTH_PASSWORD/],
    [url, ['--auth-password', 'synthetic-credential'], /requires --auth-email/],
  ];
  for (const [baseUrl, options, message] of cases) {
    const { code, stderr } = await bench(runtime(baseUrl, join(dir, 'rejected.json'), options), {
      OCF_RUNTIME_AUTH_PASSWORD: options.includes('seeded-read') ? 'synthetic-credential' : '  ',
    });
    assert.equal(code, 2, stderr);
    assert.match(stderr, message);
  }
  assert.equal(requests, 0);
  assert.deepEqual(await readdir(dir), []);
});

test('runtime stops at login rejection, missing cookies, or a missing CSRF token for writes', async (t) => {
  const dir = await scratch(t);
  const requests = [];
  const responses = [
    { status: 401, body: 'synthetic rejection' },
    { status: 200, body: 'not JSON', cookie: 'session=fixture' },
    { status: 200, body: '{}' },
    { status: 200, body: '{}', cookie: 'session=fixture' },
  ];
  const url = await loopback(t, (request, response) => {
    const result = responses[requests.length];
    requests.push([request.method, request.url]);
    request.resume();
    if (!result) return response.writeHead(500).end();
    if (result.cookie) response.setHeader('Set-Cookie', result.cookie);
    response.writeHead(result.status).end(result.body);
  });
  const args = runtime(`${url}/tenant/api/v1///?ignored=1`, join(dir, 'login.json'), [
    '--mode', 'open-loop', '--rates', '1', '--duration-sec', '0.1', '--workload', 'seeded-mixed', ...auth,
  ]);
  for (const [index, message] of [
    /login rejected with HTTP 401/, /login rejected with HTTP 200/, /no session cookie/, /requires a CSRF token/,
  ].entries()) {
    const report = await receipt(args, 1, { OCF_RUNTIME_AUTH_PASSWORD: 'synthetic-credential' });
    assert.equal(report.kind, 'harness-error');
    assert.equal(report.command, 'runtime');
    assert.match(report.message, message);
    if (index < 2) {
      assert.deepEqual(report.details, {
        apiBase: `${url}/tenant/api/v1`, status: responses[index].status, body: responses[index].body,
      });
    }
    assert.equal(requests.length, index + 1);
    assert.deepEqual(requests[index], ['POST', '/tenant/api/v1/auth/login']);
  }
  assert.deepEqual(await readdir(dir), []);
});

test('a loopback request timeout survives in the persisted receipt and open-loop report', async (t) => {
  const dir = await scratch(t);
  const paths = [];
  const url = await loopback(t, (request, _response) => { paths.push(request.url); });
  const out = join(dir, 'timeout.json');
  const result = await receipt(runtime(`${url}/tenant/`, out, [
    '--mode', 'open-loop', '--rates', '1', '--duration-sec', '0.1', '--warmup-sec', '0.1',
    '--cooldown-sec', '0.01', '--timeout-ms', '250',
  ]), 1);
  const { receiptPath, ...persisted } = result;
  assert.equal(receiptPath, relative(root, out).split(sep).join('/'));
  assert.deepEqual(JSON.parse(await readFile(out, 'utf8')), persisted);
  assert.deepEqual(paths, Array(2).fill('/tenant/api/v1/public/articles?page=1&pageSize=20'));
  assert.equal(result.apiBase, `${url}/tenant/api/v1`);
  assert.equal(result.status, 'fail');
  assert.equal(result.scoredProtocolConformant, false);
  assert.deepEqual(result.totals, {
    requests: 1, arrivals: 1, missedArrivals: 0, errors: 1, errorRate: 1, requestsPerSecond: 10,
  });
  assert.deepEqual(result.endpoints[0].statuses, { 'network-error': 1 });
  assert.equal(result.endpoints[0].latencyMs.samples, 1);
  assert.deepEqual(result.endpoints[1].statuses, {});
  assert.equal(result.endpoints[1].latencyMs.p95, null);
  assert.deepEqual(result.perRate[0].repeats[0].totals, result.totals);
  assert.equal(result.guardrails[0].observed, 100);
  assert.equal(result.guardrails[0].verdict, 'fail');

  const output = join(dir, 'summary.md');
  const summary = await receipt(['report', '--input-dir', dir, '--output', output], 0);
  assert.deepEqual(summary.counts, { receipts: 1, qualification: 0, runtime: 1, stageReports: 0, unreadable: 0 });
  assert.equal(summary.claimsComparativeAdvantage, false);
  const markdown = await readFile(output, 'utf8');
  assert.match(markdown, /\| B \| open-loop-fixed-arrival-rate \| 0\.1s \/ 1 req\/s × 1 \| 1 \| 10 req\/s \| [^|]+ \| 100% \| maxHTTPErrorRatePct=fail \|/);
  assert.match(markdown, /正式运行时对照：NOT_RUN/);
  assert.ok(markdown.includes(`运行协议偏差：${result.protocolDeviation}`));
  assert.ok(markdown.includes(`未测量：${result.unmeasured.join('、')}`));
});

test('approved stage preflight keeps the external runner distinct from engine readiness', async (t) => {
  const dir = await scratch(t);
  const args = ['run', '--approve-spend', '--fixtures', dir];
  const env = { MODEL_API_KEY: 'synthetic-preflight-value' };
  const refused = await receipt(args, 3, env);
  assert.equal(refused.executedRuns, 0);
  assert.equal(refused.status, 'NOT_RUN');
  const missing = refused.missingPrerequisites;
  assert.ok(missing.some(({ id, engine }) => id === 'external-model-runner' && engine === false));
  assert.ok(missing.every(({ id }) => !['owner-spend-approval', 'model-credential'].includes(id)));
  const engineIds = missing.filter(({ engine }) => engine).map(({ id }) => id);
  assert.deepEqual(refused.readiness, {
    readyForExternalRunner: engineIds.length === 0,
    missingEnginePrerequisites: engineIds,
  });
  const dry = await bench([...args, '--dry-run'], env);
  assert.equal(dry.code, 0, dry.stderr);
  assert.match(dry.stdout, /^budget ceilings: \d+ runs,/m);
  assert.match(dry.stdout, /^experiment status: NOT_RUN \(no paid execution\)$/m);
  assert.match(dry.stdout, /^status: DRY_RUN$/m);
  assert.deepEqual(await readdir(dir), []);
});
