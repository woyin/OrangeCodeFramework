import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  contentDigest,
  createManifest,
  createTar,
  manifestDigest,
  serializeManifest,
  sha256,
} from '../../benchmarks/evaluator/freeze.mjs';
import { planStage2 } from '../../benchmarks/analysis/stage2-plan.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const script = join(repo, 'benchmarks/analysis/stage2-run.mjs');
const json = (value) => JSON.stringify(value, null, 2) + '\n';
const rel = (path) => relative(repo, path).split(sep).join('/');

function scratch(t) {
  const root = join(repo, '.ocf');
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'stage2-run-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** One package exactly as benchmarks/evaluator/freeze.mjs builds it. */
function sealedPackage({ kind, label, module, root, archiveName, files }) {
  const entries = files.map((file) => ({ path: file.path, mode: 0o644, data: file.data }));
  const archiveBuffer = createTar(entries);
  const records = files.map((file) => ({
    path: file.path,
    bytes: Buffer.byteLength(file.data),
    mode: '100644',
    sha256: sha256(file.data),
  }));
  return {
    kind,
    label,
    module,
    root,
    archiveName,
    files: records,
    excluded: [],
    totalBytes: records.reduce((sum, file) => sum + file.bytes, 0),
    archiveBuffer,
    archiveSha256: sha256(archiveBuffer),
    archiveBytes: archiveBuffer.length,
    contentSha256: contentDigest(records),
  };
}

function armPackage(arm) {
  const root = 'benchmarks/apps/arm-' + arm.toLowerCase();
  return sealedPackage({
    kind: 'arm',
    label: arm,
    root,
    archiveName: 'arm-' + arm.toLowerCase() + '.tar',
    files: [{ path: root + '/main.go', data: 'package main // sealed arm ' + arm + '\n' }],
  });
}

/** A sealed D2 arm-snapshot package written the way freeze.mjs writes it. */
function freeze(t, { arms = ['B', 'E'], mutate } = {}) {
  const dir = scratch(t);
  const packageDir = join(dir, 'snapshots', 'cms-test');
  mkdirSync(packageDir, { recursive: true });
  const packages = arms.map(armPackage);
  for (const pkg of packages) writeFileSync(join(packageDir, pkg.archiveName), pkg.archiveBuffer);
  const manifest = createManifest({ sourceCommit: 'a'.repeat(40), sourceRef: 'HEAD', packages });
  if (mutate !== undefined) mutate(manifest, { packageDir, packages });
  const manifestPath = join(packageDir, 'manifest.json');
  writeFileSync(manifestPath, serializeManifest(manifest));
  return { dir, packageDir, manifestPath, manifest, packages };
}

/** Re-seal a manifest after editing it, so a tampered claim still carries a valid self hash. */
function reseal(fixture, mutate) {
  mutate(fixture.manifest);
  fixture.manifest.manifestSha256 = manifestDigest(fixture.manifest);
  writeFileSync(fixture.manifestPath, serializeManifest(fixture.manifest));
}

/** The model and prices Stage-2 is allowed to spend on; the D2 arm package pins none of them. */
function providerFreeze(fixture, mutate = () => {}, name = 'provider-freeze.json') {
  const record = {
    schemaVersion: '1.0',
    kind: 'stage2-provider-freeze',
    frozen: true,
    provider: {
      id: 'test-provider',
      model: 'fake/model-1',
      // Prices low enough that the plan worst case stays inside the frozen $100 approval envelope:
      // 12.6M ceiling tokens at the higher rate is 63 USD.
      pricing: { inputPerMillionTokensUsd: 1, outputPerMillionTokensUsd: 5 },
    },
    notes: 'stage2 run test fixture',
  };
  mutate(record);
  const path = join(fixture.dir, name);
  writeFileSync(path, json(record));
  return path;
}

function plan(fixture, providerFreezePath) {
  return planStage2({ root: repo, manifestPath: fixture.manifestPath, providerFreezePath }).plan;
}

/** One per-arm acceptance record, cited by its own digest so the citation covers real bytes. */
function acceptanceCitation(fixture, arm) {
  const path = join(fixture.dir, 'acceptance-' + arm + '.json');
  writeFileSync(path, json({
    schemaVersion: '1.0',
    kind: 'independent-qualification-acceptance',
    arm,
    verifier: 'external-evaluator@example.test',
    full: true,
    notRun: [],
  }));
  return { arm, path: rel(path), sha256: sha256(readFileSync(path)) };
}

function qualificationRecord(fixture, mutate = () => {}) {
  const record = {
    schemaVersion: '1.0',
    kind: 'stage2-qualification',
    formal: true,
    independentReview: {
      signed: true,
      signedBy: 'external-reviewer-1',
      role: 'independent',
      signedAt: '2026-12-13T00:00:00.000Z',
    },
    arms: ['B', 'E', 'E-no-context'],
    citations: {
      d2Manifest: {
        path: rel(fixture.manifestPath),
        sha256: sha256(readFileSync(fixture.manifestPath, 'utf8')),
      },
      acceptance: ['B', 'E'].map((arm) => acceptanceCitation(fixture, arm)),
    },
    notes: 'independent review of every arm in the Stage-2 protocol',
  };
  mutate(record);
  const path = join(fixture.dir, 'qualification.json');
  writeFileSync(path, json(record));
  return path;
}

// A frozen plan may be pinned before a snapshot is tampered with, so a refusal case still carries a
// genuinely signed approval for the plan that verified at signing time.
function approvalRecord(fixture, mutate = () => {}, frozenPlan = plan(fixture)) {
  const limits = {
    tokenCeilingTotal: frozenPlan.budget.tokenCeilingTotal,
    toolCallCeilingTotal: frozenPlan.budget.toolCallCeilingTotal,
    wallSecondsTotal: frozenPlan.budget.wallSecondsTotal,
  };
  if (frozenPlan.budget.worstCaseUsd !== null) limits.usdCeiling = frozenPlan.budget.worstCaseUsd;
  const record = {
    schemaVersion: '1.0',
    kind: 'stage2-budget-approval',
    approved: true,
    approvedBy: 'experiment-owner',
    approvedAt: '2026-12-13T00:00:00.000Z',
    planId: frozenPlan.planId,
    limits,
  };
  mutate(record, frozenPlan);
  const path = join(fixture.dir, 'approval.json');
  writeFileSync(path, json(record));
  return path;
}

/**
 * Host-injected provider module.
 *
 * It appends one line per import and one per executed cell, which is the objective proof that a dry
 * run neither imports nor calls it.
 */
function providerModule(fixture, { model = 'fake/model-1' } = {}) {
  const path = join(fixture.dir, 'provider.mjs');
  const logPath = join(fixture.dir, 'provider-calls.log');
  writeFileSync(path, [
    "import { appendFileSync } from 'node:fs';",
    'const log = ' + JSON.stringify(logPath) + ';',
    'const record = (line) => appendFileSync(log, line + String.fromCharCode(10));',
    'export const provider = {',
    "  providerId: 'test',",
    "  provider: 'test-host',",
    '  model: ' + JSON.stringify(model) + ',',
    '  maxInputTokens: 1000,',
    '  maxOutputTokens: 100,',
    '  promptOverheadTokens: 10,',
    '  async run(session, request) {',
    '    record("run " + request.cell.cellId);',
    "    return { text: 'stub' };",
    '  },',
    '};',
    'record("import");',
  ].join('\n') + '\n');
  return { path, logPath };
}

/** Host-injected provider for execute tests: it records import and run side effects only. */
function executeProviderModule(fixture, { model = 'fake/model-1', fail = false } = {}) {
  const path = join(fixture.dir, 'execute-provider.mjs');
  const logPath = join(fixture.dir, 'execute-provider.log');
  writeFileSync(path, [
    "import { appendFileSync } from 'node:fs';",
    'const log = ' + JSON.stringify(logPath) + ';',
    'const record = (line) => appendFileSync(log, line + String.fromCharCode(10));',
    'export const provider = {',
    "  providerId: 'test',",
    "  provider: 'test-host',",
    '  model: ' + JSON.stringify(model) + ',',
    '  maxInputTokens: 1000,',
    '  maxOutputTokens: 100,',
    '  promptOverheadTokens: 10,',
    '  async run() {',
    '    record("run");',
    ...(fail ? ["    throw new Error('provider exploded');"] : ["    return { text: 'matched' };"]),
    '  },',
    '};',
    'record("import");',
  ].join('\n') + '\n');
  return { path, logPath };
}

function writePlan(fixture, frozenPlan, name = 'plan.json', mutate) {
  const value = JSON.parse(JSON.stringify(frozenPlan));
  if (mutate !== undefined) mutate(value);
  const path = join(fixture.dir, name);
  writeFileSync(path, json(value));
  return path;
}

function executeArgs(fixture, {
  planPath, cellId, qualification, approval, provider, providerFreezePath, out, dryRun = false,
}) {
  return [
    'execute',
    ...(planPath === undefined ? [] : ['--plan', planPath]),
    ...(cellId === undefined ? [] : ['--cell', cellId]),
    '--manifest', fixture.manifestPath,
    ...(qualification === undefined ? [] : ['--qualification', qualification]),
    ...(approval === undefined ? [] : ['--budget-approval', approval]),
    ...(providerFreezePath === undefined ? [] : ['--provider-freeze', providerFreezePath]),
    ...(provider === undefined ? [] : ['--provider-module', provider]),
    '--out', out,
    ...(dryRun ? ['--dry-run'] : []),
  ];
}

/** A cell whose arm/task/repetition happens to resemble a frozen pilot run. */
function pilotMappedCell(frozenPlan) {
  const cell = frozenPlan.cells.find((candidate) => candidate.arm === 'B'
    && candidate.taskId === 'T06' && candidate.repetition === 1);
  assert.ok(cell, 'fixture plan must contain the B/T06/1 cell');
  return cell;
}

/** A Stage-2 cell outside the pilot matrix, identified by its plan experiment and combination. */
function nonPilotCell(frozenPlan, experiment, arm, taskId) {
  const cell = frozenPlan.cells.find((candidate) => candidate.experiment === experiment
    && candidate.arm === arm && candidate.taskId === taskId && candidate.repetition === 1);
  assert.ok(cell, `fixture plan must contain the ${experiment}/${arm}/${taskId}/1 cell`);
  return cell;
}

function cli(args) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd: repo, encoding: 'utf8', timeout: 120000 });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

function runArgs(fixture, {
  qualification, approval, provider, providerFreezePath, out, dryRun = false,
}) {
  return [
    '--manifest', fixture.manifestPath,
    ...(qualification === undefined ? [] : ['--qualification', qualification]),
    ...(approval === undefined ? [] : ['--budget-approval', approval]),
    ...(provider === undefined ? [] : ['--provider-module', provider]),
    ...(providerFreezePath === undefined ? [] : ['--provider-freeze', providerFreezePath]),
    '--out', out,
    ...(dryRun ? ['--dry-run'] : []),
  ];
}

const gateLines = (stdout) => stdout.split('\n').filter((line) => line.startsWith('refused '));

test('each of the four missing prerequisites is refused with exit 3 and a reproduce command', (t) => {
  const cases = [];

  const tampered = freeze(t);
  const approvedBeforeTampering = plan(tampered);
  writeFileSync(join(tampered.packageDir, 'arm-b.tar'), 'rewritten after freezing\n');
  cases.push({
    name: 'd2-manifest',
    fixture: tampered,
    records: (fixture) => ({
      qualification: qualificationRecord(fixture),
      approval: approvalRecord(fixture, () => {}, approvedBeforeTampering),
      provider: providerModule(fixture).path,
    }),
    diagnostic: /refused d2-manifest: D2 arm snapshot manifest .*arm-b\.tar hashes to/,
    blocked: /not evaluated: the D2 freeze manifest did not verify/,
  });

  const unsigned = freeze(t);
  cases.push({
    name: 'independent-qualification',
    fixture: unsigned,
    records: (fixture) => ({
      qualification: qualificationRecord(fixture, (record) => {
        record.independentReview.signed = false;
      }),
      approval: approvalRecord(fixture),
      provider: providerModule(fixture).path,
    }),
    diagnostic: /refused independent-qualification: independentReview\.signed is false/,
  });

  const unfunded = freeze(t);
  cases.push({
    name: 'budget-approval',
    fixture: unfunded,
    records: (fixture) => ({
      qualification: qualificationRecord(fixture),
      approval: approvalRecord(fixture, (record) => {
        record.limits.tokenCeilingTotal = 1;
      }),
      provider: providerModule(fixture).path,
    }),
    diagnostic: /refused budget-approval: budget approval token ceiling 1 is below the plan ceiling/,
  });

  const noProvider = freeze(t);
  cases.push({
    name: 'trusted-provider',
    fixture: noProvider,
    records: (fixture) => ({
      qualification: qualificationRecord(fixture),
      approval: approvalRecord(fixture),
      provider: undefined,
    }),
    diagnostic: /refused trusted-provider: no provider, model or price is frozen for this plan/,
  });

  for (const testCase of cases) {
    const out = join(testCase.fixture.dir, 'run-' + testCase.name);
    const records = testCase.records(testCase.fixture);
    const result = cli(runArgs(testCase.fixture, { ...records, out, dryRun: true }));
    assert.equal(result.status, 3, testCase.name + ' must exit 3: ' + result.stdout);
    assert.match(result.stdout, testCase.diagnostic);
    assert.match(result.stdout, /reproduce: node benchmarks\/analysis\/stage2-run\.mjs /);
    // Every refusal names its gate; a failed D2 gate leaves all four unreachable, so it lists four.
    assert.ok(gateLines(result.stdout).length >= 1, 'at least one refusal must be reported: ' + result.stdout);
    if (testCase.blocked !== undefined) {
      assert.equal(gateLines(result.stdout).length, 4, 'a failed D2 gate must report all four gates');
    }
    const written = JSON.parse(readFileSync(join(out, 'dry-run.json'), 'utf8'));
    assert.equal(written.ready, false);
    assert.equal(written.gates.length, 4);
    assert.ok(written.blockers.some((blocker) => blocker.startsWith(testCase.name + ': ')));
    if (testCase.blocked !== undefined) assert.match(result.stdout, testCase.blocked);
  }
});

test('a qualification record is refused when it covers one arm or cites no verified hash', (t) => {
  const fixture = freeze(t);
  const freezePath = providerFreeze(fixture);
  const base = {
    approval: approvalRecord(fixture, () => {}, plan(fixture, freezePath)),
    provider: providerModule(fixture).path,
    providerFreezePath: freezePath,
    dryRun: true,
  };
  const cases = [
    ['one-arm', (record) => { record.arms = ['B']; }, /arms cover no clearance for arm\(s\): E/],
    ['no-citations', (record) => { delete record.citations; }, /citations must be a JSON object citing the D2 manifest hash/],
    ['no-acceptance-hash', (record) => {
      record.citations.acceptance = record.citations.acceptance.filter((entry) => entry.arm !== 'E');
    }, /cites no acceptance hash for arm E/],
    ['other-manifest', (record) => { record.citations.d2Manifest.sha256 = '0'.repeat(64); },
      /citations\.d2Manifest\.sha256 is 0{64} but the verified D2 manifest hashes to/],
  ];
  for (const [name, mutate, pattern] of cases) {
    const out = join(fixture.dir, 'record-' + name);
    const result = cli(runArgs(fixture, { ...base, qualification: qualificationRecord(fixture, mutate), out }));
    assert.equal(result.status, 3, name + ': ' + result.stdout);
    assert.match(result.stdout, /refused independent-qualification: /);
    assert.match(result.stdout, pattern, name);
    const written = JSON.parse(readFileSync(join(out, 'dry-run.json'), 'utf8'));
    assert.equal(written.ready, false);
    assert.ok(written.blockers.some((blocker) => blocker.startsWith('independent-qualification: ')), name);
  }
});

test('a budget approval over $100 and a provider record without explicit prices are both refused', (t) => {
  const fixture = freeze(t);
  const provider = providerModule(fixture);
  const freezePath = providerFreeze(fixture);
  const pricedPlan = plan(fixture, freezePath);
  assert.ok(pricedPlan.budget.worstCaseUsd <= 100, 'the fixture plan must fit the $100 envelope');

  const overBudgetOut = join(fixture.dir, 'over-budget');
  const overBudget = cli(runArgs(fixture, {
    qualification: qualificationRecord(fixture),
    approval: approvalRecord(fixture, (record) => { record.limits.usdCeiling = 101; }, pricedPlan),
    provider: provider.path,
    providerFreezePath: freezePath,
    out: overBudgetOut,
    dryRun: true,
  }));
  assert.equal(overBudget.status, 3, overBudget.stdout);
  assert.match(overBudget.stdout, /refused budget-approval: .*limits\.usdCeiling 101 exceeds the approved maximum of 100 USD/);

  // A freeze record without prices builds a plan that claims no USD figure at all, and gate 4 refuses
  // it instead of pricing the model by guesswork.
  const unpriced = providerFreeze(fixture, (record) => { delete record.provider.pricing; }, 'provider-freeze-unpriced.json');
  const unpricedPlan = plan(fixture, unpriced);
  assert.equal(unpricedPlan.budget.worstCaseUsd, null);
  const noPriceOut = join(fixture.dir, 'no-price');
  const noPrice = cli(runArgs(fixture, {
    qualification: qualificationRecord(fixture),
    approval: approvalRecord(fixture, () => {}, unpricedPlan),
    provider: provider.path,
    providerFreezePath: unpriced,
    out: noPriceOut,
    dryRun: true,
  }));
  assert.equal(noPrice.status, 3, noPrice.stdout);
  assert.match(noPrice.stdout,
    /refused trusted-provider: provider\.pricing must list explicit input and output prices; a price is never inferred from a model name/);
  assert.equal(existsSync(provider.logPath), false, 'an unpriced model must never be imported or called');
});

test('gate 4 needs the frozen provider record and the host-injected module as two separate things', (t) => {
  const fixture = freeze(t);
  const freezePath = providerFreeze(fixture);
  const out = join(fixture.dir, 'no-module');
  const result = cli(runArgs(fixture, {
    qualification: qualificationRecord(fixture),
    approval: approvalRecord(fixture, () => {}, plan(fixture, freezePath)),
    providerFreezePath: freezePath,
    out,
    dryRun: true,
  }));
  assert.equal(result.status, 3, result.stdout);
  assert.match(result.stdout, /refused trusted-provider: no host-injected provider module was supplied/);
  const written = JSON.parse(readFileSync(join(out, 'dry-run.json'), 'utf8'));
  assert.equal(written.provider.frozen, true);
  assert.equal(written.provider.model, 'fake/model-1');
  assert.deepEqual(written.blockers, ['trusted-provider: no host-injected provider module was supplied']);
});

test('a frozen provider record is required before the trusted-provider gate can pass', (t) => {
  const fixture = freeze(t);
  const provider = providerModule(fixture);
  const withoutFreeze = plan(fixture);
  const out = join(fixture.dir, 'no-provider-freeze');
  const result = cli(runArgs(fixture, {
    qualification: qualificationRecord(fixture),
    approval: approvalRecord(fixture, () => {}, withoutFreeze),
    provider: provider.path,
    out,
    dryRun: true,
  }));
  assert.equal(result.status, 3, result.stdout);
  assert.match(result.stdout, /refused trusted-provider: no provider, model or price is frozen for this plan/);
  const written = JSON.parse(readFileSync(join(out, 'dry-run.json'), 'utf8'));
  assert.deepEqual(written.provider, { frozen: false, model: null });
  assert.equal(existsSync(provider.logPath), false, 'an unfrozen model must never be imported or called');
});

test('a dry run writes the plan and the refusal reasons without importing the provider', (t) => {
  const fixture = freeze(t);
  const provider = providerModule(fixture);
  const freezePath = providerFreeze(fixture);
  const qualification = qualificationRecord(fixture);
  const approval = approvalRecord(fixture, () => {}, plan(fixture, freezePath));
  const out = join(fixture.dir, 'dry-ready');
  const result = cli(runArgs(fixture, {
    qualification, approval, provider: provider.path, providerFreezePath: freezePath, out, dryRun: true,
  }));
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /4\/4 gates passed/);
  for (const gate of ['d2-manifest', 'independent-qualification', 'budget-approval', 'trusted-provider']) {
    assert.match(result.stdout, new RegExp('^passed ' + gate + '$', 'm'));
  }
  assert.equal(existsSync(join(out, 'plan.json')), true);
  const written = JSON.parse(readFileSync(join(out, 'dry-run.json'), 'utf8'));
  assert.equal(written.ready, true);
  assert.equal(written.modelCalls, 0);
  assert.equal(written.providerLoaded, false);
  assert.deepEqual(written.provider, { frozen: true, model: 'fake/model-1' });
  assert.deepEqual(written.blockers, []);
  assert.deepEqual(written.gates.map((gate) => [gate.gate, gate.ok]), [
    ['d2-manifest', true],
    ['independent-qualification', true],
    ['budget-approval', true],
    ['trusted-provider', true],
  ]);
  assert.equal(existsSync(provider.logPath), false, 'a dry run must not import or call the provider');

  // The same dry run without a qualification still imports nothing, it only refuses.
  const refusedOut = join(fixture.dir, 'dry-refused');
  const refused = cli(runArgs(fixture, {
    approval, provider: provider.path, providerFreezePath: freezePath, out: refusedOut, dryRun: true,
  }));
  assert.equal(refused.status, 3);
  const refusal = JSON.parse(readFileSync(join(refusedOut, 'dry-run.json'), 'utf8'));
  assert.equal(refusal.ready, false);
  assert.match(refusal.blockers[0], /^independent-qualification: /);
  assert.equal(existsSync(provider.logPath), false, 'a refused dry run must not import or call the provider');
});

test('a fully gated run executes every planned cell once and never claims to be formal', (t) => {
  const fixture = freeze(t);
  const provider = providerModule(fixture);
  const freezePath = providerFreeze(fixture);
  const frozenPlan = plan(fixture, freezePath);
  const out = join(fixture.dir, 'real');
  const result = cli(runArgs(fixture, {
    qualification: qualificationRecord(fixture),
    approval: approvalRecord(fixture, () => {}, frozenPlan),
    provider: provider.path,
    providerFreezePath: freezePath,
    out,
  }));
  assert.equal(result.status, 0, result.stdout);
  const receipts = JSON.parse(readFileSync(join(out, 'receipts.json'), 'utf8')).receipts;
  const planned = frozenPlan.cells.map((cell) => cell.cellId);
  assert.equal(receipts.length, planned.length);
  assert.deepEqual(receipts.map((receipt) => receipt.cellId), planned, 'cells must run in the frozen randomised order');
  assert.ok(receipts.every((receipt) => receipt.status === 'completed'));

  const summary = JSON.parse(readFileSync(join(out, 'summary.json'), 'utf8'));
  assert.equal(summary.formal, false);
  assert.equal(summary.label, 'not-formal');
  assert.equal(summary.cells.total, planned.length);
  assert.equal(summary.cells.completed, planned.length);
  assert.match(summary.formalBlockers[0], /^executor skeleton:/);

  const calls = readFileSync(provider.logPath, 'utf8').trim().split('\n');
  assert.equal(calls[0], 'import');
  assert.deepEqual(calls.slice(1), planned.map((cellId) => 'run ' + cellId));
});

test('a real run refuses to reuse an output directory that already holds evidence', (t) => {
  const fixture = freeze(t);
  const provider = providerModule(fixture);
  const freezePath = providerFreeze(fixture);
  const out = join(fixture.dir, 'claimed');
  const args = runArgs(fixture, {
    qualification: qualificationRecord(fixture),
    approval: approvalRecord(fixture, () => {}, plan(fixture, freezePath)),
    provider: provider.path,
    providerFreezePath: freezePath,
    out,
  });
  assert.equal(cli(args).status, 0);
  const second = cli(args);
  assert.equal(second.status, 2);
  assert.match(second.stdout, /^usage error: refusing to reuse an output directory/);
});

test('an injected provider that is not the frozen model is refused', (t) => {
  const fixture = freeze(t);
  const provider = providerModule(fixture, { model: 'other/model-9' });
  const freezePath = providerFreeze(fixture);
  const out = join(fixture.dir, 'model-mismatch');
  const result = cli(runArgs(fixture, {
    qualification: qualificationRecord(fixture),
    approval: approvalRecord(fixture, () => {}, plan(fixture, freezePath)),
    provider: provider.path,
    providerFreezePath: freezePath,
    out,
  }));
  assert.equal(result.status, 3, result.stdout);
  assert.match(result.stdout, /is not the frozen model fake\/model-1/);
  const logged = existsSync(provider.logPath) ? readFileSync(provider.logPath, 'utf8') : '';
  assert.equal(logged.includes('run '), false, 'a substituted model must never be invoked');
  const refusal = JSON.parse(readFileSync(join(out, 'refusal.json'), 'utf8'));
  assert.equal(refusal.ready, false);
  assert.ok(refusal.blockers.some((blocker) => blocker.startsWith('trusted-provider: ')));
});

test('a budget approval signed for another plan is refused', (t) => {
  const fixture = freeze(t);
  const provider = providerModule(fixture);
  const freezePath = providerFreeze(fixture);
  const out = join(fixture.dir, 'plan-binding');
  const result = cli(runArgs(fixture, {
    qualification: qualificationRecord(fixture),
    approval: approvalRecord(fixture, (record) => {
      record.planId = '0'.repeat(64);
    }, plan(fixture, freezePath)),
    provider: provider.path,
    providerFreezePath: freezePath,
    out,
  }));
  assert.equal(result.status, 3, result.stdout);
  assert.match(result.stdout, /an approval never carries over to a different plan/);
});

test('execute refuses to import the provider module when a gate is missing', (t) => {
  const fixture = freeze(t);
  const provider = executeProviderModule(fixture);
  const freezePath = providerFreeze(fixture);
  const frozenPlan = plan(fixture, freezePath);
  const planPath = writePlan(fixture, frozenPlan);
  const qualification = qualificationRecord(fixture);
  const approval = approvalRecord(fixture, () => {}, frozenPlan);
  const cellId = pilotMappedCell(frozenPlan).cellId;
  const cases = [
    ['missing-qualification', { qualification: undefined, approval, providerFreezePath: freezePath, provider: provider.path }],
    ['missing-approval', { qualification, approval: undefined, providerFreezePath: freezePath, provider: provider.path }],
    ['missing-provider-freeze', { qualification, approval, providerFreezePath: undefined, provider: provider.path }],
    ['missing-provider-module', { qualification, approval, providerFreezePath: freezePath, provider: undefined }],
  ];
  for (const [name, records] of cases) {
    const out = join(fixture.dir, 'execute-refused-' + name);
    const result = cli(executeArgs(fixture, {
      planPath, cellId, ...records, out,
    }));
    assert.equal(result.status, 3, name + ': ' + result.stdout);
    assert.match(result.stdout, /refused /, name);
    assert.equal(existsSync(provider.logPath), false, name + ' must not import the provider module');
    const refusal = JSON.parse(readFileSync(join(out, 'refusal.json'), 'utf8'));
    assert.equal(refusal.ready, false, name);
    assert.ok(refusal.blockers.length > 0, name);
  }
});

test('execute --dry-run checks the gates and cell without importing or running the provider', (t) => {
  const fixture = freeze(t);
  const provider = executeProviderModule(fixture);
  const freezePath = providerFreeze(fixture);
  const frozenPlan = plan(fixture, freezePath);
  const planPath = writePlan(fixture, frozenPlan);
  const cell = pilotMappedCell(frozenPlan);
  const out = join(fixture.dir, 'execute-dry');
  const result = cli(executeArgs(fixture, {
    planPath,
    cellId: cell.cellId,
    qualification: qualificationRecord(fixture),
    approval: approvalRecord(fixture, () => {}, frozenPlan),
    providerFreezePath: freezePath,
    provider: provider.path,
    out,
    dryRun: true,
  }));
  assert.equal(result.status, 0, result.stdout);
  const written = JSON.parse(readFileSync(join(out, 'dry-run.json'), 'utf8'));
  assert.equal(written.mode, 'execute');
  assert.equal(written.ready, true);
  assert.equal(written.providerLoaded, false);
  assert.equal(written.modelCalls, 0);
  assert.equal(written.cell.cellId, cell.cellId);
  assert.equal(written.cell.runId, cell.cellId);
  assert.deepEqual(written.blockers, []);
  assert.deepEqual(written.gates.map((gate) => [gate.gate, gate.ok]), [
    ['d2-manifest', true],
    ['independent-qualification', true],
    ['budget-approval', true],
    ['trusted-provider', true],
  ]);
  assert.equal(existsSync(provider.logPath), false, 'a dry run must not import or run the provider');
});

test('execute refuses a cell that is missing from the plan or duplicated in it', (t) => {
  const fixture = freeze(t);
  const provider = executeProviderModule(fixture);
  const freezePath = providerFreeze(fixture);
  const frozenPlan = plan(fixture, freezePath);
  const planPath = writePlan(fixture, frozenPlan);
  const cell = pilotMappedCell(frozenPlan);
  const qualification = qualificationRecord(fixture);
  const approval = approvalRecord(fixture, () => {}, frozenPlan);

  const missingOut = join(fixture.dir, 'execute-missing-cell');
  const missing = cli(executeArgs(fixture, {
    planPath,
    cellId: 'stage2-missing-cell',
    qualification,
    approval,
    providerFreezePath: freezePath,
    provider: provider.path,
    out: missingOut,
  }));
  assert.equal(missing.status, 3, missing.stdout);
  assert.match(missing.stdout, /refused: cell: cell stage2-missing-cell is not part of plan/);
  assert.equal(existsSync(provider.logPath), false, 'a missing cell must not import the provider');

  const duplicatePath = writePlan(fixture, frozenPlan, 'plan-duplicate.json', (value) => {
    value.cells.push({ ...cell });
  });
  const duplicateOut = join(fixture.dir, 'execute-duplicate-cell');
  const duplicate = cli(executeArgs(fixture, {
    planPath: duplicatePath,
    cellId: cell.cellId,
    qualification,
    approval,
    providerFreezePath: freezePath,
    provider: provider.path,
    out: duplicateOut,
    dryRun: true,
  }));
  assert.equal(duplicate.status, 3, duplicate.stdout);
  assert.match(duplicate.stdout, /refused: cell: cell .* appears 2 times in plan/);
  assert.equal(existsSync(provider.logPath), false, 'a duplicated cell must not import the provider');
});

test('execute runs one gated cell through the injected provider and writes a cell receipt', (t) => {
  const fixture = freeze(t);
  const provider = executeProviderModule(fixture);
  const freezePath = providerFreeze(fixture);
  const frozenPlan = plan(fixture, freezePath);
  const planPath = writePlan(fixture, frozenPlan);
  const cell = pilotMappedCell(frozenPlan);
  const out = join(fixture.dir, 'execute-success');
  const result = cli(executeArgs(fixture, {
    planPath,
    cellId: cell.cellId,
    qualification: qualificationRecord(fixture),
    approval: approvalRecord(fixture, () => {}, frozenPlan),
    providerFreezePath: freezePath,
    provider: provider.path,
    out,
  }));
  assert.equal(result.status, 0, result.stdout);
  const receipt = JSON.parse(readFileSync(join(out, 'receipt.json'), 'utf8'));
  assert.equal(receipt.planId, frozenPlan.planId);
  assert.equal(receipt.cellId, cell.cellId);
  assert.equal(receipt.runId, cell.cellId);
  assert.equal(receipt.status, 'completed');
  assert.equal(receipt.provider.model, 'fake/model-1');
  assert.equal(receipt.provider.provider, 'test-host');
  assert.equal(typeof receipt.usage.inputTokens, 'number');
  assert.equal(typeof receipt.usage.outputTokens, 'number');
  assert.equal(typeof receipt.usage.toolCalls, 'number');
  assert.ok(receipt.live.summaryPath !== null);
  assert.equal(existsSync(join(repo, receipt.live.summaryPath)), true);
  const calls = readFileSync(provider.logPath, 'utf8').trim().split('\n');
  assert.deepEqual(calls, ['import', 'run']);
});

test('execute --dry-run accepts non-pilot E2 and E3 cells with a stable cell-derived run id', (t) => {
  const fixture = freeze(t);
  const provider = executeProviderModule(fixture);
  const freezePath = providerFreeze(fixture);
  const frozenPlan = plan(fixture, freezePath);
  const planPath = writePlan(fixture, frozenPlan);
  const qualification = qualificationRecord(fixture);
  const approval = approvalRecord(fixture, () => {}, frozenPlan);
  for (const [experiment, arm, taskId] of [['E2', 'E', 'T05'], ['E3', 'E-no-context', 'T13']]) {
    const cell = nonPilotCell(frozenPlan, experiment, arm, taskId);
    const out = join(fixture.dir, 'execute-dry-' + cell.cellId);
    const result = cli(executeArgs(fixture, {
      planPath,
      cellId: cell.cellId,
      qualification,
      approval,
      providerFreezePath: freezePath,
      provider: provider.path,
      out,
      dryRun: true,
    }));
    assert.equal(result.status, 0, result.stdout);
    const written = JSON.parse(readFileSync(join(out, 'dry-run.json'), 'utf8'));
    assert.equal(written.mode, 'execute');
    assert.equal(written.ready, true);
    assert.equal(written.providerLoaded, false);
    assert.equal(written.modelCalls, 0);
    assert.deepEqual(written.cell, {
      cellId: cell.cellId,
      experiment,
      arm,
      taskId,
      repetition: cell.repetition,
      runId: cell.cellId,
    });
    assert.deepEqual(written.blockers, []);
  }
  assert.equal(existsSync(provider.logPath), false, 'a dry run must not import or run the provider');
});

test('execute runs a non-pilot E3 cell through the explicit descriptor path and writes a receipt', (t) => {
  const fixture = freeze(t);
  const provider = executeProviderModule(fixture);
  const freezePath = providerFreeze(fixture);
  const frozenPlan = plan(fixture, freezePath);
  const planPath = writePlan(fixture, frozenPlan);
  const cell = nonPilotCell(frozenPlan, 'E3', 'E-no-context', 'T13');
  const out = join(fixture.dir, 'execute-non-pilot');
  const result = cli(executeArgs(fixture, {
    planPath,
    cellId: cell.cellId,
    qualification: qualificationRecord(fixture),
    approval: approvalRecord(fixture, () => {}, frozenPlan),
    providerFreezePath: freezePath,
    provider: provider.path,
    out,
  }));
  assert.equal(result.status, 0, result.stdout);
  const receipt = JSON.parse(readFileSync(join(out, 'receipt.json'), 'utf8'));
  assert.equal(receipt.schemaVersion, '1.0');
  assert.equal(receipt.kind, 'stage2-cell-receipt');
  assert.equal(receipt.planId, frozenPlan.planId);
  assert.equal(receipt.cellId, cell.cellId);
  assert.equal(receipt.runId, cell.cellId);
  assert.equal(receipt.experiment, 'E3');
  assert.equal(receipt.arm, 'E-no-context');
  assert.equal(receipt.taskId, 'T13');
  assert.equal(receipt.repetition, cell.repetition);
  assert.equal(receipt.status, 'completed');
  assert.equal(receipt.provider.model, 'fake/model-1');
  assert.equal(receipt.provider.provider, 'test-host');
  assert.equal(typeof receipt.usage.inputTokens, 'number');
  assert.equal(typeof receipt.usage.outputTokens, 'number');
  assert.equal(typeof receipt.usage.toolCalls, 'number');
  assert.ok(receipt.live.summaryPath !== null);
  assert.ok(receipt.live.recordPath !== null);
  assert.equal(existsSync(join(repo, receipt.live.summaryPath)), true);
  assert.equal(existsSync(join(repo, receipt.live.recordPath)), true);
  const record = JSON.parse(readFileSync(join(repo, receipt.live.recordPath), 'utf8'));
  assert.equal(record.runId, cell.cellId);
  assert.equal(record.taskId, 'T13');
  assert.equal(record.arm, 'E-no-context');
  assert.equal(record.repetition, cell.repetition);
  const calls = readFileSync(provider.logPath, 'utf8').trim().split('\n');
  assert.deepEqual(calls, ['import', 'run']);
});

test('execute records a provider failure in the receipt without retrying', (t) => {
  const fixture = freeze(t);
  const provider = executeProviderModule(fixture, { fail: true });
  const freezePath = providerFreeze(fixture);
  const frozenPlan = plan(fixture, freezePath);
  const planPath = writePlan(fixture, frozenPlan);
  const cell = pilotMappedCell(frozenPlan);
  const out = join(fixture.dir, 'execute-failure');
  const result = cli(executeArgs(fixture, {
    planPath,
    cellId: cell.cellId,
    qualification: qualificationRecord(fixture),
    approval: approvalRecord(fixture, () => {}, frozenPlan),
    providerFreezePath: freezePath,
    provider: provider.path,
    out,
  }));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /provider exploded/);
  const receipt = JSON.parse(readFileSync(join(out, 'receipt.json'), 'utf8'));
  assert.notEqual(receipt.status, 'completed');
  assert.match(receipt.error.message, /provider exploded/);
  assert.match(receipt.reason, /provider exploded/);
  const calls = readFileSync(provider.logPath, 'utf8').trim().split('\n');
  assert.deepEqual(calls, ['import', 'run'], 'a failed cell must not be retried');
});

test('a resealed archive sha256 or a broken manifest self hash refuses the d2-manifest gate', (t) => {
  const archiveClaim = freeze(t);
  reseal(archiveClaim, (manifest) => {
    manifest.arms[0].archive.sha256 = 'd'.repeat(64);
  });
  const claimedOut = join(archiveClaim.dir, 'claimed-sha');
  const claimed = cli(runArgs(archiveClaim, { out: claimedOut, dryRun: true }));
  assert.equal(claimed.status, 3, claimed.stdout);
  assert.match(claimed.stdout, /refused d2-manifest: D2 arm snapshot manifest .*arm-b\.tar hashes to/);
  const claimedRecord = JSON.parse(readFileSync(join(claimedOut, 'dry-run.json'), 'utf8'));
  assert.equal(claimedRecord.planId, null);
  assert.match(claimedRecord.blockers[0], /^d2-manifest: D2 arm snapshot manifest .*arm-b\.tar hashes to/);

  const selfHash = freeze(t);
  selfHash.manifest.manifestSha256 = '2'.repeat(64);
  writeFileSync(selfHash.manifestPath, serializeManifest(selfHash.manifest));
  const brokenOut = join(selfHash.dir, 'broken-self-hash');
  const broken = cli(runArgs(selfHash, { out: brokenOut, dryRun: true }));
  assert.equal(broken.status, 3, broken.stdout);
  assert.match(broken.stdout, /refused d2-manifest: .*manifest self hash does not match/);
});
