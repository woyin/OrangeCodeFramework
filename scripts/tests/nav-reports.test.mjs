import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const cli = fileURLToPath(new URL('../../benchmarks/analysis/frontend-measure.mjs', import.meta.url));
const scratch = fileURLToPath(new URL('../../.ocf/', import.meta.url));
const exec = promisify(execFile);

async function fixture(t) {
  await mkdir(scratch, { mode: 0o700 }).catch((error) => {
    if (error.code !== 'EEXIST') throw error;
  });
  const dir = await mkdtemp(path.join(scratch, 'nav-reports-'));
  t.after(async () => {
    for (const name of await readdir(dir)) await unlink(path.join(dir, name));
    await rmdir(dir);
  });
  return dir;
}

async function run(dir, args, status = 0) {
  let result;
  try {
    result = await exec(process.execPath, [cli, ...args], {
      cwd: dir,
      env: { ...process.env, TMPDIR: dir, TMP: dir, TEMP: dir },
      timeout: 30_000,
    });
  } catch (error) {
    assert.equal(typeof error.code, 'number', error.message);
    result = error;
  }
  assert.equal(result.code ?? 0, status, result.stderr || result.stdout);
  return result;
}

async function report(dir, args, status = 0) {
  const out = path.join(dir, 'report.json');
  const { stdout, stderr } = await run(dir, [...args, '--json', '--out', out], status);
  assert.equal(stderr, '');
  const payload = JSON.parse(stdout);
  assert.deepEqual(JSON.parse(await readFile(out, 'utf8')), payload);
  return payload;
}

test('plan exposes the same machine-readable protocol with and without --json', async (t) => {
  const dir = await fixture(t);
  const plain = await run(dir, ['plan']);
  const json = await run(dir, ['plan', '--json']);
  assert.equal(plain.stderr + json.stderr, '');
  const plan = JSON.parse(plain.stdout);
  assert.deepEqual(plan, JSON.parse(json.stdout));
  assert.equal(plan.protocol, '02-experiment#6 frontend');
  assert.equal(plan.requiredMetrics['navigation.cold.scriptedNavigationMs.p95'], 'scripted navigation p95 (cold)');
  assert.deepEqual(plan.plan.slice(0, plan.warmup), [{ kind: 'warmup', index: 1, cache: 'warm' }]);
  assert.deepEqual(await readdir(dir), []);
});

test('size renders byte units and carries unresolved references into the saved receipt', async (t) => {
  const dir = await fixture(t);
  const script = ' '.repeat(2048);
  const css = ' '.repeat(1024 * 1024);
  await Promise.all([
    writeFile(path.join(dir, 'index.html'), '<script src="/entry.js"></script><script src="/missing.js"></script><link rel="stylesheet" href="/main.css">'),
    writeFile(path.join(dir, 'entry.js'), script),
    writeFile(path.join(dir, 'main.css'), css),
  ]);
  const args = ['size', '--arm', 'E', '--dist', dir];
  const { stdout, stderr } = await run(dir, args);
  assert.equal(stderr, '');
  assert.match(stdout, /^\| initial JS \(1 files\) \| 2\.0 KiB \| \d+ B \| \d+ B \|$/m);
  assert.match(stdout, /^\| initial CSS \(1 files\) \| 1\.00 MiB \|/m);
  assert.match(stdout, /^- entry\.js: raw 2\.0 KiB, gzip \d+ B, brotli \d+ B$/m);
  assert.match(stdout, /^unresolved references: missing\.js$/m);

  const receipt = await report(dir, args);
  const { initialJs, initialCss, unresolved, totals } = receipt.measurements.assets;
  assert.equal(initialJs.rawBytes, Buffer.byteLength(script));
  assert.equal(initialCss.rawBytes, Buffer.byteLength(css));
  assert.deepEqual(unresolved, ['missing.js']);
  assert.equal(totals.files, 3);
});

test('compare explains an observed sample shortfall even when both guardrails pass', async (t) => {
  const dir = await fixture(t);
  for (const [file, arm, count] of [['baseline.json', 'B', 10], ['treatment.json', 'E', 9]]) {
    await writeFile(path.join(dir, file), JSON.stringify({
      arm,
      protocol: { conditions: { browser: 'chromium' }, runs: { cold: 10, warm: 10 } },
      measurements: {
        assets: { initialJs: { gzipBytes: 1000 } },
        navigation: { cold: { scriptedNavigationMs: { count, p95: 100 } } },
      },
    }));
  }
  const args = ['compare', '--baseline', 'baseline.json', '--treatment', 'treatment.json'];
  const { stdout, stderr } = await run(dir, args, 3);
  assert.equal(stderr, '');
  assert.match(stdout, /^status: incomplete \| baseline B vs treatment E$/m);
  assert.match(stdout, /^\| gzip initial JS bytes \| 1000 \| 1000 \| 0 \| \d+ \| pass \|$/m);
  const detail = 'treatment cold scriptedNavigationMs sample count 9 < required 10';
  assert.ok(stdout.includes(`- samples: not verified - ${detail}`), stdout);

  const receipt = await report(dir, args, 3);
  assert.equal(receipt.status, 'incomplete');
  assert.equal(receipt.comparability.ok, false);
  assert.deepEqual(receipt.comparability.checks.filter(({ ok }) => !ok), [
    { id: 'samples', ok: false, detail },
  ]);
  assert.deepEqual(receipt.guardrails.map(({ verdict }) => verdict), ['pass', 'pass']);
  assert.deepEqual(receipt.missing, []);
  assert.deepEqual(receipt.notes, ['comparability not verified: samples']);
});

test('size failure exits with a structured diagnostic and writes no receipt', async (t) => {
  const dir = await fixture(t);
  const { stdout, stderr } = await run(dir, ['size', '--arm', 'B', '--dist', dir, '--out', 'report.json'], 1);
  assert.equal(stdout, '');
  assert.deepEqual(JSON.parse(stderr), {
    kind: 'frontend-measure-error',
    code: 'dist_missing_html',
    message: `missing index.html in ${dir}`,
  });
  assert.deepEqual(await readdir(dir), []);
});

test('navigate reports a minimal loopback run and records scripted phases in JSON', async (t) => {
  const dir = await fixture(t);
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (request.url === '/') {
      response.end('<!doctype html><main><h1>List</h1><a href="/detail">Read detail</a></main>');
    } else if (request.url === '/detail') {
      response.end('<!doctype html><main><article><h1>Detail</h1></article></main>');
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const args = ['navigate', '--arm', 'B', '--url', url, '--cold', '1', '--warm', '1', '--warmup', '1'];
  const { stdout, stderr } = await run(dir, args);
  assert.equal(stderr, '');
  assert.match(stdout, /^runs: cold 1, warm 1, warmup 1$/m);
  assert.match(stdout, /^\| ttfbMs \| p50 [\d.]+ \/ p90 [\d.]+ \/ p95 [\d.]+ \| p50 /m);
  assert.match(stdout, /^\| scriptedNavigationMs \| NA \| NA \|$/m);
  assert.match(stdout, /^a11y: images missing alt 0, interactive without name 0$/m);
  assert.match(stdout, /^- scripted navigation latency not configured \(--action-selector missing\)$/m);
  assert.doesNotMatch(stdout, /scripted diagnostics/);

  const receipt = await report(dir, [
    ...args, '--action-selector', 'a', '--action-expect-url', '/detail', '--action-expect-selector', 'main article h1',
  ]);
  assert.equal(receipt.protocol.url, url);
  assert.deepEqual(receipt.protocol.action, {
    selector: 'a', expectUrlContains: '/detail', expectSelector: 'main article h1',
  });
  assert.equal(receipt.measurements.assets, null);
  const { cold, warm, runs } = receipt.measurements.navigation;
  assert.deepEqual(runs, { cold: 1, warm: 1, warmup: 1 });
  for (const sample of [cold, warm]) {
    assert.equal(sample.scriptedNavigationMs.count, 1);
    assert.ok(Number.isFinite(sample.scriptedNavigationMs.p95));
    assert.equal(sample.diagnostics.samples, 1);
    assert.equal(sample.diagnostics.urlChangedCount, 1);
    assert.equal(sample.diagnostics.contentVisibleCount, 1);
    assert.equal(sample.diagnostics.failureCount, 0);
    assert.deepEqual(sample.diagnostics.detailApiMs, { count: 0, p50: null });
  }
});
