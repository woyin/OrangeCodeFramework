import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CREDENTIAL_ENV, CREDENTIAL_FIELD, EXIT, PRIMARY_ARMS, buildMatrix, cellCommand, claimOutputDir,
  defaultExecuteCell, loadQualifications, main, resolveProtocol, runCampaign,
} from '../../benchmarks/analysis/runtime-campaign.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const script = join(repo, 'benchmarks/analysis/runtime-campaign.mjs');
const loaderScript = join(repo, 'scripts/bench.mjs');
const planText = readFileSync(join(repo, 'benchmark/plan.json'), 'utf8');
const plan = JSON.parse(planText);
const readJSON = (path) => JSON.parse(readFileSync(path, 'utf8'));

// Temporary state lives under the project .ocf/ scratch directory only.
function temp(t, label) {
  const root = join(repo, '.ocf');
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'runtime-campaign-test-' + label + '-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const smallMatrix = { arms: ['B'], workloads: ['seeded-read'] };

/** Fake loader: writes the same receipt shape scripts/bench.mjs writes, without any network I/O. */
function fakeLoader({ fail = new Set(), omit = new Set(), durationMs = 1, patch = new Map() } = {}) {
  const calls = [];
  const executeCell = async ({ cell }) => {
    calls.push(cell.cellId);
    mkdirSync(join(cell.outPath, '..'), { recursive: true });
    mkdirSync(join(cell.logPath, '..'), { recursive: true });
    writeFileSync(cell.logPath, '# ' + cell.command + '\nexitCode: 0\n');
    if (omit.has(cell.cellId)) return { exitCode: 1, durationMs, stderrTail: 'loader crashed' };
    const failing = fail.has(cell.cellId);
    writeFileSync(cell.outPath, JSON.stringify({
      schemaVersion: '1.0',
      kind: 'runtime-load-receipt',
      command: 'runtime',
      status: failing ? 'fail' : 'pass',
      arm: cell.arm,
      workloadMode: cell.workload,
      totals: { requests: 100, errors: failing ? 9 : 0, errorRate: failing ? 0.09 : 0, requestsPerSecond: cell.ratePerSecond },
      latencyMs: { p50: 3, p95: 9, p99: 20 },
      guardrails: [{ id: 'maxHTTPErrorRatePct', limit: 1, observed: failing ? 9 : 0, unit: 'percent', verdict: failing ? 'fail' : 'pass' }],
      ...(patch.get(cell.cellId) ?? {}),
    }, null, 2));
    return { exitCode: failing ? 1 : 0, durationMs, stderrTail: '' };
  };
  return { executeCell, calls };
}

function writeQualification(dir, arm, overrides = {}) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'qualification-' + arm + '.json'), JSON.stringify({
    schemaVersion: '1.0', kind: 'qualification-receipt', command: 'qualify', status: 'pass',
    arm, passed: 12, failed: 0, ...overrides,
  }, null, 2));
}

/** Every file under a directory keyed by relative path, so "evidence unchanged" is byte-exact. */
function snapshotTree(root) {
  const snapshot = new Map();
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      snapshot.set(path.slice(root.length + 1), readFileSync(path).toString('base64'));
    }
  };
  walk(root);
  return snapshot;
}

const fixtureCredential = 'runtime-fixture-secret-value';
const run = (outDir, extra = {}) => runCampaign({
  plan, planText, outDir, armUrls: { B: 'http://127.0.0.1:1', E: 'http://127.0.0.1:2' },
  qualificationDir: join(outDir, 'qualifications'), now: () => '2026-01-01T00:00:00.000Z',
  env: { [CREDENTIAL_ENV]: fixtureCredential }, ...extra,
});

test('plan matrix covers 2 arms x 2 workloads x 3 rates x 5 repeats in a reproducible random order', () => {
  const first = buildMatrix({ runtime: plan.runtime, seed: plan.randomizationSeed });
  const second = buildMatrix({ runtime: plan.runtime, seed: plan.randomizationSeed });
  assert.equal(first.cells.length, 60);
  assert.deepEqual(first.cells.map(({ cellId }) => cellId), second.cells.map(({ cellId }) => cellId));
  assert.notDeepEqual(first.cells.map(({ cellId }) => cellId), first.plannedOrder);
  assert.deepEqual([...new Set(first.cells.map(({ arm }) => arm))].sort(), [...PRIMARY_ARMS].sort());
  assert.deepEqual([...new Set(first.cells.map(({ workload }) => workload))].sort(), ['seeded-mixed', 'seeded-read']);
  assert.deepEqual([...new Set(first.cells.map(({ ratePerSecond }) => ratePerSecond))].sort((left, right) => left - right), plan.runtime.ratesPerSecond);
  const perCombination = new Map();
  for (const cell of first.cells) {
    const key = cell.arm + '/' + cell.workload + '/' + cell.ratePerSecond;
    perCombination.set(key, (perCombination.get(key) ?? 0) + 1);
  }
  assert.equal(perCombination.size, 12);
  assert.ok([...perCombination.values()].every((count) => count === plan.runtime.repetitions));
  assert.deepEqual(first.cells.map(({ position }) => position), Array.from({ length: 60 }, (_, index) => index + 1));
  const otherSeed = buildMatrix({ runtime: plan.runtime, seed: plan.randomizationSeed + 1 });
  assert.notDeepEqual(otherSeed.cells.map(({ cellId }) => cellId), first.cells.map(({ cellId }) => cellId));
  // The matrix must follow the effective protocol repeats, so a --repeats override cannot leave the cell
  // list at 5 repeats while plannedCells/plannedSeconds claim 1.
  const singleRepeat = buildMatrix({
    runtime: plan.runtime, seed: plan.randomizationSeed, repeats: 1, arms: ['B'], workloads: ['seeded-read'],
  });
  assert.equal(singleRepeat.cells.length, 3);
  assert.equal(singleRepeat.repeats, 1);
  assert.equal(singleRepeat.cells.length, resolveProtocol(plan.runtime, { repeats: 1 }, smallMatrix).plannedCells);
  assert.deepEqual(singleRepeat.cells.map(({ repeat }) => repeat), [1, 1, 1]);
});

test('full-duration protocol comes from plan.json#runtime and shortened overrides are declared', () => {
  const full = resolveProtocol(plan.runtime);
  assert.equal(full.conformant, true);
  assert.deepEqual(full.deviations, []);
  assert.deepEqual(full.ratesPerSecond, plan.runtime.ratesPerSecond);
  assert.equal(full.warmupSec, plan.runtime.warmupSeconds);
  assert.equal(full.sampleSec, plan.runtime.sampleSeconds);
  assert.equal(full.cooldownSec, plan.runtime.cooldownSeconds);
  assert.equal(full.repeats, plan.runtime.repetitions);
  // 60 cells x 270s: rates alone undercount by arms (2) and workloads (2).
  const perCellSeconds = plan.runtime.warmupSeconds + plan.runtime.sampleSeconds + plan.runtime.cooldownSeconds;
  assert.equal(full.secondsPerCell, perCellSeconds);
  assert.equal(full.plannedCells, 2 * 2 * 3 * plan.runtime.repetitions);
  assert.equal(full.plannedSeconds, 60 * perCellSeconds);
  assert.equal(full.plannedSeconds, 16200);
  assert.notEqual(full.plannedSeconds, 3 * plan.runtime.repetitions * perCellSeconds);
  assert.equal(resolveProtocol(plan.runtime, {}, { arms: ['B'], workloads: ['seeded-read'] }).plannedSeconds,
    plan.runtime.repetitions * 3 * perCellSeconds);
  const shortened = resolveProtocol(plan.runtime, { warmupSec: 1, sampleSec: 1, cooldownSec: 0, repeats: 1, ratesPerSecond: [20] });
  assert.equal(shortened.conformant, false);
  assert.deepEqual(shortened.deviations, ['ratesPerSecond', 'warmupSec', 'sampleSec', 'cooldownSec', 'repeats']);
});

test('cell command reuses the existing loader with the frozen durations and no persisted credential', () => {
  const protocol = resolveProtocol(plan.runtime);
  const cell = { cellId: 'arm-B-seeded-read-50rps-r1', arm: 'B', workload: 'seeded-read', ratePerSecond: 50, repeat: 1 };
  const args = cellCommand(cell, protocol, { baseUrl: 'http://127.0.0.1:9', outPath: '/tmp/r.json', authEmail: 'runtime-1@example.test' });
  assert.equal(args[0], 'scripts/bench.mjs');
  assert.equal(args[1], 'runtime');
  const pairs = new Map();
  for (let index = 2; index < args.length; index += 2) pairs.set(args[index], args[index + 1]);
  assert.equal(pairs.get('--arm'), 'B');
  assert.equal(pairs.get('--mode'), 'open-loop');
  assert.equal(pairs.get('--rates'), '50');
  assert.equal(pairs.get('--duration-sec'), String(plan.runtime.sampleSeconds));
  assert.equal(pairs.get('--warmup-sec'), String(plan.runtime.warmupSeconds));
  assert.equal(pairs.get('--cooldown-sec'), String(plan.runtime.cooldownSeconds));
  // One cell is exactly one repeat; the campaign, not the loader, provides the repetition dimension.
  assert.equal(pairs.get('--repeats'), '1');
  assert.notEqual(pairs.get('--repeats'), String(plan.runtime.repetitions));
  assert.equal(pairs.get('--workload'), 'seeded-read');
  assert.equal(pairs.get('--out'), '/tmp/r.json');
  assert.equal(pairs.get('--auth-email'), 'runtime-1@example.test');
  // The credential never enters argv: the loader reads CREDENTIAL_ENV itself, so no value and no
  // placeholder can leak into a process list.
  assert.equal(args.includes('--auth-' + CREDENTIAL_FIELD), false);
  assert.equal(args.some((arg) => arg.includes(CREDENTIAL_ENV)), false);
  assert.equal(args.some((arg) => arg.includes('runtime-1@example.test') && arg !== 'runtime-1@example.test'), false);
});

test('a real run passes the credential through the child environment only', async (t) => {
  const outDir = temp(t, 'credential');
  const loader = fakeLoader();
  const seen = [];
  const { summary } = await run(outDir, {
    executeCell: async (input) => { seen.push(input); return loader.executeCell(input); },
    ...smallMatrix,
  });
  assert.equal(summary.counts.passed, 15);
  assert.equal(seen.length, 15);
  for (const { cell, env } of seen) {
    assert.equal(cell.argv, undefined, 'no resolved-credential argv is constructed');
    assert.equal(cell.args.includes('--auth-' + CREDENTIAL_FIELD), false, 'the credential flag never reaches argv');
    assert.equal(cell.args.some((arg) => arg.includes(fixtureCredential)), false, 'argv must never carry the secret');
    assert.equal(cell.command.includes(fixtureCredential), false, 'the recorded command must stay redacted');
    assert.equal(env[CREDENTIAL_ENV], fixtureCredential, 'the child inherits the secret through the environment');
  }
  const written = ['manifest.json', 'summary.json'].map((name) => readFileSync(join(outDir, name), 'utf8'));
  const logs = readdirSync(join(outDir, 'logs')).map((name) => readFileSync(join(outDir, 'logs', name), 'utf8'));
  for (const text of [...written, ...logs]) {
    assert.equal(text.includes(fixtureCredential), false, 'no record may persist the secret');
    assert.equal(text.includes('--auth-' + CREDENTIAL_FIELD), false, 'no log records a credential flag');
  }
  assert.equal(readJSON(join(outDir, 'manifest.json')).auth[CREDENTIAL_FIELD], 'env:' + CREDENTIAL_ENV);
});

test('the default executor hands the secret to the child through the environment, never argv', async (t) => {
  const dir = temp(t, 'executor');
  const probe = join(dir, 'probe.mjs');
  const report = join(dir, 'report.json');
  writeFileSync(probe, [
    "import { writeFileSync } from 'node:fs';",
    'const secret = process.env.' + CREDENTIAL_ENV + ' ?? null;',
    'writeFileSync(process.argv[2], JSON.stringify({ argv: process.argv.slice(3), secret }));',
    '',
  ].join('\n'));
  const logPath = join(dir, 'cell.log');
  const outcome = await defaultExecuteCell({
    cell: { args: [probe, report, '--arm', 'B'], logPath, command: 'node probe.mjs --arm B' },
    env: { ...process.env, [CREDENTIAL_ENV]: fixtureCredential },
  });
  assert.equal(outcome.exitCode, 0);
  assert.deepEqual(readJSON(report).argv, ['--arm', 'B'], 'the spawned argv stays credential-free');
  assert.equal(readJSON(report).secret, fixtureCredential, 'the child really receives the secret through env');
  assert.equal(readFileSync(logPath, 'utf8').includes(fixtureCredential), false, 'the captured log never sees the secret');
});

test('the loader CLI reads the credential from the environment and still accepts the explicit flag', async (t) => {
  const dir = temp(t, 'loader-cli');
  const logins = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += String(chunk); });
    request.on('end', () => {
      if (request.method === 'POST' && request.url === '/api/v1/auth/login') {
        logins.push(JSON.parse(body));
        response.writeHead(200, { 'content-type': 'application/json', 'set-cookie': ['ocf_session=fixture; Path=/; HttpOnly'] });
        response.end(JSON.stringify({ csrfToken: 'fixture-csrf' }));
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ items: [], page: 1, pageSize: 20, total: 0 }));
    });
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  t.after(() => server.close());
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  // The stub server lives in this process, so the loader must run asynchronously: a blocking spawn would
  // deadlock the event loop that has to answer its login request.
  const invoke = (name, env, extraArgs = []) => new Promise((resolveInvoke) => {
    execFile(process.execPath, [
      loaderScript, 'runtime', '--arm', 'B', '--base-url', baseUrl, '--mode', 'open-loop', '--rates', '5',
      '--duration-sec', '0.2', '--workload', 'smoke', '--auth-email', 'runtime-1@example.test',
      '--out', join(dir, name + '.json'), '--json', ...extraArgs,
    ], { cwd: repo, encoding: 'utf8', env: { ...process.env, [CREDENTIAL_ENV]: '', ...env } },
    (error, stdout, stderr) => resolveInvoke({ status: error === null ? 0 : error.code, stdout, stderr }));
  });

  const fromEnv = await invoke('env', { [CREDENTIAL_ENV]: fixtureCredential });
  assert.equal(fromEnv.status, 0, fromEnv.stderr);
  assert.equal(logins.at(-1)[CREDENTIAL_FIELD], fixtureCredential, 'the environment value authenticates the load');
  assert.equal(readJSON(join(dir, 'env.json')).authenticated, true);

  const fromFlag = await invoke('flag', { [CREDENTIAL_ENV]: 'stale-env-value' }, ['--auth-' + CREDENTIAL_FIELD, 'explicit-flag-value']);
  assert.equal(fromFlag.status, 0, fromFlag.stderr);
  assert.equal(logins.at(-1)[CREDENTIAL_FIELD], 'explicit-flag-value', 'the original CLI flag still wins');

  const missing = await invoke('missing', {});
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, new RegExp('--auth-email requires --auth-' + CREDENTIAL_FIELD + ' or ' + CREDENTIAL_ENV));
});

test('a real run without the environment secret is a usage error instead of a silent 401', async (t) => {
  const outDir = temp(t, 'no-credential');
  await assert.rejects(() => run(outDir, { env: {}, ...smallMatrix }), /real campaign runs need OCF_RUNTIME_AUTH_PASSWORD/);
  // Validation happens before the output dir is claimed, so a correctable usage error writes nothing and
  // the same --out can be retried instead of being blocked by a stale claim.
  assert.deepEqual(readdirSync(outDir), []);
  assert.equal(existsSync(join(outDir, 'receipts')), false);
  const retried = await run(outDir, { executeCell: fakeLoader().executeCell, ...smallMatrix });
  assert.equal(retried.summary.counts.passed, 15);
});

test('dry run writes the manifest and summary but executes no load and claims no formality', async (t) => {
  const outDir = temp(t, 'dry');
  const loader = fakeLoader();
  const { manifest, summary, exitCode } = await run(outDir, { dryRun: true, executeCell: loader.executeCell, ...smallMatrix });
  assert.equal(exitCode, EXIT.ok);
  assert.equal(loader.calls.length, 0);
  assert.equal(summary.counts.cells, 15);
  assert.equal(summary.counts.executed, 0);
  assert.equal(summary.counts.notRun, 15);
  assert.equal(summary.formal, false);
  assert.equal(summary.label, 'dry-run');
  assert.ok(summary.formalBlockers.some((blocker) => blocker.includes('dry run')));
  assert.equal(manifest.matrix.plannedCells, 15);
  assert.equal(manifest.protocol.conformant, true);
  assert.deepEqual(readJSON(join(outDir, 'manifest.json')), manifest);
  assert.deepEqual(readJSON(join(outDir, 'summary.json')), summary);
  assert.deepEqual(readdirSync(join(outDir, 'receipts')), []);
  assert.equal(manifest.cells[0].command.includes('scripts/bench.mjs runtime'), true);
});

test('a real campaign executes every cell in order and only becomes formal with independent qualification', async (t) => {
  const outDir = temp(t, 'formal');
  writeQualification(join(outDir, 'qualifications'), 'B');
  const loader = fakeLoader();
  const { summary, exitCode } = await run(outDir, { executeCell: loader.executeCell, ...smallMatrix });
  assert.equal(exitCode, EXIT.ok);
  assert.equal(loader.calls.length, 15);
  assert.deepEqual(loader.calls, summary.results.map(({ cellId }) => cellId));
  assert.equal(summary.counts.passed, 15);
  assert.equal(summary.counts.failed, 0);
  assert.equal(summary.counts.receiptsSaved, 15);
  assert.equal(summary.qualifications.B.ok, true);
  assert.equal(summary.qualifications.B.independent, false);
  assert.equal(summary.formal, false, 'a passing local public qualification must never be labelled formal');
  assert.equal(summary.label, 'not-formal');
  assert.ok(summary.formalBlockers.some((blocker) => blocker.includes('arm B has no trustworthy independent acceptance')));
  assert.equal(summary.formalBlockers.some((blocker) => blocker.includes('cells failed')), false);
  assert.equal(summary.results[0].observed.requests, 100);
  assert.equal(readJSON(join(outDir, summary.results[0].receiptPath)).kind, 'runtime-load-receipt');
  assert.equal(existsSync(join(outDir, 'logs', summary.results[0].cellId + '.log')), true);
});

test('a campaign without independent qualification is labelled not formal and names the blocker', async (t) => {
  const outDir = temp(t, 'unqualified');
  const loader = fakeLoader();
  const { summary, exitCode } = await run(outDir, { executeCell: loader.executeCell, ...smallMatrix });
  assert.equal(exitCode, EXIT.ok);
  assert.equal(summary.counts.passed, 15);
  assert.equal(summary.formal, false);
  assert.equal(summary.label, 'not-formal');
  assert.equal(summary.qualifications.B.ok, false);
  assert.ok(summary.formalBlockers.some((blocker) => blocker.includes('arm B lacks a passing independent qualification receipt')));
  assert.ok(summary.formalBlockers.some((blocker) => blocker.includes('node scripts/bench.mjs qualify --arm B')));
});

test('failed and missing cells are recorded with reasons and never retried or dropped', async (t) => {
  const outDir = temp(t, 'failure');
  writeQualification(join(outDir, 'qualifications'), 'B');
  const cells = buildMatrix({ runtime: plan.runtime, seed: plan.randomizationSeed, arms: ['B'], workloads: ['seeded-read'] }).cells;
  const failCell = cells[0].cellId;
  const omitCell = cells[1].cellId;
  const { summary, exitCode } = await run(outDir, {
    executeCell: fakeLoader({ fail: new Set([failCell]), omit: new Set([omitCell]) }).executeCell,
    ...smallMatrix,
  });
  assert.equal(exitCode, EXIT.gate);
  assert.equal(summary.counts.cells, 15);
  assert.equal(summary.counts.failed, 2);
  assert.equal(summary.counts.passed, 13);
  assert.equal(summary.formal, false);
  assert.deepEqual(summary.failures.map(({ cellId }) => cellId).sort(), [failCell, omitCell].sort());
  const guardrailFailure = summary.failures.find(({ cellId }) => cellId === failCell);
  assert.equal(guardrailFailure.status, 'fail');
  assert.equal(guardrailFailure.receiptSaved, true);
  assert.equal(guardrailFailure.failure.receiptStatus, 'fail');
  assert.equal(guardrailFailure.failure.failingGuardrails[0].id, 'maxHTTPErrorRatePct');
  const missing = summary.failures.find(({ cellId }) => cellId === omitCell);
  assert.equal(missing.receiptSaved, false);
  assert.equal(missing.failure.reason, 'loader wrote no receipt');
  assert.equal(missing.failure.stderrTail, 'loader crashed');
  assert.ok(summary.formalBlockers.some((blocker) => blocker.includes('2 of 15 cells failed')));
});

test('qualification receipts must pass, match the arm and report zero failures', (t) => {
  const dir = temp(t, 'qualification');
  writeQualification(dir, 'B');
  assert.equal(loadQualifications(dir, ['B']).B.ok, true);
  writeQualification(dir, 'E', { status: 'fail', failed: 2 });
  const qualifications = loadQualifications(dir, PRIMARY_ARMS);
  assert.equal(qualifications.E.ok, false);
  assert.equal(qualifications.E.status, 'fail');
  assert.match(qualifications.E.reason, /qualification status fail/);
  const empty = loadQualifications(join(dir, 'absent'), ['B']);
  assert.deepEqual(empty.B, {
    path: null, found: false, ok: false, status: null, passed: null, failed: null,
    independent: false, reason: 'no qualification-receipt for this arm',
    independenceReason: 'qualification did not pass, so no acceptance can be claimed',
  });
  assert.equal(qualifications.B.independent, false);
  assert.match(qualifications.B.independenceReason, /local public qualification/);
});

test('a shortened protocol can never be labelled formal even when every cell passes', async (t) => {
  const outDir = temp(t, 'short');
  writeQualification(join(outDir, 'qualifications'), 'B');
  const loader = fakeLoader();
  const { summary } = await run(outDir, {
    executeCell: loader.executeCell, ...smallMatrix,
    overrides: { warmupSec: 1, sampleSec: 1, cooldownSec: 0, repeats: 1 },
  });
  assert.equal(summary.protocol.conformant, false);
  assert.equal(summary.counts.cells, 3, 'the matrix follows the effective repeats override');
  assert.equal(loader.calls.length, 3);
  assert.equal(summary.counts.passed, 3);
  assert.equal(summary.formal, false);
  assert.ok(summary.formalBlockers.some((blocker) => blocker.includes('protocol shortened')));
});

test('CLI refuses a real campaign without arm URLs and its dry run never touches the loader', async (t) => {
  const outDir = temp(t, 'cli');
  const refused = await main(['run', '--out', outDir], { env: {} });
  assert.equal(refused.exitCode, EXIT.usage);
  assert.match(refused.output, /missing --base-url-B, --base-url-E/);
  const planOnly = await main(['plan', '--json', '--out', join(outDir, 'plan')], { env: {} });
  assert.equal(planOnly.exitCode, EXIT.ok);
  const parsed = JSON.parse(planOnly.output);
  assert.equal(parsed.summary.counts.cells, 60);
  assert.equal(parsed.summary.formal, false);
  assert.equal(parsed.manifest.protocol.conformant, true);
  const help = await main(['bogus'], { env: {} });
  assert.equal(help.exitCode, EXIT.usage);
  const usage = await main(['run', '--dry-run', '--warmup-sec=-1'], { env: {} });
  assert.equal(usage.exitCode, EXIT.usage);
  assert.match(usage.output, /--warmup-sec must be a non-negative number/);
});

test('the CLI plans all 60 full-duration cells deterministically from the repository root', (t) => {
  const root = temp(t, 'cli-plan');
  // Two independent fresh --out dirs: one output dir never holds two campaigns.
  const args = (dir) => [script, 'plan', '--json', '--out', dir];
  const first = JSON.parse(execFileSync(process.execPath, args(join(root, 'first')), { cwd: repo, encoding: 'utf8' }));
  const second = JSON.parse(execFileSync(process.execPath, args(join(root, 'second')), { cwd: repo, encoding: 'utf8' }));
  assert.equal(first.summary.campaignId, second.summary.campaignId);
  assert.deepEqual(first.manifest.matrix.executedOrder, second.manifest.matrix.executedOrder);
  assert.equal(first.summary.counts.cells, 60);
  assert.equal(first.manifest.cells.length, 60);
  assert.ok(first.manifest.cells.every(({ ratePerSecond }) => plan.runtime.ratesPerSecond.includes(ratePerSecond)));
  assert.equal(first.summary.label, 'dry-run');
  // The loader must be invoked with one repeat per cell, so the real command total stays 60 rounds, not 300.
  const repeatsOf = (command) => Number(/--repeats (\d+)/.exec(command)[1]);
  assert.ok(first.manifest.cells.every(({ command }) => repeatsOf(command) === 1));
  assert.equal(first.manifest.cells.reduce((total, { command }) => total + repeatsOf(command), 0), 60);
  assert.equal(first.manifest.protocol.repeats, plan.runtime.repetitions, 'repeats live in the matrix, not in the loader');
  assert.ok(first.manifest.cells.every(({ cellId, command, ratePerSecond, workload }) =>
    command.includes('--rates ' + ratePerSecond + ' ') && command.includes('--workload ' + workload + ' ')));
});

test('only an external full-coverage acceptance record collected outside the campaign can yield formal', async (t) => {
  const outDir = temp(t, 'accepted');
  const acceptanceDir = temp(t, 'acceptance');
  writeQualification(acceptanceDir, 'B', { acceptance: { kind: 'independent-qualification-acceptance', verifier: 'external-evaluator@example.test', full: true, notRun: [] } });
  const loader = fakeLoader();
  const { summary, exitCode } = await run(outDir, {
    executeCell: loader.executeCell, qualificationDir: acceptanceDir, ...smallMatrix,
  });
  assert.equal(exitCode, EXIT.ok);
  assert.equal(loader.calls.length, 15);
  assert.equal(summary.qualifications.B.ok, true);
  assert.equal(summary.qualifications.B.independent, true);
  assert.equal(summary.qualifications.B.independenceReason, null);
  assert.equal(summary.formal, true);
  assert.equal(summary.label, 'formal');
  assert.deepEqual(summary.formalBlockers, []);
  assert.equal(summary.protocol.plannedCells, 15);
  assert.equal(summary.protocol.plannedSeconds, 15 * 270);
});

test('self-produced, partial or non-full acceptance records can never unlock formal', async (t) => {
  const selfDir = temp(t, 'self-accepted');
  writeQualification(join(selfDir, 'qualifications'), 'B', { acceptance: { kind: 'independent-qualification-acceptance', verifier: 'external-evaluator@example.test', full: true, notRun: [] } });
  const selfProduced = await run(selfDir, { executeCell: fakeLoader().executeCell, ...smallMatrix });
  assert.equal(selfProduced.summary.counts.passed, 15);
  assert.equal(selfProduced.summary.formal, false);
  assert.equal(selfProduced.summary.label, 'not-formal');
  assert.ok(selfProduced.summary.formalBlockers.some((blocker) => blocker.includes('self-produced evidence')));

  const partialOut = temp(t, 'partial-accepted');
  const partialDir = temp(t, 'partial-acceptance');
  writeQualification(partialDir, 'B', { acceptance: { ...{ kind: 'independent-qualification-acceptance', verifier: 'external-evaluator@example.test', full: true, notRun: [] }, notRun: ['CMS-10', 'CMS-13'] } });
  const partial = await run(partialOut, {
    executeCell: fakeLoader().executeCell, qualificationDir: partialDir, ...smallMatrix,
  });
  assert.equal(partial.summary.formal, false);
  assert.ok(partial.summary.formalBlockers.some((blocker) => blocker.includes('NOT_RUN checks: CMS-10, CMS-13')));

  const narrowOut = temp(t, 'not-full');
  const narrowDir = temp(t, 'not-full-acceptance');
  writeQualification(narrowDir, 'B', { acceptance: { ...{ kind: 'independent-qualification-acceptance', verifier: 'external-evaluator@example.test', full: true, notRun: [] }, full: false } });
  const narrow = await run(narrowOut, {
    executeCell: fakeLoader().executeCell, qualificationDir: narrowDir, ...smallMatrix,
  });
  assert.equal(narrow.summary.formal, false);
  assert.ok(narrow.summary.formalBlockers.some((blocker) => blocker.includes('does not declare full coverage')));

  const anonymousOut = temp(t, 'anonymous');
  const anonymousDir = temp(t, 'anonymous-acceptance');
  writeQualification(anonymousDir, 'B', { acceptance: { ...{ kind: 'independent-qualification-acceptance', verifier: 'external-evaluator@example.test', full: true, notRun: [] }, verifier: '' } });
  const anonymous = await run(anonymousOut, {
    executeCell: fakeLoader().executeCell, qualificationDir: anonymousDir, ...smallMatrix,
  });
  assert.equal(anonymous.summary.formal, false);
  assert.ok(anonymous.summary.formalBlockers.some((blocker) => blocker.includes('acceptance names no verifier')));
});

test('receipts that do not match their cell always fail, stay saved and never count as evidence', async (t) => {
  const outDir = temp(t, 'mismatch');
  const acceptanceDir = temp(t, 'mismatch-acceptance');
  writeQualification(acceptanceDir, 'B', { acceptance: { kind: 'independent-qualification-acceptance', verifier: 'external-evaluator@example.test', full: true, notRun: [] } });
  const cells = buildMatrix({ runtime: plan.runtime, seed: plan.randomizationSeed, arms: ['B'], workloads: ['seeded-read'] }).cells;
  const wrongArm = cells[0].cellId;
  const wrongWorkload = cells[1].cellId;
  const noRequests = cells[2].cellId;
  const wrongKind = cells[3].cellId;
  const patch = new Map([
    [wrongArm, { arm: 'E' }],
    [wrongWorkload, { workloadMode: 'seeded-mixed' }],
    [noRequests, { totals: { requests: 0 } }],
    [wrongKind, { kind: 'runtime-probe' }],
  ]);
  const { summary, exitCode } = await run(outDir, {
    executeCell: fakeLoader({ patch }).executeCell, qualificationDir: acceptanceDir, ...smallMatrix,
  });
  assert.equal(exitCode, EXIT.gate);
  assert.equal(summary.counts.cells, 15);
  assert.equal(summary.counts.failed, 4);
  assert.equal(summary.counts.passed, 11);
  assert.equal(summary.formal, false);
  assert.ok(summary.failures.every((failure) => failure.receiptSaved === true));
  const reasonFor = (cellId) => summary.failures.find((failure) => failure.cellId === cellId)?.failure.reason;
  assert.equal(reasonFor(wrongArm), 'receipt does not match this cell: receipt arm E does not match cell arm B');
  assert.equal(reasonFor(wrongWorkload), 'receipt does not match this cell: receipt workload seeded-mixed does not match cell workload seeded-read');
  assert.equal(reasonFor(noRequests), 'receipt does not match this cell: receipt recorded no requests');
  assert.equal(reasonFor(wrongKind), 'receipt does not match this cell: receipt kind runtime-probe is not runtime-load-receipt');
});

test('a second run into one --out is refused and leaves the earlier evidence byte-identical', async (t) => {
  const outDir = temp(t, 'no-overwrite');
  const firstLoader = fakeLoader();
  await run(outDir, { executeCell: firstLoader.executeCell, ...smallMatrix });
  assert.equal(firstLoader.calls.length, 15);
  const before = snapshotTree(outDir);
  assert.equal(before.has('manifest.json'), true);
  assert.equal(before.has('summary.json'), true);
  assert.ok([...before.keys()].some((name) => name.startsWith('logs' + sep)), 'logs are part of the evidence');
  assert.equal([...before.keys()].filter((name) => name.startsWith('receipts' + sep)).length, 15);

  const rerunLoader = fakeLoader();
  await assert.rejects(() => run(outDir, { executeCell: rerunLoader.executeCell, ...smallMatrix }),
    /never overwrites existing evidence/);
  assert.equal(rerunLoader.calls.length, 0, 'a refused run must not execute a single cell');
  await assert.rejects(() => run(outDir, { dryRun: true, ...smallMatrix }), /never overwrites existing evidence/);
  assert.deepEqual(snapshotTree(outDir), before, 'not one byte of the earlier evidence changed');
});

test('any pre-existing evidence path is refused before a byte is written', async (t) => {
  const cases = [
    ['manifest', (dir) => writeFileSync(join(dir, 'manifest.json'), '{"prior":true}\n')],
    ['summary', (dir) => writeFileSync(join(dir, 'summary.json'), '{"prior":true}\n')],
    ['receipts', (dir) => mkdirSync(join(dir, 'receipts'))],
    ['logs', (dir) => mkdirSync(join(dir, 'logs'))],
  ];
  for (const [label, seed] of cases) {
    const outDir = temp(t, 'blocked-' + label);
    seed(outDir);
    const before = snapshotTree(outDir);
    const loader = fakeLoader();
    await assert.rejects(() => run(outDir, { executeCell: loader.executeCell, ...smallMatrix }),
      /never overwrites existing evidence/);
    assert.equal(loader.calls.length, 0, label + ': no cell runs');
    assert.deepEqual(snapshotTree(outDir), before, label + ': the refused run changed nothing');
  }
});

test('a fresh empty or not-yet-existing --out is still a valid new campaign', async (t) => {
  const emptyDir = temp(t, 'fresh-empty');
  assert.deepEqual(readdirSync(emptyDir), []);
  const nested = join(temp(t, 'fresh-nested'), 'a', 'b', 'campaign');
  for (const outDir of [emptyDir, nested]) {
    const loader = fakeLoader();
    const { summary } = await run(outDir, { executeCell: loader.executeCell, ...smallMatrix });
    assert.equal(loader.calls.length, 15);
    assert.equal(summary.counts.passed, 15);
    assert.equal(existsSync(join(outDir, 'manifest.json')), true);
    assert.equal(existsSync(join(outDir, 'receipts')), true);
  }
});

test('a symlinked --out or symlinked evidence path is refused and never written through', async (t) => {
  const target = temp(t, 'symlink-target');
  writeFileSync(join(target, 'manifest.json'), '{"prior":true}\n');
  mkdirSync(join(target, 'receipts'));
  const symlinkOut = join(temp(t, 'symlink-out'), 'campaign');
  symlinkSync(target, symlinkOut, 'dir');
  const beforeTarget = snapshotTree(target);
  await assert.rejects(() => run(symlinkOut, { executeCell: fakeLoader().executeCell, ...smallMatrix }),
    /output dir .* is a symlink/);
  assert.deepEqual(snapshotTree(target), beforeTarget, 'the symlink target keeps its evidence');

  const host = temp(t, 'symlink-evidence');
  const elsewhere = temp(t, 'symlink-elsewhere');
  symlinkSync(elsewhere, join(host, 'receipts'), 'dir');
  await assert.rejects(() => run(host, { executeCell: fakeLoader().executeCell, ...smallMatrix }),
    /already exists as a symlink/);
  assert.deepEqual(readdirSync(elsewhere), [], 'a symlinked receipts dir receives no receipt');
  assert.equal(existsSync(join(host, 'manifest.json')), false);
});

test('concurrent runs cannot both own one --out: the loser writes nothing', async (t) => {
  const outDir = temp(t, 'concurrent');
  const first = fakeLoader();
  const second = fakeLoader();
  const settled = await Promise.allSettled([
    run(outDir, { executeCell: first.executeCell, ...smallMatrix }),
    run(outDir, { executeCell: second.executeCell, ...smallMatrix }),
  ]);
  assert.equal(settled.filter(({ status }) => status === 'fulfilled').length, 1);
  const [rejected] = settled.filter(({ status }) => status === 'rejected');
  assert.match(String(rejected.reason?.message),
    /never overwrites existing evidence|already claimed by another campaign run/);
  assert.equal(first.calls.length + second.calls.length, 15, 'exactly one campaign executed the cells');
  assert.equal(readdirSync(join(outDir, 'receipts')).length, 15);
  assert.equal(readJSON(join(outDir, 'summary.json')).counts.cells, 15);

  // The atomic half of the guard: the second claim on one dir loses even when no evidence exists yet,
  // so two runs can never interleave receipt and summary writes.
  const claimDir = temp(t, 'claim-once');
  const claimPath = claimOutputDir(claimDir, { mode: 'execute', planSha256: 'fixture' });
  assert.equal(existsSync(claimPath), true);
  assert.throws(() => claimOutputDir(claimDir, { mode: 'execute', planSha256: 'fixture' }),
    /already claimed by another campaign run/);
  assert.deepEqual(readdirSync(claimDir), ['.runtime-campaign-claim'], 'a losing claim writes no evidence');
});

test('the CLI refuses a second plan into an --out that already holds evidence', (t) => {
  const outDir = join(temp(t, 'cli-refuse'), 'campaign');
  const args = [script, 'plan', '--json', '--out', outDir];
  const first = JSON.parse(execFileSync(process.execPath, args, { cwd: repo, encoding: 'utf8' }));
  assert.equal(first.summary.counts.cells, 60);
  const before = snapshotTree(outDir);
  let failure = null;
  try {
    execFileSync(process.execPath, args, { cwd: repo, encoding: 'utf8' });
  } catch (error) {
    failure = error;
  }
  assert.notEqual(failure, null, 'the second plan must fail instead of overwriting the first');
  assert.equal(failure.status, EXIT.usage);
  assert.match(String(failure.stdout) + String(failure.stderr), /never overwrites existing evidence/);
  assert.deepEqual(snapshotTree(outDir), before, 'the first plan evidence is byte-identical');
});
