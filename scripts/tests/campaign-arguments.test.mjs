import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { CREDENTIAL_ENV, runCampaign } from '../../benchmarks/analysis/runtime-campaign.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const script = join(repo, 'benchmarks/analysis/runtime-campaign.mjs');

function scratch(t) {
  const root = join(repo, '.ocf');
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'campaign-arguments-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function cli(args, env = {}) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: repo, encoding: 'utf8', env, timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(result.stderr, '');
  return result;
}

for (const [args, diagnostic] of [
  [['--sample-seconds', '30'], /unknown option .*--sample-seconds/i],
  [['--repeats', '1.5'], /--repeats must be a non-negative integer/],
  [['--rates', '50,,100'], /--rates must be a comma-separated list of positive numbers/],
  [['--arm', 'C'], /unknown --arm C/],
  [['--workload', 'seeded-write'], /unknown --workload seeded-write/],
]) {
  test(`CLI rejects ${args.join(' ')} before creating campaign evidence`, (t) => {
    const out = join(scratch(t), 'campaign');
    const result = cli(['plan', '--out', out, ...args]);
    assert.equal(result.status, 2);
    assert.match(result.stdout, /^usage error:/);
    assert.match(result.stdout, diagnostic);
    assert.equal(existsSync(out), false);
  });
}

test('CLI reports a local filesystem failure separately from bad arguments', (t) => {
  const dir = scratch(t);
  const file = join(dir, 'operator-notes');
  writeFileSync(file, 'preserve these notes\n');
  const result = cli(['plan', '--out', join(file, 'campaign')]);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /^campaign failed: .*ENOTDIR/);
  assert.deepEqual(readdirSync(dir), ['operator-notes']);
  assert.equal(readFileSync(file, 'utf8'), 'preserve these notes\n');
});

test('CLI rejects missing and whitespace credentials while allowing a dry run at the same path', (t) => {
  const out = join(scratch(t), 'campaign');
  const args = ['run', '--arm', 'B', '--base-url-B', 'http://127.0.0.1:0', '--out', out];
  for (const env of [{}, { [CREDENTIAL_ENV]: '  ' }]) {
    const result = cli(args, env);
    assert.equal(result.status, 2);
    assert.match(result.stdout, /^campaign failed: real campaign runs need OCF_RUNTIME_AUTH_PASSWORD in the environment/);
    assert.equal(existsSync(out), false);
  }

  const preview = cli([...args, '--dry-run']);
  assert.equal(preview.status, 0);
  assert.match(preview.stdout, /^runtime campaign dry run:/);
  assert.match(preview.stdout, /^label: dry-run \(blockers: dry run: no load was generated/m);
  assert.deepEqual(readdirSync(join(out, 'receipts')), []);
  assert.deepEqual(readdirSync(join(out, 'logs')), []);
});

test('a success marker without a request count cannot satisfy the planned cell', async (t) => {
  const outDir = scratch(t);
  const planText = readFileSync(join(repo, 'benchmark/plan.json'), 'utf8');
  const plan = JSON.parse(planText);
  const [firstRate, secondRate] = plan.runtime.ratesPerSecond;
  const incomplete = JSON.stringify({
    kind: 'runtime-load-receipt', status: 'pass', arm: 'B', workloadMode: 'seeded-read',
  });
  const truncated = '{"kind":"runtime-load-receipt",';
  const { summary, exitCode } = await runCampaign({
    plan, planText, outDir, arms: ['B'], workloads: ['seeded-read'],
    armUrls: { B: 'http://127.0.0.1:0' },
    overrides: { repeats: 1, ratesPerSecond: [firstRate, secondRate] },
    env: { [CREDENTIAL_ENV]: 'offline-test-placeholder' },
    executeCell: async ({ cell }) => {
      writeFileSync(cell.outPath, cell.ratePerSecond === firstRate ? incomplete : truncated);
      return { exitCode: 0 };
    },
  });
  assert.equal(exitCode, 1);
  assert.equal(summary.formal, false);
  assert.deepEqual(summary.counts, { cells: 2, executed: 2, passed: 0, failed: 2, receiptsSaved: 1, notRun: 0 });
  const missingCount = summary.failures.find(({ ratePerSecond }) => ratePerSecond === firstRate);
  assert.equal(missingCount.failure.reason, 'receipt does not match this cell: receipt recorded no requests');
  assert.equal(missingCount.observed.requests, null);
  assert.equal(readFileSync(join(outDir, missingCount.receiptPath), 'utf8'), incomplete);
  const invalidJson = summary.failures.find(({ ratePerSecond }) => ratePerSecond === secondRate);
  assert.equal(invalidJson.failure.reason, 'loader wrote no receipt');
  assert.equal(invalidJson.observed, null);
  assert.equal(readFileSync(join(outDir, invalidJson.receiptPath), 'utf8'), truncated);
  assert.deepEqual(JSON.parse(readFileSync(join(outDir, 'summary.json'), 'utf8')), summary);
});
