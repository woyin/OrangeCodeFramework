import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ACCEPTANCE_FILE,
  DEFAULT_DOCKER_IMAGE,
  E1Error,
  EXIT,
  HIDDEN_SCRIPT,
  PREPARE_FILE,
  RefusalError,
  RUN_REFUSAL_FILE,
  UsageError,
  acceptWorkspace,
  composeAcceptance,
  decideVerdict,
  exitCodeFor,
  hiddenCoverage,
  hiddenTaskIds,
  main,
  parseCli,
  prepareWorkspace,
  resolveE1Task,
  runRefusal,
  selectTaskChecks,
} from '../../benchmarks/analysis/stage2-e1.mjs';

// Exercises the real Stage-2 E1 scaffolding: the repository's own scaffolder, the frozen proposal
// and task set, the frozen evaluator coverage rules and the refusal paths. Docker and the paid
// Stage-2 runner are never required here; one acceptance path is driven through an injected
// toolchain so the refusal is proven without starting anything.
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const scratchDir = join(repoRoot, '.ocf');
const cli = join(repoRoot, 'benchmarks/analysis/stage2-e1.mjs');
const tempRoot = { path: null };
const prepared = { task: 'T01', out: null, workspace: null, record: null };

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const json = (value) => JSON.stringify(value, null, 2) + '\n';

function scratch(label) {
  mkdirSync(scratchDir, { recursive: true });
  return mkdtempSync(join(tempRoot.path, label + '-'));
}

/** Digest of the copies the scaffolder actually makes, so no test can mutate the inputs it reads. */
function templateDigest() {
  const derived = new Set(['node_modules', '.ocf', 'coverage', 'dist']);
  const files = [];
  const walk = (directory, prefix) => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0)) {
      if (derived.has(entry.name) || entry.isSymbolicLink()) continue;
      const path = prefix === '' ? entry.name : prefix + '/' + entry.name;
      if (entry.isDirectory()) walk(join(directory, entry.name), path);
      else files.push(path + '\u0000' + sha256(readFileSync(join(directory, entry.name))));
    }
  };
  walk(join(repoRoot, 'packages/create-ocf/templates'), '');
  return sha256(files.join('\n'));
}

function invoke(args, options = {}) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: repoRoot, encoding: 'utf8', timeout: 120000, ...options,
  });
  if (result.error) throw result.error;
  return result;
}

function fakeToolchain(overrides = {}) {
  const commands = [];
  return {
    commands,
    probe: overrides.probe ?? (async () => ({ available: true, version: 'test' })),
    run: overrides.run ?? (async (command) => {
      commands.push(command);
      return { code: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false };
    }),
  };
}

before(async () => {
  mkdirSync(scratchDir, { recursive: true });
  tempRoot.path = mkdtempSync(join(scratchDir, 'stage2-e1-test-'));
  prepared.out = join(tempRoot.path, 'prepare');
  const result = await prepareWorkspace({ task: prepared.task, out: prepared.out });
  prepared.workspace = result.workspaceDir;
  prepared.record = result.record;
});

after(() => {
  if (tempRoot.path) rmSync(tempRoot.path, { recursive: true, force: true });
});

// ----------------------------------------------------------------- prepare ----

test('prepare generates a deterministic fresh full workspace', () => {
  const second = join(tempRoot.path, 'prepare-again');
  const templatesBefore = templateDigest();
  const rerun = invoke(['prepare', '--task', 'T01', '--out', second, '--json']);
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.equal(templateDigest(), templatesBefore, 'prepare must not rewrite the scaffolder templates');

  const again = JSON.parse(readFileSync(join(second, PREPARE_FILE), 'utf8'));
  assert.deepEqual(again, prepared.record, 'two prepares of the same task must record identical bytes');
  assert.equal(again.workspace.treeHash, prepared.record.workspace.treeHash);
  assert.match(again.workspace.treeHash, /^[0-9a-f]{64}$/u);

  const record = prepared.record;
  assert.equal(record.kind, 'stage2-e1-prepare');
  assert.equal(record.task.id, 'T01');
  assert.equal(record.task.phase, 'greenfield');
  assert.equal(record.stack, 'full');
  assert.deepEqual(record.config, {
    schemaVersion: '1.0', stack: 'full', openapi: 'api/openapi.json', frontend: 'frontend', backend: 'backend',
  });
  assert.deepEqual(record.cost, { usd: 0, modelCalls: 0, providerCalls: 0 });

  // The E1 subflow set and the frozen inputs come from the repository, never from a literal here.
  assert.deepEqual(record.e1.taskIds, ['T01', 'T02', 'T03', 'T04']);
  assert.match(record.proposal.sha256, /^[0-9a-f]{64}$/u);
  assert.match(record.taskSet.sha256, /^[0-9a-f]{64}$/u);
  assert.equal(record.taskSet.path, 'benchmark/tasks.json');
  assert.ok(record.taskSet.taskIds.includes('T01') && record.taskSet.taskIds.includes('T20'),
    'the frozen task set ids are pinned beside the proposal');
  assert.deepEqual(record.task.regressionIds, ['CMS-02', 'CMS-04', 'CMS-14']);

  // Every recorded path belongs to the generated tree and no derived directory is hashed.
  assert.ok(record.workspace.fileCount > 30, 'a full stack workspace has more than a handful of files');
  assert.equal(record.workspace.fileCount, record.files.length);
  assert.equal(record.workspace.totalBytes, record.files.reduce((total, file) => total + file.bytes, 0));
  const paths = record.files.map((file) => file.path);
  assert.deepEqual(paths, paths.slice().sort(), 'the file list is ordered by path');
  assert.ok(paths.includes('ocf.config.json'));
  assert.ok(paths.includes('backend/cmd/server/main.go'));
  assert.ok(paths.includes('frontend/src/app/App.vue'));
  for (const path of paths) {
    for (const excluded of record.workspace.hashExcluded) {
      assert.ok(!path.split('/').includes(excluded), path + ' must not be hashed');
    }
    assert.ok(existsSync(join(prepared.workspace, path)), path + ' must exist in the prepared workspace');
  }
  assert.equal(existsSync(join(prepared.workspace, '.ocf')), false, 'the scaffolder must not copy .ocf');

  const capabilityIds = record.capabilities.map(({ id }) => id);
  assert.deepEqual(capabilityIds, capabilityIds.slice().sort());
  for (const capability of record.capabilities) {
    for (const evidence of capability.evidence) {
      assert.ok(paths.includes(evidence), capability.id + ' cites missing evidence ' + evidence);
    }
  }
  for (const expected of ['stack:full', 'contract:openapi', 'backend:postgres', 'backend:sqlc', 'frontend:vue']) {
    assert.ok(capabilityIds.includes(expected), 'missing capability ' + expected);
  }
});

test('prepare refuses task ids outside the frozen E1 subflows', async () => {
  for (const task of ['T05', 'T06', 'T09', 'T15', 't01', 'T1', 'T01x', 'full-build', '']) {
    const out = join(tempRoot.path, 'reject-' + (task === '' ? 'empty' : task));
    await assert.rejects(
      () => prepareWorkspace({ task, out }),
      (error) => error instanceof UsageError
        && error.exitCode === EXIT.usage
        && /frozen E1 greenfield subflows/iu.test(error.message),
      'task ' + JSON.stringify(task) + ' must be refused',
    );
    assert.equal(existsSync(out), false, 'a refused prepare writes nothing');
  }
  // The same refusal is an argument error at the CLI boundary, not a partial workspace.
  const refused = invoke(['prepare', '--task', 'T09', '--out', join(tempRoot.path, 'cli-reject')]);
  assert.equal(refused.status, EXIT.usage);
  assert.match(refused.stderr, /frozen E1 greenfield subflows/u);
});

test('prepare keeps every output inside .ocf in this repository', async () => {
  for (const out of ['docs/e1', 'benchmarks/e1', '.', '.ocf', 'scripts']) {
    await assert.rejects(
      () => prepareWorkspace({ task: 'T01', out }),
      (error) => error instanceof UsageError && /\.ocf/iu.test(error.message),
      JSON.stringify(out) + ' must be refused as a scratch location',
    );
  }
});

// ---------------------------------------------------------------- coverage ----

test('hidden coverage marks tasks without frozen assertions as not_covered', () => {
  assert.deepEqual(hiddenTaskIds(), ['T06', 'T08', 'T15']);

  const missing = hiddenCoverage('T01');
  assert.equal(missing.covered, false);
  assert.match(missing.reason, /pilot-hidden\.mjs/u);
  assert.match(missing.reason, /T06, T08, T15/u);
  assert.equal(hiddenCoverage('T08').covered, true);

  // A hidden mapping that names a task the frozen task set does not declare is drift, not coverage.
  assert.throws(() => hiddenCoverage('T08', { taskIds: ['T01', 'T08'] }), (error) => error instanceof RefusalError
    && /does not declare: T06, T15/u.test(error.message));

  const passing = { status: 'pass', counts: { checks: 3, passed: 3, failed: 0 }, uncoveredGroups: [], results: [] };
  const notCovered = decideVerdict({ public: passing, hidden: missing, task: 'T01' });
  assert.equal(notCovered.status, 'not_covered');
  assert.ok(notCovered.uncovered.length > 0);
  assert.equal(exitCodeFor(notCovered.status), EXIT.notCovered);

  // A known public failure is reported as a failure even when other evidence is missing.
  const failing = { ...passing, status: 'fail', counts: { checks: 3, passed: 2, failed: 1 } };
  assert.equal(decideVerdict({ public: failing, hidden: missing, task: 'T01' }).status, 'fail');

  const covered = { covered: true, status: 'pass', counts: { checks: 2, passed: 2, failed: 0 }, results: [] };
  assert.equal(decideVerdict({ public: passing, hidden: covered, task: 'T08' }).status, 'pass');
  assert.equal(decideVerdict({
    public: passing, hidden: { ...covered, status: 'fail', counts: { checks: 2, passed: 1, failed: 1 } }, task: 'T08',
  }).status, 'fail');
  assert.equal(exitCodeFor('pass'), EXIT.ok);
  assert.equal(exitCodeFor('fail'), EXIT.gate);
  assert.equal(exitCodeFor('refused'), EXIT.refusal);
});

test('public acceptance keeps the task groups and reports groups the suite does not hold', () => {
  const report = {
    status: 'fail',
    passed: 2,
    failed: 1,
    checks: [
      { id: 'CMS-02.01', name: 'login', status: 'pass' },
      { id: 'CMS-04.01', name: 'anonymous console', status: 'fail', detail: 'expected 401, got 200' },
      { id: 'CMS-15.01', name: 'unrelated', status: 'pass' },
    ],
  };
  const selected = selectTaskChecks(report, ['CMS-04', 'CMS-14']);
  assert.deepEqual(selected.results.map(({ id }) => id), ['CMS-04.01']);
  assert.deepEqual(selected.uncoveredGroups, ['CMS-14']);
  assert.equal(selected.counts.failed, 1);
  assert.equal(selected.status, 'fail');
  assert.equal(selected.suite.checks, 3);

  const subset = selectTaskChecks(report, ['CMS-02']);
  assert.equal(subset.status, 'pass');
  assert.deepEqual(subset.uncoveredGroups, []);

  const absent = selectTaskChecks({ checks: [] }, ['CMS-02', 'CMS-04']);
  assert.deepEqual(absent.uncoveredGroups, ['CMS-02', 'CMS-04']);
  assert.equal(absent.counts.checks, 0);
});

// -------------------------------------------------------------- acceptance ----

test('accept refuses a missing tool before starting any process', () => {
  const out = join(tempRoot.path, 'accept-missing-tool');
  const toolchain = fakeToolchain({
    probe: async () => ({ available: false, version: null, detail: 'not installed' }),
  });
  return acceptWorkspace({ workspace: prepared.workspace, task: 'T01', out, toolchain }).then((result) => {
    assert.equal(result.record.status, 'refused');
    assert.equal(result.exitCode, EXIT.refusal);
    assert.match(result.record.refusal.message, /docker, go/u);
    assert.deepEqual(result.record.refusal.details.missing, ['docker', 'go']);
    assert.deepEqual(toolchain.commands, [], 'a missing tool must not start docker, go or git');

    // The workspace digest and the coverage verdict are still recorded, so the refusal is auditable.
    assert.equal(result.record.workspace.treeHash, prepared.record.workspace.treeHash);
    assert.equal(result.record.hidden.covered, false);
    assert.equal(result.record.hidden.status, 'not_covered');
    assert.equal(result.record.public, null);
    assert.deepEqual(result.record.cost, { usd: 0, modelCalls: 0, providerCalls: 0 });
    assert.equal(result.record.formal, false);
    assert.equal(result.record.independentReview, 'not_performed');
    assert.equal(result.record.environment.image, DEFAULT_DOCKER_IMAGE);

    const written = JSON.parse(readFileSync(join(out, ACCEPTANCE_FILE), 'utf8'));
    assert.deepEqual(written, result.record);
  });
});

test('accept refuses a workspace without a backend or outside the scratch area', async () => {
  const empty = join(tempRoot.path, 'empty-workspace');
  mkdirSync(empty, { recursive: true });
  const refusal = await acceptWorkspace({
    workspace: empty, task: 'T01', out: join(tempRoot.path, 'accept-empty'), toolchain: fakeToolchain(),
  });
  assert.equal(refusal.record.status, 'refused');
  assert.equal(refusal.exitCode, EXIT.refusal);
  assert.match(refusal.record.refusal.message, /no backend directory/u);
  assert.deepEqual(refusal.record.evidence, {});

  await assert.rejects(
    () => acceptWorkspace({ workspace: 'docs', task: 'T01', out: join(tempRoot.path, 'accept-docs'), toolchain: fakeToolchain() }),
    (error) => error instanceof UsageError && /\.ocf/iu.test(error.message),
  );
  await assert.rejects(
    () => acceptWorkspace({ workspace: prepared.workspace, task: 'T15', out: join(tempRoot.path, 'accept-t15'), toolchain: fakeToolchain() }),
    (error) => error instanceof UsageError && /frozen E1 greenfield subflows/iu.test(error.message),
  );
  // An evidence directory that already holds bytes is never mixed with a new run.
  await assert.rejects(
    () => acceptWorkspace({ workspace: prepared.workspace, task: 'T01', out: prepared.out, toolchain: fakeToolchain() }),
    (error) => error instanceof UsageError && /empty or absent/u.test(error.message),
  );
});

test('composeAcceptance records the workspace digest, commits and per-item results', () => {
  const info = resolveE1Task('T01');
  const base = {
    task: info.task,
    e1: info.e1,
    proposal: info.proposal,
    taskSet: info.taskSet,
    workspace: {
      treeHash: prepared.record.workspace.treeHash,
      fileCount: prepared.record.workspace.fileCount,
      totalBytes: prepared.record.workspace.totalBytes,
      excluded: prepared.record.workspace.hashExcluded,
      commit: 'a'.repeat(40),
    },
    source: {
      repository: { commit: 'b'.repeat(40), dirty: false, reason: null },
      workspace: { commit: 'a'.repeat(40), dirty: false, reason: null },
    },
    environment: { image: DEFAULT_DOCKER_IMAGE },
    public: {
      suite: { script: 'benchmarks/evaluator/cms-suite.mjs', checks: 3, passed: 3, failed: 0, status: 'pass' },
      groups: ['CMS-02'],
      uncoveredGroups: [],
      counts: { checks: 3, passed: 3, failed: 0 },
      status: 'pass',
      results: [{ id: 'CMS-02.01', name: 'login', status: 'pass' }],
    },
    hidden: { covered: false, status: 'not_covered', task: 'T01', reason: HIDDEN_SCRIPT + ' covers T06 only', results: [] },
    startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: '2026-01-01T00:01:00.000Z',
    evidence: { 'public-checks.json': 'public-checks.json' },
  };
  const record = composeAcceptance(base);
  assert.equal(record.kind, 'stage2-e1-acceptance');
  assert.equal(record.status, 'not_covered');
  assert.equal(record.workspace.treeHash, prepared.record.workspace.treeHash);
  assert.equal(record.workspace.commit, 'a'.repeat(40));
  assert.equal(record.source.repository.commit, 'b'.repeat(40));
  assert.deepEqual(record.public.results, base.public.results);
  assert.deepEqual(record.cost, { usd: 0, modelCalls: 0, providerCalls: 0 });

  const failed = composeAcceptance({ ...base, public: { ...base.public, status: 'fail', counts: { checks: 3, passed: 2, failed: 1 } } });
  assert.equal(failed.status, 'fail');
  const refused = composeAcceptance({ ...base, refusal: new RefusalError('docker is unavailable') });
  assert.equal(refused.status, 'refused');
  assert.equal(refused.reason, 'docker is unavailable');
  const broken = composeAcceptance({ ...base, failure: new E1Error('the backend does not build') });
  assert.equal(broken.status, 'fail');
  assert.match(broken.reason, /does not build/u);
});

// ---------------------------------------------------------------- zero cost ----

test('run refuses every model call and never executes the provider module', async () => {
  const out = join(tempRoot.path, 'run-refusal');
  const marker = join(tempRoot.path, 'provider-imported.txt');
  const provider = join(tempRoot.path, 'provider.mjs');
  writeFileSync(provider, [
    "import { writeFileSync } from 'node:fs';",
    'writeFileSync(' + JSON.stringify(marker) + ", 'imported');",
    'export async function run() { return "ok"; }',
    '',
  ].join('\n'));

  const exitCode = await main(['run', '--task', 'T01', '--provider-module', provider, '--out', out]);
  assert.equal(exitCode, EXIT.refusal);
  assert.equal(existsSync(marker), false, 'the provider module must never be imported or executed');

  const record = JSON.parse(readFileSync(join(out, RUN_REFUSAL_FILE), 'utf8'));
  assert.equal(record.status, 'refused');
  assert.equal(record.task, 'T01');
  assert.equal(record.provider.imported, false);
  assert.equal(record.provider.executed, false);
  assert.deepEqual(record.provider.entryPoints, ['run']);
  assert.match(record.provider.sha256, /^[0-9a-f]{64}$/u);
  assert.deepEqual(record.cost, { usd: 0, modelCalls: 0, providerCalls: 0 });
  assert.match(record.reason, /never invokes a model/u);
});

test('run rejects a provider module that declares no entry point, then still refuses', () => {
  const shape = join(tempRoot.path, 'provider-shape.mjs');
  writeFileSync(shape, "export const VERSION = '1.0';\n");
  assert.throws(() => runRefusal({ providerModule: shape }), (error) => error instanceof UsageError
    && /no provider entry point/u.test(error.message));

  const plain = invoke(['run']);
  assert.equal(plain.status, EXIT.refusal);
  assert.match(plain.stderr, /refused:/u);
});

// ---------------------------------------------------------------------- cli ----

test('the CLI rejects unknown commands, unknown flags and missing arguments', () => {
  assert.throws(() => parseCli(['deploy']), (error) => error instanceof UsageError && /unknown command/u.test(error.message));
  assert.throws(() => parseCli([]), (error) => error instanceof UsageError && /exactly one command/u.test(error.message));
  assert.throws(() => parseCli(['prepare', '--task', 'T01', '--out', '.ocf/x', '--provider-module', 'p.mjs']),
    (error) => error instanceof UsageError && /does not accept --provider-module/u.test(error.message));
  assert.throws(() => parseCli(['accept', '--workspace', '.ocf/w', '--task', 'T01']),
    (error) => error instanceof UsageError && /requires --out/u.test(error.message));
  assert.throws(() => parseCli(['accept', '--workspace', '.ocf/w', '--task', 'T01', '--out', '.ocf/o', '--build-timeout-ms', '0']),
    (error) => error instanceof UsageError && /positive integer/u.test(error.message));

  const usage = invoke(['prepare']);
  assert.equal(usage.status, EXIT.usage);
  assert.match(usage.stderr, /usage:/u);
});
