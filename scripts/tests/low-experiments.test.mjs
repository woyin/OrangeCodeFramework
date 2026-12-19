import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';

import {
  EXIT as E1_EXIT,
  UsageError as E1UsageError,
  acceptWorkspace as acceptE1Workspace,
  prepareWorkspace as prepareE1Workspace,
  summarizeAcceptance as summarizeE1Acceptance,
} from '../../benchmarks/analysis/stage2-e1.mjs';

import {
  EXIT as E2_EXIT,
  RefusalError as E2RefusalError,
  acceptWorkspace as acceptE2Workspace,
  applyInjection as applyE2Injection,
  browserWitnessPreflight,
  evolveChain,
  main as mainE2,
  summarizeAcceptance as summarizeE2Acceptance,
  summarizeEvolve,
  summarizePrepare,
} from '../../benchmarks/analysis/stage2-e2.mjs';

import {
  EXIT as E3_EXIT,
  RefusalError as E3RefusalError,
  UsageError as E3UsageError,
  acceptWorkspace as acceptE3Workspace,
  main as mainE3,
} from '../../benchmarks/analysis/stage2-e3.mjs';

// Focused, cross-version checks for Stage-2 E1/E2/E3 prepare, fault injection and acceptance paths
// that the existing suites leave thin: real success forms, frozen-input drift and cleanup, docker
// startup failures through an injected toolchain, and operator-facing CLI/summary output. Every
// fixture lives in the OS temp directory; no Docker, browser, network, model or paid endpoint is used.
const MANIFEST_E2 = 'benchmarks/snapshots/cms-deb3e2afb373/manifest.json';
const MANIFEST_E3 = 'benchmarks/snapshots/cms-fc22abda2388/manifest.json';
const HIDDEN_SCRIPT_PATH = 'benchmarks/evaluator/pilot-hidden.mjs';
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const state = { root: null };
let tempCounter = 0;

before(() => {
  state.root = mkdtempSync(join(tmpdir(), 'ocf-low-experiments-'));
});

after(() => {
  if (state.root) rmSync(state.root, { recursive: true, force: true });
});

function tempDir(label) {
  tempCounter += 1;
  return mkdtempSync(join(state.root, label + '-' + tempCounter + '-'));
}

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

const okRun = (stdout = '') => ({
  code: 0, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0), timedOut: false,
});
const failRun = (stderr = '') => ({
  code: 1, stdout: Buffer.alloc(0), stderr: Buffer.from(stderr), timedOut: false,
});

function writeE1Root() {
  const root = tempDir('e1-root');
  writeJson(join(root, 'proposal', 'plan.json'), {
    primaryControl: 'B',
    primaryTreatment: 'E',
    greenfield: { diagnosticSubflows: ['T01'] },
    maintenance: { taskIds: [] },
  });
  writeJson(join(root, 'proposal', 'tasks.json'), [{
    id: 'T01', title: 'fixture', phase: 'greenfield', stack: 'full',
    publicRequirement: 'fixture requirement', regressionIds: ['CMS-02'],
  }]);
  const hidden = join(root, ...HIDDEN_SCRIPT_PATH.split('/'));
  mkdirSync(dirname(hidden), { recursive: true });
  writeFileSync(hidden, 'const evaluators = { T01: 1 };\n');
  return root;
}

function fakeBackendWorkspace(label = 'workspace') {
  const workspace = tempDir(label);
  mkdirSync(join(workspace, 'backend', 'cmd', 'server'), { recursive: true });
  writeFileSync(join(workspace, 'backend', 'go.mod'), 'module example.com/test\n');
  writeFileSync(join(workspace, 'backend', 'cmd', 'server', 'main.go'), 'package main\n');
  return workspace;
}

// ------------------------------------------------------------------------ E1 ----

test('E1 prepare refuses an occupied scratch output and accept names missing backend files', async () => {
  const root = writeE1Root();
  const occupied = join(root, '.ocf', 'occupied');
  mkdirSync(occupied, { recursive: true });
  writeFileSync(join(occupied, 'leftover.txt'), 'keep');
  await assert.rejects(
    () => prepareE1Workspace({ task: 'T01', out: occupied, root }),
    (error) => error instanceof E1UsageError && /empty or absent/u.test(error.message),
  );
  assert.equal(readFileSync(join(occupied, 'leftover.txt'), 'utf8'), 'keep');

  for (const [label, files, pattern] of [
    ['no-go-mod', [], /missing go\.mod/u],
    ['no-cmd-server', ['go.mod'], /missing cmd\/server/u],
  ]) {
    const workspace = join(root, '.ocf', 'ws-' + label);
    mkdirSync(join(workspace, 'backend'), { recursive: true });
    for (const file of files) writeFileSync(join(workspace, 'backend', file), 'placeholder\n');
    const out = join(root, '.ocf', 'accept-' + label);
    let calls = 0;
    const toolchain = {
      probe: async () => { calls += 1; throw new Error('probe must not run'); },
      run: async () => { calls += 1; throw new Error('run must not run'); },
    };
    const result = await acceptE1Workspace({ root, workspace, task: 'T01', out, toolchain });
    assert.equal(result.record.status, 'refused', label);
    assert.equal(result.exitCode, E1_EXIT.refusal, label);
    assert.match(result.record.refusal.message, pattern, label);
    assert.equal(calls, 0, label + ' must refuse before any tool probe');
  }
});

test('E1 summarizeAcceptance renders public and hidden results with failure details', () => {
  const lines = summarizeE1Acceptance({
    task: { id: 'T01' },
    status: 'fail',
    reason: 'hidden acceptance checks failed',
    workspace: { treeHash: 'whash', commitSource: 'self' },
    source: { repository: { commit: 'abc123' } },
    public: {
      groups: ['CMS-02'], status: 'pass', counts: { passed: 1, checks: 1 }, uncoveredGroups: [],
      results: [{ id: 'CMS-02.01', name: 'public ok', status: 'pass' }],
    },
    hidden: {
      covered: true, status: 'fail', counts: { passed: 1, checks: 2 },
      results: [
        { id: 'T01.01', name: 'hidden ok', status: 'pass' },
        { id: 'T01.02', name: 'hidden bad', status: 'fail', detail: 'wrong status' },
      ],
    },
  }, 'accept.json');
  assert.ok(lines.includes('acceptance T01: FAIL — hidden acceptance checks failed'));
  assert.ok(lines.includes('workspace treeHash: sha256:whash'));
  assert.ok(lines.includes('source commit: abc123 (workspace commit source: self)'));
  assert.ok(lines.includes('public CMS-02: pass (1/1 checks)'));
  assert.ok(lines.includes('  [PASS] CMS-02.01 public ok'));
  assert.ok(lines.includes('hidden: fail (1/2 checks)'));
  assert.ok(lines.includes('  [PASS] T01.01 hidden ok'));
  assert.ok(lines.includes('  [FAIL] T01.02 hidden bad — wrong status'));
  assert.ok(lines.includes('cost: 0 model calls, 0 provider calls'));
  assert.ok(lines.includes('record: accept.json'));
});

// ------------------------------------------------------------------------ E2 ----

test('E2 fault injection chains multiple patches on one file and keeps reversible metadata', () => {
  const armRoot = tempDir('e2-inject-chain');
  const file = join(armRoot, 'src', 'chain.txt');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, 'alpha only\n');
  const fault = {
    id: 'chain-fault',
    invariants: ['a'],
    patches: {
      B: [
        { path: 'src/chain.txt', invariant: 'a', find: 'alpha', replace: 'beta' },
        { path: 'src/chain.txt', invariant: 'a', find: 'beta', replace: 'gamma' },
      ],
    },
  };
  const result = applyE2Injection({ armRoot, arm: 'B', fault });
  assert.deepEqual(result.files, ['src/chain.txt']);
  assert.equal(result.applied.length, 2);
  assert.equal(result.applied[0].beforeSha256, sha256('alpha only\n'));
  assert.equal(result.applied[1].beforeSha256, sha256('beta only\n'));
  assert.equal(result.applied[1].afterSha256, sha256('gamma only\n'));
  assert.equal(readFileSync(file, 'utf8'), 'gamma only\n');
});

test('E2 evolve fails closed on missing or wrong-phase frozen steps and removes its output', async () => {
  const basePlan = () => ({
    arms: { control: 'B', treatment: 'E' },
    order: ['T05', 'T07'],
    minimumChanges: 1,
    maintenanceTaskIds: ['T05', 'T07'],
    proposal: { path: 'proposal/plan.json', sha256: '0'.repeat(64) },
    taskSet: { path: 'proposal/tasks.json', sha256: '0'.repeat(64), taskIds: ['T05', 'T07'] },
    records: new Map(),
  });

  const missingOut = join(tempDir('evolve-missing'), 'out');
  await assert.rejects(
    () => evolveChain({ arm: 'B', snapshot: MANIFEST_E2, out: missingOut, dryRun: true, plan: basePlan() }),
    (error) => error instanceof E2RefusalError && /declares no record for sequential step T05/u.test(error.message),
  );
  assert.equal(existsSync(missingOut), false, 'a failed evolve must remove its claimed output');

  const phasePlan = basePlan();
  phasePlan.records.set('T05', {
    id: 'T05', title: 'drift', phase: 'greenfield', stack: 'view', regressionIds: ['CMS-05'],
  });
  phasePlan.records.set('T07', {
    id: 'T07', title: 'ok', phase: 'maintenance', stack: 'view', regressionIds: ['CMS-07'],
  });
  const phaseOut = join(tempDir('evolve-phase'), 'out');
  await assert.rejects(
    () => evolveChain({ arm: 'B', snapshot: MANIFEST_E2, out: phaseOut, dryRun: true, plan: phasePlan }),
    (error) => error instanceof E2RefusalError
      && /sequential step T05 is not a maintenance\/extended task: phase "greenfield"/u.test(error.message),
  );
  assert.equal(existsSync(phaseOut), false);
});

test('E2 accept refuses missing backend files and wraps a non-E2 probe failure as a gate failure', async () => {
  for (const [label, files, pattern] of [
    ['no-go-mod', [], /missing go\.mod/u],
    ['no-cmd-server', ['go.mod'], /missing cmd\/server/u],
  ]) {
    const workspace = tempDir('accept-' + label);
    mkdirSync(join(workspace, 'backend'), { recursive: true });
    for (const file of files) writeFileSync(join(workspace, 'backend', file), 'placeholder\n');
    let calls = 0;
    const toolchain = {
      probe: async () => { calls += 1; throw new Error('probe must not run'); },
      run: async () => { calls += 1; throw new Error('run must not run'); },
    };
    const result = await acceptE2Workspace({
      workspace, task: 'T05', out: join(tempDir('out-' + label), 'out'), toolchain,
    });
    assert.equal(result.record.status, 'refused', label);
    assert.equal(result.exitCode, E2_EXIT.refusal, label);
    assert.match(result.record.refusal.message, pattern, label);
    assert.equal(calls, 0, label + ' must refuse before any tool probe');
  }

  const workspace = fakeBackendWorkspace('accept-probe');
  let runCalls = 0;
  const broken = {
    probe: async () => { throw new Error('probe exploded'); },
    run: async () => { runCalls += 1; return okRun(); },
  };
  const failed = await acceptE2Workspace({
    workspace, task: 'T05', out: join(tempDir('out-probe'), 'out'), toolchain: broken,
  });
  assert.equal(failed.record.status, 'fail');
  assert.equal(failed.exitCode, E2_EXIT.gate);
  assert.equal(failed.record.refusal, null);
  assert.match(failed.record.failure.message, /probe exploded/u);
  assert.equal(runCalls, 0);
});

test('E2 accept records docker startup failures as gate findings without running migrations', async () => {
  const workspace = fakeBackendWorkspace('accept-db');
  const cases = [
    ['run-fail', { dockerRun: failRun('no daemon\n'), readyTimeoutMs: 120000 }, /docker run failed for postgres:17\.12: no daemon/u],
    ['never-ready', { dockerRun: okRun(), dockerExec: failRun('not ready\n'), readyTimeoutMs: 0 }, /PostgreSQL postgres:17\.12 did not become ready/u],
    ['bad-port', { dockerRun: okRun(), dockerExec: okRun(), dockerPort: okRun('127.0.0.1:notaport\n'), readyTimeoutMs: 120000 }, /docker port returned an unexpected binding/u],
  ];
  for (const [label, behavior, pattern] of cases) {
    const commands = [];
    const toolchain = {
      probe: async () => ({ available: true, version: 'test' }),
      run: async (command, args) => {
        commands.push(command + ' ' + args.join(' '));
        if (command === 'docker') {
          if (args[0] === 'run') return behavior.dockerRun ?? okRun();
          if (args[0] === 'exec') return behavior.dockerExec ?? okRun();
          if (args[0] === 'port') return behavior.dockerPort ?? okRun();
          return okRun();
        }
        if (command === 'git' && args.includes('--show-toplevel')) return okRun(workspace + '\n');
        if (command === 'git' && args.includes('--porcelain')) return okRun();
        if (command === 'git') return okRun('a'.repeat(40) + '\n');
        if (command === 'go') return okRun();
        return okRun();
      },
    };
    const result = await acceptE2Workspace({
      workspace,
      task: 'T05',
      out: join(tempDir('out-db-' + label), 'out'),
      toolchain,
      readyTimeoutMs: behavior.readyTimeoutMs,
    });
    assert.equal(result.record.status, 'fail', label);
    assert.equal(result.exitCode, E2_EXIT.gate, label);
    assert.equal(result.record.refusal, null, label);
    assert.equal(result.record.build.status, 'pass', label);
    assert.match(result.record.failure.message, pattern, label);
    assert.ok(commands.some((line) => line.startsWith('go build')), label);
    assert.equal(commands.some((line) => line.includes(' migrate') || line.includes(' seed')), false, label);
    if (label !== 'run-fail') {
      assert.ok(commands.some((line) => line.startsWith('docker rm -f')), label + ' must clean up its container');
    }
  }
});

test('E2 browser witness preflight resolves arms, packages and host tooling without launching a browser', async () => {
  const readyBrowser = {
    module: '@playwright/test', version: '1.65.2',
    driver: { launch: async () => ({}) },
    playwright: { available: true },
    chromium: { available: true, executablePath: '/bin/true' },
  };
  const readyAxe = {
    available: true, module: '@axe-core/playwright', version: '4.14.1',
    AxeBuilder: class {}, detail: '',
  };
  const probeBrowser = async () => readyBrowser;
  const probeAxe = async () => readyAxe;
  const makeHost = (label) => {
    const host = join(tempDir(label), 'node_modules');
    mkdirSync(join(host, 'vite', 'bin'), { recursive: true });
    writeFileSync(join(host, 'vite', 'bin', 'vite.js'), '// vite\n');
    return host;
  };
  const base = tempDir('preflight');
  const host = makeHost('preflight-host');

  const byPackage = join(base, 'workspace');
  writeJson(join(byPackage, 'frontend', 'package.json'), { name: '@fixture/arm-b-frontend' });
  const pkg = await browserWitnessPreflight({
    root: base, workspaceDir: byPackage, hostNodeModules: host, probeBrowser, probeAxe,
  });
  assert.equal(pkg.ok, true);
  assert.deepEqual(pkg.problems, []);
  assert.equal(pkg.arm, 'B');
  assert.equal(pkg.armDir, 'arm-b');
  assert.deepEqual(pkg.records, []);

  const byLayout = join(base, 'layout');
  writeJson(join(byLayout, 'frontend', 'package.json'), { name: 'fixture' });
  const view = join(byLayout, 'frontend', 'src', 'features', 'articles', 'ArticleEditorView.vue');
  mkdirSync(dirname(view), { recursive: true });
  writeFileSync(view, '<template/>\n');
  const layout = await browserWitnessPreflight({
    root: base, workspaceDir: byLayout, hostNodeModules: host, probeBrowser, probeAxe,
  });
  assert.equal(layout.ok, true);
  assert.equal(layout.arm, 'E');
  assert.equal(layout.armDir, 'arm-e');

  const repo = join(base, 'repo');
  const armWorkspace = join(repo, 'benchmarks', 'apps', 'arm-b');
  writeJson(join(armWorkspace, 'frontend', 'package.json'), { name: 'fixture-arm-b' });
  writeJson(join(repo, 'packages', 'good', 'package.json'), { name: '@ocf/good' });
  writeJson(join(repo, 'packages', 'empty', 'package.json'), { version: '1.0.0' });
  mkdirSync(join(repo, 'packages', 'missing-json'), { recursive: true });
  mkdirSync(join(repo, 'packages', 'bad'), { recursive: true });
  writeFileSync(join(repo, 'packages', 'bad', 'package.json'), '{bad json');
  writeFileSync(join(repo, 'packages', 'loose.txt'), 'not a package\n');
  const host2 = makeHost('preflight-host2');
  const discovered = await browserWitnessPreflight({
    root: repo, workspaceDir: armWorkspace, hostNodeModules: host2, probeBrowser, probeAxe,
  });
  assert.equal(discovered.ok, true);
  assert.equal(discovered.arm, 'B');
  assert.equal(discovered.unpackedRoot, resolve(repo));
  assert.deepEqual(discovered.records, [{ root: 'packages/good', module: '@ocf/good' }]);
});

test('E2 operator summaries render prepare, evolve and accept records deterministically', () => {
  const prepareRecord = {
    task: { id: 'T05', title: 'demo', stack: 'view' },
    arm: 'B',
    baseline: { treeHash: 'basehash', fileCount: 2, totalBytes: 10, hashExcluded: ['node_modules'] },
    sequential: { position: null, order: ['T05', 'T07'] },
    archive: { path: 'arm-b.tar', sha256: 'abc' },
    linkedModules: [],
    fault: null,
  };
  const prepareLines = summarizePrepare(prepareRecord, {
    armRoot: 'workspace-root', preparePath: 'prepare-record.json',
  });
  assert.ok(prepareLines.includes('sequential position: not in the sequential order (T05 -> T07)'));
  assert.ok(prepareLines.includes('fault: none (the frozen baseline is the starting tree)'));
  assert.ok(prepareLines.includes('workspace: workspace-root'));
  assert.ok(prepareLines.includes('record: prepare-record.json'));

  const evolveLines = summarizeEvolve({
    arm: 'B',
    executed: false,
    baseline: { treeHash: 'basehash' },
    steps: [{ status: 'planned', index: 0, taskId: 'T05', title: 'demo', chainSha256: 'chain1' }],
    chain: { finalSha256: 'chain1', steps: 1 },
  }, 'evolve-record.json');
  assert.ok(evolveLines.includes('planned the sequential chain for arm B (dry run: executed false)'));
  assert.ok(evolveLines.includes('  [PLANNED] 0 T05 demo -> chain sha256:chain1'));
  assert.ok(evolveLines.includes('final chain hash: sha256:chain1 over 1 step(s)'));
  assert.ok(evolveLines.includes('record: evolve-record.json'));

  const acceptLines = summarizeE2Acceptance({
    task: { id: 'T06' },
    status: 'pass',
    reason: null,
    workspace: { treeHash: 'whash', commit: 'commit1', commitSource: 'self' },
    public: {
      groups: ['CMS-06'], status: 'pass', counts: { passed: 1, checks: 1 }, uncoveredGroups: [],
      results: [{ id: 'CMS-06.01', name: 'public ok', status: 'pass' }],
    },
    hidden: {
      covered: true, status: 'pass', counts: { passed: 1, checks: 1 },
      results: [{ id: 'H1', name: 'hidden ok', status: 'pass', detail: 'matched' }],
    },
    fault: {
      status: 'defect_not_observed', failing: [], witnessChecks: ['CMS-06.01'], missingWitnessGroups: [],
    },
    browser: { status: 'defect_observed', assertion: { status: 'fail', detail: 'label missing' } },
  }, 'accept-record.json');
  assert.ok(acceptLines.includes('acceptance T06: PASS'));
  assert.ok(acceptLines.includes('workspace treeHash: sha256:whash (commit commit1, source self)'));
  assert.ok(acceptLines.includes('public CMS-06: pass (1/1 checks)'));
  assert.ok(acceptLines.includes('  [PASS] CMS-06.01 public ok'));
  assert.ok(acceptLines.includes('hidden: pass (1/1 checks)'));
  assert.ok(acceptLines.includes('  [PASS] H1 hidden ok — matched'));
  assert.ok(acceptLines.includes('fault observation: defect_not_observed (0/1 witness checks failed; missing groups: none)'));
  assert.ok(acceptLines.includes('browser witness: defect_observed — assertion fail: label missing'));
  assert.ok(acceptLines.includes('cost: 0 model calls, 0 provider calls'));
  assert.ok(acceptLines.includes('record: accept-record.json'));
});

test('E2 main reports parse errors and refused runs with the documented exit codes', async () => {
  const original = console.error;
  const errors = [];
  console.error = (...args) => { errors.push(args.join(' ')); };
  try {
    const usage = await mainE2(['bogus']);
    assert.equal(usage, E2_EXIT.usage);
    assert.match(errors.join('\n'), /unknown command/u);
    assert.match(errors.join('\n'), /usage:/u);

    errors.length = 0;
    const out = join(tempDir('main-refused'), 'out');
    const refusal = await mainE2(['evolve', '--arm', 'B', '--snapshot', MANIFEST_E2, '--out', out]);
    assert.equal(refusal, E2_EXIT.refusal);
    assert.match(errors.join('\n'), /refused:/u);
    assert.match(errors.join('\n'), /pass --dry-run/u);
    assert.equal(existsSync(out), false);
  } finally {
    console.error = original;
  }
});

// ------------------------------------------------------------------------ E3 ----

test('E3 accept propagates a delegated path refusal and refuses a workspace it cannot digest', async () => {
  const base = tempDir('e3-accept');
  const occupied = join(base, 'occupied');
  mkdirSync(occupied, { recursive: true });
  writeFileSync(join(occupied, 'keep.txt'), 'keep');
  await assert.rejects(
    () => acceptE3Workspace({ workspace: join(base, 'missing-ws'), task: 'T06', out: occupied }),
    (error) => error instanceof E3UsageError
      && /accept failed before any acceptance evidence was produced/u.test(error.message)
      && /empty or absent/u.test(error.message),
  );
  assert.equal(readFileSync(join(occupied, 'keep.txt'), 'utf8'), 'keep');
  assert.equal(existsSync(join(occupied, 'e3-acceptance.json')), false);

  const out = join(base, 'out-digest');
  await assert.rejects(
    () => acceptE3Workspace({ workspace: join(base, 'absent-ws'), task: 'T06', out }),
    (error) => error instanceof E3RefusalError && /could not be digested/u.test(error.message),
  );
  assert.equal(existsSync(join(out, 'e2-acceptance.json')), true);
  assert.equal(existsSync(join(out, 'e3-acceptance.json')), false);
});

test('E3 main plans and prepares a control cell through the frozen snapshot', async () => {
  const base = tempDir('e3-main');
  const planOut = join(base, 'plan');
  const planned = await mainE3(['plan', '--snapshot', MANIFEST_E3, '--out', planOut]);
  assert.equal(planned.exitCode, E3_EXIT.ok);
  assert.match(planned.lines[0], /stage2 E3 plan: 24 cells/u);
  assert.ok(planned.lines.some((line) => line.startsWith('plan written: ')));
  const written = JSON.parse(readFileSync(join(planOut, 'e3-plan.json'), 'utf8'));
  assert.equal(written.cells.length, 24);

  const prepOut = join(base, 'prepare');
  const prepared = await mainE3([
    'prepare', '--cell', 'stage2-E3-E-T06-1', '--snapshot', MANIFEST_E3, '--out', prepOut,
  ]);
  assert.equal(prepared.exitCode, E3_EXIT.ok, prepared.lines.join('\n'));
  assert.equal(prepared.record.kind, 'stage2-e3-prepare');
  assert.equal(prepared.record.status, 'prepared');
  assert.equal(prepared.record.cell.cellId, 'stage2-E3-E-T06-1');
  assert.equal(prepared.record.ablation.applied, false);
  assert.equal(prepared.record.difference.differs, false);
  assert.equal(prepared.record.linkedModules.length, 4);
  assert.equal(existsSync(prepared.preparePath), true);
  assert.ok(prepared.lines.includes('prepared stage2-E3-E-T06-1 (prepared)'));
  assert.ok(prepared.lines.includes('record: ' + prepared.preparePath));
});
