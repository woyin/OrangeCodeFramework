import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { FIXED_CONDITIONS, RUN_COUNTS, resourcePath } from '../../benchmarks/analysis/frontend-measure.mjs';

const cli = fileURLToPath(new URL('../../benchmarks/analysis/frontend-measure.mjs', import.meta.url));
const scratch = fileURLToPath(new URL('../../.ocf/', import.meta.url));

async function fixtureDirectory(t) {
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(path.join(scratch, 'frontend-measure-boundary-fixture-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function runCli(args) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 10_000 });
}

function assertCliError(args, status, code, message) {
  const result = runCli(args);
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr);
  assert.equal(result.stdout, '');
  const error = JSON.parse(result.stderr);
  assert.equal(error.kind, 'frontend-measure-error');
  assert.equal(error.code, code);
  assert.match(error.message, message);
  return error.message;
}

const invalidArguments = [
  ['extra positional argument', ['plan', 'unexpected'], /^unexpected argument: unexpected$/],
  ['flag in place of a value', ['size', '--arm', '--json'], /^missing value for --arm$/],
  ['empty receipt list', ['compare', '--baseline', 'baseline.json', '--treatment', ' , '], /^compare requires --baseline and --treatment$/],
  ['repeated flags exceed the total receipt limit', ['compare', '--baseline', 'baseline.json', '--treatment', 'nav.json, size.json', '--treatment', 'extra.json'], /^--treatment accepts at most two receipts/],
  ['fractional warm-up count', ['navigate', '--arm', 'B', '--url', 'http://127.0.0.1:1/', '--warmup', '1.5'], /^--warmup must be a positive integer$/],
];

for (const [name, args, message] of invalidArguments) {
  test(`CLI rejects ${name}`, () => {
    assertCliError(args, 2, 'usage', message);
  });
}

test('compare identifies the missing second receipt of a split arm and leaves no report', async (t) => {
  const dir = await fixtureDirectory(t);
  const baseline = path.join(dir, 'baseline.json');
  const navigation = path.join(dir, 'navigate.json');
  const missing = path.join(dir, 'missing-size.json');
  await Promise.all([
    writeFile(baseline, JSON.stringify({ arm: 'B' })),
    writeFile(navigation, JSON.stringify({ arm: 'E', mode: 'navigate' })),
  ]);

  const message = assertCliError([
    'compare', '--baseline', baseline, '--treatment', `${navigation}, ${missing}`,
    '--out', path.join(dir, 'comparison.json'), '--json',
  ], 1, 'receipt_unreadable', /^cannot read receipt /);
  assert.ok(message.startsWith(`cannot read receipt ${missing}:`), message);
  assert.deepEqual((await readdir(dir)).sort(), ['baseline.json', 'navigate.json']);
});

test('compare distinguishes malformed receipt JSON from a missing file', async (t) => {
  const dir = await fixtureDirectory(t);
  const baseline = path.join(dir, 'baseline.json');
  const treatment = path.join(dir, 'malformed.json');
  await Promise.all([
    writeFile(baseline, JSON.stringify({ arm: 'B' })),
    writeFile(treatment, '{"arm":"E"'),
  ]);

  const message = assertCliError([
    'compare', '--baseline', baseline, '--treatment', treatment,
  ], 1, 'receipt_invalid', /is not valid JSON/);
  assert.ok(message.startsWith(`receipt ${treatment} is not valid JSON:`), message);
});

test('compare reports inconclusive evidence when only one receipt records conditions', async (t) => {
  const dir = await fixtureDirectory(t);
  const baseline = path.join(dir, 'baseline.json');
  const treatment = path.join(dir, 'treatment.json');
  const measurements = {
    assets: { initialJs: { gzipBytes: 1000 } },
    navigation: { cold: { scriptedNavigationMs: { count: RUN_COUNTS.cold, p95: 100 } } },
  };
  await Promise.all([
    writeFile(baseline, JSON.stringify({ arm: 'B', measurements, protocol: { conditions: FIXED_CONDITIONS, runs: RUN_COUNTS } })),
    writeFile(treatment, JSON.stringify({ arm: 'E', measurements, protocol: { runs: RUN_COUNTS } })),
  ]);

  const result = runCli(['compare', '--baseline', baseline, '--treatment', treatment]);
  assert.ifError(result.error);
  assert.equal(result.status, 3, result.stderr);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /^status: incomplete \| baseline B vs treatment E$/m);
  assert.match(result.stdout, /- conditions: not verified - fixed conditions recorded on only one receipt/);
  assert.match(result.stdout, /## notes\n- comparability not verified: conditions/);
});

test('size keeps missing modules and symlink targets out of measured resources', async (t) => {
  const dir = await fixtureDirectory(t);
  const dist = path.join(dir, 'dist');
  const outside = path.join(dir, 'outside.js');
  const files = {
    'index.html': '<script src="/entry.js?v=1#main"></script><script src="/linked.js"></script><link rel="icon" href="/icon.svg">',
    'entry.js': 'import "./missing.js";',
    'font.woff2': Buffer.from([0x77, 0x4f, 0x46, 0x32]),
    'icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
    'metadata.json': '{}',
  };
  await mkdir(dist);
  await Promise.all([
    ...Object.entries(files).map(([name, contents]) => writeFile(path.join(dist, name), contents)),
    writeFile(outside, 'export const external = true;'),
  ]);
  await symlink(outside, path.join(dist, 'linked.js'), 'file');

  const { measurements: { assets } } = JSON.parse(execFileSync(
    process.execPath, [cli, 'size', '--arm', 'B', '--dist', dist, '--json'],
    { encoding: 'utf8', timeout: 10_000 },
  ));
  assert.deepEqual(assets.files.map(({ path: name, kind }) => [name, kind]), [
    ['entry.js', 'js'], ['font.woff2', 'font'], ['icon.svg', 'image'],
    ['index.html', 'html'], ['metadata.json', 'other'],
  ]);
  assert.deepEqual(assets.initialJs.files, ['entry.js']);
  assert.equal(assets.initialJs.rawBytes, Buffer.byteLength(files['entry.js']));
  assert.equal(assets.totals.rawBytes, Object.values(files).reduce((bytes, contents) => bytes + Buffer.byteLength(contents), 0));
  assert.deepEqual(assets.unresolved, ['linked.js', 'missing.js']);
});

test('resourcePath returns an empty path for an invalid resource URL', () => {
  assert.equal(resourcePath('http://[::1/private'), '');
});
