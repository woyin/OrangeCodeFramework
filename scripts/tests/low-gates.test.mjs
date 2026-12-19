import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DRAFT_FILE_NAME,
  DRAFT_STATUS,
  main as qualifyMain,
  validateDraft,
  verifySignature,
} from '../../benchmarks/analysis/stage2-qualify.mjs';
import {
  assertProposalShape,
  discoverProposalPath,
  hashTree,
  main as planMain,
  planCells,
  planExperiments,
  readProviderFreeze,
  readTaskSet,
  resolveFrozenPath,
  validateStage2Plan,
} from '../../benchmarks/analysis/stage2-plan.mjs';
import {
  BUDGET_APPROVAL_KIND,
  QUALIFICATION_KIND,
  RECORDS_SCHEMA_VERSION,
  main as recordsMain,
  readRecordFile,
  validateBudgetApproval,
  validateProviderFreeze,
  validateQualification,
} from '../../benchmarks/analysis/stage2-records.mjs';
import {
  describeResult,
  executeStage2Plan,
  gateBudgetApproval,
  gateIndependentQualification,
  gateTrustedProvider,
  loadTrustedProvider,
  runDescriptorForCell,
  runIdForCell,
  selectPlanCell,
} from '../../benchmarks/analysis/stage2-run.mjs';

// Low-gate additions for the four Stage-2 analysis modules. Every case here exercises a refusal path,
// a budget or provider boundary, or a command-line branch that the module's own suite leaves open, and
// every fixture is built from exported constants and temporary files, so no implementation detail is
// copied and nothing depends on a local cache.

const repo = fileURLToPath(new URL('../../', import.meta.url));
const hex = (character) => character.repeat(64);
const commit = 'c'.repeat(40);
const sha = (text) => createHash('sha256').update(text).digest('hex');
const json = (value) => JSON.stringify(value, null, 2) + '\n';
const rel = (path) => relative(repo, path).split(sep).join('/');

function scratch(t, label) {
  const root = join(repo, '.ocf');
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, label));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const clone = (value) => JSON.parse(JSON.stringify(value));

// --- stage2-records ---------------------------------------------------------------------------

function qualificationRecord(overrides = {}) {
  return {
    schemaVersion: RECORDS_SCHEMA_VERSION,
    kind: QUALIFICATION_KIND,
    formal: true,
    independentReview: { signed: true, signedBy: 'reviewer-1', role: 'independent', signedAt: '2026-12-13T00:00:00.000Z' },
    arms: ['B', 'E'],
    citations: {
      d2Manifest: { path: 'snapshots/cms/manifest.json', sha256: hex('a') },
      acceptance: [
        { arm: 'B', path: '.ocf/review-B.json', sha256: hex('b') },
        { arm: 'E', path: '.ocf/review-E.json', sha256: hex('c') },
      ],
    },
    ...overrides,
  };
}

function approvalRecord(overrides = {}) {
  return {
    schemaVersion: RECORDS_SCHEMA_VERSION,
    kind: BUDGET_APPROVAL_KIND,
    approved: true,
    approvedBy: 'owner-1',
    approvedAt: '2026-12-13T00:00:00.000Z',
    planId: hex('f'),
    limits: { tokenCeilingTotal: 10, toolCallCeilingTotal: 5, wallSecondsTotal: 60, usdCeiling: 5 },
    ...overrides,
  };
}

function freezeRecord(overrides = {}) {
  return {
    schemaVersion: RECORDS_SCHEMA_VERSION,
    kind: 'stage2-provider-freeze',
    frozen: true,
    provider: {
      id: 'provider-a',
      model: 'model-a',
      pricing: { inputPerMillionTokensUsd: 1, outputPerMillionTokensUsd: 2 },
    },
    ...overrides,
  };
}

function assertRefused(result, pattern) {
  assert.equal(result.ok, false, 'record must be refused: ' + JSON.stringify(result));
  assert.equal(result.values, null);
  assert.ok(result.problems.some((problem) => pattern.test(problem)),
    'expected ' + pattern + ' in ' + JSON.stringify(result.problems, null, 2));
}

test('records: qualifications, approvals and freezes are refused on their remaining fields', async (t) => {
  const cases = [
    ['qualification not an object', () => validateQualification(null), /must be a JSON object/],
    ['blank notes', () => validateQualification(qualificationRecord({ notes: '  ' })), /notes must be a non-empty string when present/],
    ['blank role', () => {
      const record = qualificationRecord();
      record.independentReview.role = ' ';
      return validateQualification(record);
    }, /independentReview\.role must be a non-empty string when present/],
    ['unparsable signedAt', () => {
      const record = qualificationRecord();
      record.independentReview.signedAt = 'yesterday';
      return validateQualification(record);
    }, /independentReview\.signedAt must be an ISO timestamp/],
    ['acceptance entry is not an object', () => {
      const record = qualificationRecord();
      record.citations.acceptance[0] = 'B';
      return validateQualification(record);
    }, /citations\.acceptance\[0\] must be an object with arm, path and sha256/],
    ['acceptance path missing', () => {
      const record = qualificationRecord();
      delete record.citations.acceptance[0].path;
      return validateQualification(record);
    }, /citations\.acceptance\[0\]\.path must name the acceptance record/],
    ['acceptance arm missing', () => {
      const record = qualificationRecord();
      delete record.citations.acceptance[0].arm;
      return validateQualification(record);
    }, /citations\.acceptance\[0\]\.arm must name the arm whose acceptance record is cited/],
    ['manifest path missing', () => {
      const record = qualificationRecord();
      delete record.citations.d2Manifest.path;
      return validateQualification(record);
    }, /citations\.d2Manifest\.path must name the D2 manifest/],
    ['undocumented citation key', () => {
      const record = qualificationRecord();
      record.citations.snapshot = {};
      return validateQualification(record);
    }, /citations has keys this validator does not verify: snapshot/],
    ['undocumented acceptance key', () => {
      const record = qualificationRecord();
      record.citations.acceptance[1].note = 'x';
      return validateQualification(record);
    }, /citations\.acceptance\[1\] has keys this validator does not verify: note/],
    ['approval not an object', () => validateBudgetApproval([]), /must be a JSON object/],
    ['unparsable approvedAt', () => validateBudgetApproval(approvalRecord({ approvedAt: 'soon' })), /approvedAt must be an ISO timestamp/],
    ['blank approval notes', () => validateBudgetApproval(approvalRecord({ notes: ' ' })), /notes must be a non-empty string when present/],
    ['undocumented approval key', () => validateBudgetApproval(approvalRecord({ ticket: 'T-1' })), /budget approval record has keys this validator does not verify: ticket/],
    ['freeze not an object', () => validateProviderFreeze('frozen'), /must be a JSON object/],
    ['blank freeze notes', () => validateProviderFreeze(freezeRecord({ notes: '' })), /notes must be a non-empty string when present/],
    ['undocumented provider key', () => validateProviderFreeze(freezeRecord({
      provider: { id: 'provider-a', model: 'model-a', baseUrl: 'https://example.test',
        pricing: { inputPerMillionTokensUsd: 1, outputPerMillionTokensUsd: 2 } },
    })), /provider has keys this validator does not verify: baseUrl/],
    ['undocumented price key', () => validateProviderFreeze(freezeRecord({
      provider: { id: 'provider-a', model: 'model-a',
        pricing: { inputPerMillionTokensUsd: 1, outputPerMillionTokensUsd: 2, cachedPerMillionTokensUsd: 3 } },
    })), /provider\.pricing has keys this validator does not verify: cachedPerMillionTokensUsd/],
  ];
  for (const [label, run, pattern] of cases) {
    await t.test(label, () => assertRefused(run(), pattern));
  }
});

test('records: a record is only read from inside the workspace and only as valid JSON', (t) => {
  const dir = scratch(t, 'low-gates-records-');
  const malformed = join(dir, 'broken.json');
  writeFileSync(malformed, '{ not json');

  const failures = [
    [() => readRecordFile(repo, join(repo, '..', 'outside-record.json'), 'record'), /must stay inside the workspace/],
    [() => readRecordFile(repo, '.', 'record'), /must stay inside the workspace/],
    [() => readRecordFile(repo, join(repo, 'does-not-exist.json'), 'record'), /record does not exist/],
    [() => readRecordFile(repo, '.ocf', 'record'), /must be a regular file/],
    [() => readRecordFile(repo, malformed, 'record'), /is not valid JSON/],
  ];
  for (const [run, pattern] of failures) {
    assert.throws(run, (error) => {
      assert.equal(error.name, 'Stage2RecordError');
      assert.equal(error.exitCode, 2);
      assert.match(error.message, pattern);
      return true;
    });
  }
});

test('records: the CLI prints JSON and trims a caller-supplied arm list', (t) => {
  const dir = scratch(t, 'low-gates-records-cli-');
  const recordPath = join(dir, 'qualification.json');
  writeFileSync(recordPath, json(qualificationRecord()));
  const accepted = recordsMain(['--kind', 'qualify', '--record', rel(recordPath),
    '--required-arms', ' B , E ', '--manifest-sha256', hex('a'), '--json'], { root: repo });
  assert.equal(accepted.exitCode, 0, accepted.lines.join('\n'));
  assert.equal(accepted.validation.ok, true);
  assert.equal(accepted.planId, null);
  const printed = JSON.parse(accepted.lines[accepted.lines.length - 1]);
  assert.equal(printed.kind, QUALIFICATION_KIND);
  assert.equal(printed.ok, true);

  const planPath = join(dir, 'plan.json');
  writeFileSync(planPath, json({ planId: hex('f'), budget: { tokenCeilingTotal: 10, toolCallCeilingTotal: 5, wallSecondsTotal: 60 } }));
  const approvalPath = join(dir, 'approval.json');
  writeFileSync(approvalPath, json(approvalRecord()));
  const budget = recordsMain(['--kind', 'budget', '--record', rel(approvalPath), '--plan', rel(planPath)], { root: repo });
  assert.equal(budget.exitCode, 0, budget.lines.join('\n'));
  assert.match(budget.lines[0], /^approved .*: plan f{64}, approved by owner-1$/);
  assert.equal(budget.planId, hex('f'));

  writeFileSync(recordPath, '{ not json');
  const broken = recordsMain(['--kind', 'qualify', '--record', rel(recordPath)], { root: repo });
  assert.equal(broken.exitCode, 2);
  assert.match(broken.lines[0], /^usage error: qualify record at .* is not valid JSON/);

  const outsideRecord = recordsMain(['--kind', 'qualify', '--record', join(repo, '..', 'outside.json')], { root: repo });
  assert.equal(outsideRecord.exitCode, 2);
  assert.match(outsideRecord.lines[0], /must stay inside the workspace/);
});

// --- stage2-qualify ---------------------------------------------------------------------------

function draftRecord(overrides = {}) {
  return {
    schemaVersion: RECORDS_SCHEMA_VERSION,
    kind: QUALIFICATION_KIND,
    draft: true,
    formal: false,
    status: DRAFT_STATUS,
    arms: ['B', 'E'],
    independentReview: { signed: false, reviewer: null },
    citations: {
      d2Manifest: { path: 'snapshots/cms/manifest.json', sha256: hex('1') },
      acceptance: [
        { arm: 'B', path: '.ocf/acceptance-B.json', sha256: hex('2') },
        { arm: 'E', path: '.ocf/acceptance-E.json', sha256: hex('3') },
      ],
    },
    coverage: {
      arms: ['B', 'E'],
      snapshot: {
        path: 'snapshots/cms/manifest.json', sha256: hex('1'), selfSha256: hex('4'),
        sourceCommit: commit, sourceRef: 'refs/heads/main',
      },
      evidence: ['B', 'E'].map((arm) => ({
        arm,
        acceptancePath: '.ocf/acceptance-' + arm + '.json',
        evaluatorCommit: commit,
        evaluatorDirty: false,
        evaluatorFingerprint: hex('5'),
        packageArchive: 'arm-' + arm + '.tar',
        packageSha256: hex('6'),
        packageContentSha256: hex('7'),
      })),
    },
    ...overrides,
  };
}

function assertDraftRefused(draft, pattern) {
  const result = validateDraft(draft);
  assert.equal(result.ok, false, 'draft must be refused');
  assert.equal(result.values, null);
  assert.ok(result.problems.some((problem) => pattern.test(problem)),
    'expected ' + pattern + ' in ' + JSON.stringify(result.problems, null, 2));
}

test('qualify: a draft is refused on every field that would make it a signature', async (t) => {
  const cases = [
    ['not an object', () => null, /qualification draft must be a JSON object/],
    ['schemaVersion drift', () => draftRecord({ schemaVersion: '0.1' }), /schemaVersion is "0.1"/],
    ['kind drift', () => draftRecord({ kind: BUDGET_APPROVAL_KIND }), /kind is "stage2-budget-approval"/],
    ['no draft marker', () => draftRecord({ draft: undefined }), /a qualification draft carries draft: true/],
    ['formal true', () => draftRecord({ formal: true }), /a draft is never formal/],
    ['wrong status', () => draftRecord({ status: 'signed' }), /status is "signed"/],
    ['no arms', () => draftRecord({ arms: [] }), /arms must list the arms this draft covers/],
    ['arms missing coverage', () => draftRecord({ arms: ['B'] }), /arms cover no qualification for arm\(s\) E/],
    ['no independentReview', () => draftRecord({ independentReview: undefined }), /independentReview must be a JSON object/],
    ['signed true', () => draftRecord({ independentReview: { signed: true, reviewer: null } }), /a draft states signed: false/],
    ['reviewer named', () => draftRecord({ independentReview: { signed: false, reviewer: 'someone' } }), /a draft names no reviewer/],
    ['reviewer key missing', () => draftRecord({ independentReview: { signed: false } }), /independentReview\.reviewer is missing/],
    ['signedBy recorded', () => draftRecord({ independentReview: { signed: false, reviewer: null, signedBy: 'someone' } }), /a draft records no sign-off/],
    ['selfProduced recorded', () => draftRecord({ independentReview: { signed: false, reviewer: null, selfProduced: false } }), /a draft records no sign-off/],
    ['no citations', () => draftRecord({ citations: undefined }), /citations must be a JSON object/],
    ['no manifest citation', () => {
      const draft = draftRecord();
      delete draft.citations.d2Manifest;
      return draft;
    }, /citations\.d2Manifest must cite the D2 manifest path and sha256/],
    ['no acceptance citations', () => {
      const draft = draftRecord();
      draft.citations.acceptance = [];
      return draft;
    }, /citations\.acceptance must be a non-empty array/],
    ['repeated acceptance arm', () => {
      const draft = draftRecord();
      draft.citations.acceptance[1].arm = 'B';
      return draft;
    }, /repeats arm B; one acceptance hash per arm/],
    ['no coverage', () => draftRecord({ coverage: undefined }), /coverage must be a JSON object/],
    ['coverage arms do not match', () => {
      const draft = draftRecord();
      draft.coverage.arms = ['B'];
      return draft;
    }, /coverage\.arms \(B\) does not match arms \(B, E\)/],
    ['no snapshot', () => {
      const draft = draftRecord();
      delete draft.coverage.snapshot;
      return draft;
    }, /coverage\.snapshot must cite the D2 manifest/],
    ['short source commit', () => {
      const draft = draftRecord();
      draft.coverage.snapshot.sourceCommit = 'abc';
      return draft;
    }, /coverage\.snapshot\.sourceCommit must be the full git commit/],
    ['snapshot hash disagrees with the citation', () => {
      const draft = draftRecord();
      draft.coverage.snapshot.sha256 = hex('9');
      return draft;
    }, /coverage\.snapshot\.sha256 9{64} does not match citations\.d2Manifest\.sha256/],
    ['snapshot path disagrees with the citation', () => {
      const draft = draftRecord();
      draft.coverage.snapshot.path = 'snapshots/other/manifest.json';
      return draft;
    }, /coverage\.snapshot\.path snapshots\/other\/manifest\.json does not match/],
    ['no evidence', () => {
      const draft = draftRecord();
      draft.coverage.evidence = [];
      return draft;
    }, /coverage\.evidence must list the evaluator and package/],
    ['evidence entry is not an object', () => {
      const draft = draftRecord();
      draft.coverage.evidence[0] = 'B';
      return draft;
    }, /coverage\.evidence\[0\] must be an object describing one arm run/],
    ['evidence repeats an arm', () => {
      const draft = draftRecord();
      draft.coverage.evidence[1] = { ...draft.coverage.evidence[0] };
      return draft;
    }, /coverage\.evidence\[1\]\.arm repeats arm B/],
    ['evidence acceptance path differs from the citation', () => {
      const draft = draftRecord();
      draft.coverage.evidence[0].acceptancePath = '.ocf/other-B.json';
      return draft;
    }, /acceptancePath \.ocf\/other-B\.json is not the path cited for arm B/],
    ['evidence from a dirty evaluator', () => {
      const draft = draftRecord();
      draft.coverage.evidence[0].evaluatorDirty = true;
      return draft;
    }, /an arm accepted from an uncommitted evaluator cannot be qualified/],
    ['evidence cites a broken package hash', () => {
      const draft = draftRecord();
      draft.coverage.evidence[1].packageSha256 = 'short';
      return draft;
    }, /coverage\.evidence\[1\]\.packageSha256 must be the 64-character archive hash/],
    ['evidence cites two evaluators', () => {
      const draft = draftRecord();
      draft.coverage.evidence[1].evaluatorCommit = hex('e');
      return draft;
    }, /cites different evaluators across arms/],
    ['draft carries a sign-off', () => {
      const draft = draftRecord();
      draft.formal = true;
      draft.independentReview = { signed: true, reviewer: 'someone', signedAt: '2026-12-13T00:00:00.000Z' };
      return draft;
    }, /the draft carries a sign-off \(formal: true, independentReview\.signed: true/],
  ];
  for (const [label, build, pattern] of cases) {
    await t.test(label, () => assertDraftRefused(build(), pattern));
  }
});

test('qualify: a complete unsigned draft passes and its values are sorted', () => {
  const draft = draftRecord({ arms: ['E', 'B'] });
  draft.coverage.arms = ['B', 'E'];
  const result = validateDraft(draft);
  assert.equal(result.ok, true, JSON.stringify(result.problems, null, 2));
  assert.deepEqual(result.values.arms, ['B', 'E']);
  assert.deepEqual(result.values.citations.acceptance.map((entry) => entry.arm), ['B', 'E']);
  assert.deepEqual(result.values.snapshot, draft.coverage.snapshot);
});

test('qualify: a signature that does not bind the draft bytes is refused field by field', () => {
  const draft = draftRecord();
  const draftSha256 = sha(json(draft));
  const draftPath = '.ocf/out/' + DRAFT_FILE_NAME;
  const signature = (overrides = {}) => ({
    schemaVersion: RECORDS_SCHEMA_VERSION,
    kind: QUALIFICATION_KIND,
    formal: true,
    arms: ['B', 'E'],
    independentReview: { signed: true, reviewer: 'reviewer-1', signedAt: '2026-12-14T00:00:00.000Z' },
    draft: { path: draftPath, sha256: draftSha256 },
    citations: clone(draft.citations),
    ...overrides,
  });
  const verify = (signed) => verifySignature({ draft, draftSha256, draftPath, signed, signedPath: 'signed.json' });
  const accepted = verify(signature());
  assert.equal(accepted.ok, true, JSON.stringify(accepted.problems, null, 2));
  assert.equal(accepted.values.reviewer, 'reviewer-1');

  const cases = [
    ['not an object', null, /signed: signed\.json must be a JSON object/],
    ['wrong kind', signature({ kind: BUDGET_APPROVAL_KIND }), /signed: kind is "stage2-budget-approval"/],
    ['schemaVersion drift', signature({ schemaVersion: '0.9' }), /signed: schemaVersion is "0\.9"/],
    ['two different reviewers', signature({
      independentReview: { signed: true, reviewer: 'a', signedBy: 'b' },
    }), /name different reviewers/],
    ['unparsable signedAt', signature({
      independentReview: { signed: true, reviewer: 'a', signedAt: 'later' },
    }), /signed: independentReview\.signedAt must be an ISO timestamp/],
    ['self-produced evidence', signature({
      independentReview: { signed: true, reviewer: 'a', selfProduced: true },
    }), /signed: independentReview\.selfProduced is true/],
    ['draft path mismatch', signature({ draft: { path: 'elsewhere.json', sha256: draftSha256 } }),
      /but the verified draft is \.ocf\/out\/qualification-draft\.json/],
    ['no draft binding', signature({ draft: undefined }), /signed: draft must cite the draft path and its sha256/],
    ['no arms', signature({ arms: [] }), /signed: arms must list the arms this signature qualifies/],
    ['signature covers one arm', signature({ arms: ['B'] }), /cover no signature for draft arm\(s\) E/],
    ['citations add an arm', signature({
      citations: {
        d2Manifest: clone(draft.citations.d2Manifest),
        acceptance: clone(draft.citations.acceptance).concat([{ arm: 'E-no-context', path: 'x.json', sha256: hex('8') }]),
      },
    }), /citations add arm E-NO-CONTEXT/],
    ['acceptance path differs', signature({
      citations: {
        d2Manifest: clone(draft.citations.d2Manifest),
        acceptance: [{ arm: 'B', path: 'other-B.json', sha256: hex('2') }, clone(draft.citations.acceptance[1])],
      },
    }), /acceptance path for arm B is other-B\.json/],
  ];
  for (const [label, signed, pattern] of cases) {
    const result = verify(signed);
    assert.equal(result.ok, false, label + ' must be refused');
    assert.equal(result.values, null, label);
    assert.ok(result.problems.some((problem) => pattern.test(problem)),
      label + ': expected ' + pattern + ' in ' + JSON.stringify(result.problems, null, 2));
  }
});

test('qualify: the CLI separates usage errors from unreadable and unsealed inputs', (t) => {
  const dir = scratch(t, 'low-gates-qualify-');
  const unsealed = join(dir, 'manifest.json');
  writeFileSync(unsealed, json({ kind: 'not-a-sealed-snapshot' }));
  const malformed = join(dir, 'broken.json');
  writeFileSync(malformed, '{ nope');

  const usage = [
    [[], /a command is required: build or verify/],
    [['seal'], /unknown command seal; expected build or verify/],
    [['build'], /--acceptance <acceptance\.json> is required at least once/],
    [['build', '--acceptance', 'a.json'], /--manifest <D2 manifest> is required/],
    [['build', '--acceptance', 'a.json', '--manifest', 'm.json'], /--out <dir> is required/],
    [['build', '--nope'], /usage error/],
    [['verify'], /--draft <qualification-draft\.json> is required/],
    [['verify', '--draft', 'd.json'], /--signed <signed\.json> is required/],
  ];
  for (const [argv, pattern] of usage) {
    const outcome = qualifyMain(argv, { root: repo });
    assert.equal(outcome.exitCode, 2, argv.join(' ') + ': ' + outcome.lines.join('\n'));
    assert.match(outcome.lines[0], pattern, argv.join(' '));
  }

  const unreadable = [
    [['build', '--acceptance', rel(join(dir, 'absent-acceptance.json')), '--manifest', rel(unsealed), '--out', rel(dir)],
      /acceptance record does not exist/],
    [['build', '--acceptance', rel(malformed), '--manifest', rel(unsealed), '--out', rel(dir)], /is not valid JSON/],
    [['build', '--acceptance', rel(malformed), '--manifest', rel(join(dir, 'absent-manifest.json')), '--out', rel(dir)],
      /D2 manifest does not exist/],
    [['verify', '--draft', rel(join(dir, 'absent-draft.json')), '--signed', rel(malformed)], /qualification draft does not exist/],
  ];
  for (const [argv, pattern] of unreadable) {
    const outcome = qualifyMain(argv, { root: repo });
    assert.equal(outcome.exitCode, 2, argv.join(' ') + ': ' + outcome.lines.join('\n'));
    assert.match(outcome.lines.join('\n'), pattern, argv.join(' '));
  }

  const acceptance = join(dir, 'acceptance-B.json');
  writeFileSync(acceptance, json({ schemaVersion: '1.0', kind: 'ocf-cms-independent-acceptance', status: 'pass', arm: 'B' }));
  const refused = qualifyMain([
    'build', '--acceptance', rel(acceptance), '--manifest', rel(unsealed), '--out', rel(join(dir, 'out')),
  ], { root: repo });
  assert.equal(refused.exitCode, 3, refused.lines.join('\n'));
  assert.match(refused.lines[0], /^refusing to build a qualification draft: \d+ problem\(s\)$/);
  assert.match(refused.lines.join('\n'), /is not a sealed arm snapshot/);
  assert.match(refused.lines.join('\n'), /no acceptance record covers arm E/);
});

// --- stage2-plan ------------------------------------------------------------------------------

test('plan: frozen paths are refused instead of normalised', () => {
  const cases = [
    [undefined, /must be a non-empty string/],
    ['   ', /must be a non-empty string/],
    ['snapshots\\cms\\manifest.json', /must use POSIX separators/],
    ['/etc/manifest.json', /must be relative to the workspace/],
    ['snapshots//manifest.json', /must not contain empty, "\." or "\.\." segments/],
    ['snapshots/../manifest.json', /must not contain empty, "\." or "\.\." segments/],
    ['./snapshots/manifest.json', /must not contain empty, "\." or "\.\." segments/],
  ];
  for (const [input, pattern] of cases) {
    assert.throws(() => resolveFrozenPath(repo, input), (error) => {
      assert.match(error.message, pattern, String(input));
      return true;
    });
  }
  assert.equal(resolveFrozenPath(repo, 'benchmarks/evaluator'), join(repo, 'benchmarks', 'evaluator'));
});

test('plan: a frozen tree digest covers files and refuses a symlink', (t) => {
  const dir = scratch(t, 'low-gates-plan-tree-');
  mkdirSync(join(dir, 'nested'));
  writeFileSync(join(dir, 'nested', 'a.txt'), 'alpha');
  writeFileSync(join(dir, 'b.txt'), 'beta');
  const first = hashTree(dir);
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(hashTree(dir), first, 'the same bytes must hash to the same digest');
  writeFileSync(join(dir, 'b.txt'), 'gamma');
  assert.notEqual(hashTree(dir), first, 'a changed file must change the digest');

  try {
    symlinkSync(join(dir, 'b.txt'), join(dir, 'link.txt'));
  } catch {
    t.diagnostic('symlinks are unavailable on this platform; the symlink refusal is not exercised');
    return;
  }
  assert.throws(() => hashTree(dir), /contains a symlink: link\.txt/);
});

test('plan: the frozen task set beside the proposal must be a unique list of task ids', (t) => {
  const dir = scratch(t, 'low-gates-plan-tasks-');
  const proposalPath = join(dir, 'proposal.json');
  const tasksPath = join(dir, 'tasks.json');
  const relProposal = rel(proposalPath);
  const written = (value) => {
    writeFileSync(tasksPath, typeof value === 'string' ? value : json(value));
    return readTaskSet({ root: repo, proposalPath: relProposal });
  };

  assert.throws(() => readTaskSet({ root: repo, proposalPath: relProposal }), /the frozen task set is missing at/);
  writeFileSync(tasksPath, '{ nope');
  assert.throws(() => readTaskSet({ root: repo, proposalPath: relProposal }), /is not valid JSON/);
  assert.throws(() => written({ tasks: 'nope' }), /must be a JSON array of task records, or an object with a tasks array/);
  assert.throws(() => written([{ id: 'T01' }, { id: 'T01' }]), /declares the same task id twice/);
  assert.throws(() => written([{ id: 'T01' }, {}]), /task set record\[1\]\.id/);

  const accepted = written([{ id: 'T02' }, { id: 'T01' }]);
  assert.deepEqual(accepted.taskIds, ['T01', 'T02']);
  assert.equal(accepted.sha256, sha(readFileSync(tasksPath)));
  rmSync(proposalPath, { force: true });
});

test('plan: a proposal that drifts from the frozen protocol is refused', async (t) => {
  const proposal = JSON.parse(readFileSync(discoverProposalPath(repo), 'utf8'));
  const cases = [
    ['not an object', () => assertProposalShape(null), /Frozen proposal must be a JSON object/],
    ['control equals treatment', () => {
      const copy = clone(proposal);
      copy.primaryTreatment = copy.primaryControl;
      return assertProposalShape(copy);
    }, /primaryControl and primaryTreatment must differ/],
    ['primary arm not mandatory', () => {
      const copy = clone(proposal);
      copy.mandatoryQualificationArms = copy.mandatoryQualificationArms.filter((arm) => arm !== copy.primaryTreatment);
      return assertProposalShape(copy);
    }, /does not contain the primary arm/],
    ['no mandatory arms', () => {
      const copy = clone(proposal);
      copy.mandatoryQualificationArms = [];
      return assertProposalShape(copy);
    }, /mandatoryQualificationArms must be a non-empty array/],
    ['negative seed', () => {
      const copy = clone(proposal);
      copy.randomizationSeed = -1;
      return assertProposalShape(copy);
    }, /randomizationSeed must be a non-negative integer/],
    ['missing experiment block', () => {
      const copy = clone(proposal);
      delete copy.maintenance;
      return assertProposalShape(copy);
    }, /proposal maintenance must be an object/],
    ['no diagnostic subflows', () => {
      const copy = clone(proposal);
      copy.greenfield.diagnosticSubflows = [];
      return assertProposalShape(copy);
    }, /diagnosticSubflows must be a non-empty array/],
    ['protocol drift in repetitions', () => {
      const copy = clone(proposal);
      copy.maintenance.taskIds = copy.maintenance.taskIds.slice(0, 1);
      return assertProposalShape(copy);
    }, /Frozen proposal field maintenance\.taskIds length is 1 but the D3 Stage-2 protocol requires/],
    ['ablation arms omit the treatment', () => {
      const copy = clone(proposal);
      copy.contextAblation.arms = copy.contextAblation.arms.map((arm) => (arm === copy.primaryTreatment ? 'other-arm' : arm));
      return assertProposalShape(copy);
    }, /must include the primary treatment/],
  ];
  for (const [label, run, pattern] of cases) {
    await t.test(label, () => assert.throws(run, pattern));
  }
  const shape = assertProposalShape(proposal);
  assert.deepEqual(Object.keys(shape).sort(), ['control', 'treatment']);
});

test('plan: a plan with a missing, duplicated or mislabelled cell is refused', () => {
  const proposal = JSON.parse(readFileSync(discoverProposalPath(repo), 'utf8'));
  const experiments = planExperiments(proposal);
  const cells = planCells(experiments, proposal.randomizationSeed);
  assert.equal(validateStage2Plan({ experiments, cells }).complete, true);

  assert.throws(() => validateStage2Plan({ experiments, cells: cells.slice(1) }), /Stage-2 plan is missing 1 cell\(s\)/);
  assert.throws(() => validateStage2Plan({ experiments, cells: cells.concat([cells[0]]) }),
    /Stage-2 plan repeats 1 cell\(s\)/);
  assert.throws(() => validateStage2Plan({ experiments, cells: cells.concat([{ ...cells[0], cellId: 'stage2-bogus' }]) }),
    /does not encode its own combination/);
  assert.throws(() => validateStage2Plan({
    experiments,
    cells: cells.concat([{ cellId: 'stage2-E1-B-T99-1', experiment: 'E1', arm: 'B', taskId: 'T99', repetition: 1 }]),
  }), /is not part of the frozen protocol/);
  assert.throws(() => validateStage2Plan({
    experiments,
    cells: cells.map((cell, index) => (index === 0 ? { ...cell, arm: cell.arm === 'B' ? 'E' : 'B' } : cell)),
  }), new RegExp('Cell ' + cells[0].cellId + ' (does not encode its own combination|does not match its expected combination|is not part of the frozen protocol)'));
});

test('plan: a provider freeze record must state its own schema, kind, identity and prices', (t) => {
  const dir = scratch(t, 'low-gates-plan-freeze-');
  const path = join(dir, 'provider-freeze.json');
  const read = () => readProviderFreeze(path, { root: repo });
  const written = (overrides = {}) => {
    writeFileSync(path, json({ ...freezeRecord(), ...overrides }));
    return read();
  };

  const accepted = written();
  assert.equal(accepted.provider.model, 'model-a');
  assert.equal(accepted.provider.pricing.inputPerMillionTokensUsd, 1);
  const unpriced = written({ provider: { id: 'provider-a', model: 'model-a' } });
  assert.equal(unpriced.provider.pricing, null);

  const cases = [
    [{ schemaVersion: '0.9' }, /schemaVersion is 0\.9/],
    [{ kind: 'stage2-qualification' }, /kind must be stage2-provider-freeze/],
    [{ frozen: false }, /is not frozen: "frozen": true is required/],
    [{ notes: '  ' }, /frozen provider record notes/],
    [{ provider: { id: 'provider-a', model: 'model-a', pricing: { inputPerMillionTokensUsd: -1, outputPerMillionTokensUsd: 2 } } },
      /pricing\.inputPerMillionTokensUsd must be a finite non-negative number/],
    [{ provider: { id: 'provider-a', model: 'model-a', pricing: { inputPerMillionTokensUsd: 1 } } },
      /pricing\.outputPerMillionTokensUsd must be a finite non-negative number/],
    [{ provider: { id: 'provider-a' } }, /provider\.model/],
  ];
  for (const [overrides, pattern] of cases) {
    assert.throws(() => written(overrides), pattern, JSON.stringify(overrides));
  }
  writeFileSync(path, '{ nope');
  assert.throws(read, /is not valid JSON/);
  assert.throws(() => readProviderFreeze(join(dir, 'absent.json'), { root: repo }), /cannot read frozen provider record/);
});

test('plan: the CLI reports a usage error and a verification failure separately', (t) => {
  const dir = scratch(t, 'low-gates-plan-cli-');
  const noManifest = planMain([]);
  assert.equal(noManifest.exitCode, 2);
  assert.match(noManifest.lines[0], /^usage error: --manifest <arm-snapshot-manifest\.json> is required/);
  assert.match(noManifest.lines.join('\n'), /usage: node benchmarks\/analysis\/stage2-plan\.mjs/);

  const unknownFlag = planMain(['--nope']);
  assert.equal(unknownFlag.exitCode, 2);
  assert.match(unknownFlag.lines[0], /^usage error: /);

  const absent = planMain(['--manifest', rel(join(dir, 'absent-manifest.json'))], { root: repo });
  assert.equal(absent.exitCode, 1);
  assert.match(absent.lines[0], /^stage2 plan failed: /);
});

// --- stage2-run -------------------------------------------------------------------------------

const runPaths = (extra = {}) => ({
  root: repo,
  manifestPath: 'benchmarks/snapshots/cms/manifest.json',
  qualificationPath: '.ocf/qualification.json',
  approvalPath: '.ocf/approval.json',
  providerModulePath: '.ocf/provider.mjs',
  providerFreezePath: '.ocf/provider-freeze.json',
  ...extra,
});
const planStub = () => ({
  planId: hex('f'),
  protocol: { primaryArms: ['B', 'E'], provider: { frozen: true, model: 'model-a' } },
  source: { d2Manifest: { sha256: hex('1') } },
  budget: { tokenCeilingTotal: 10, toolCallCeilingTotal: 5, wallSecondsTotal: 60, worstCaseUsd: 5 },
  cells: [],
});
const outDirOf = (dir) => join(dir, 'out');

test('run: each gate refuses an unreadable or unparsable record with a reproduce command', async (t) => {
  const dir = scratch(t, 'low-gates-run-gates-');
  const outDir = outDirOf(dir);
  const paths = runPaths({ planPath: '.ocf/plan.json', cellId: 'stage2-E1-B-T01-1' });
  const malformed = join(dir, 'broken.json');
  writeFileSync(malformed, '{ nope');
  const arrayRecord = join(dir, 'array.json');
  writeFileSync(arrayRecord, '[]');
  const qualificationCases = [
    [join(repo, '..', 'outside.json'), /must stay inside the workspace/],
    [join(dir, 'absent.json'), /does not exist/],
    [dir, /must be a regular file/],
    [malformed, /is not valid JSON/],
    [arrayRecord, /qualification record must be a JSON object/],
  ];
  for (const [record, pattern] of qualificationCases) {
    const gate = gateIndependentQualification({ root: repo, path: record, plan: planStub(), outDir, paths });
    assert.equal(gate.gate, 'independent-qualification');
    assert.equal(gate.ok, false);
    assert.match(gate.reason, pattern, record);
    assert.match(gate.reproduce, /^node benchmarks\/analysis\/stage2-run\.mjs execute --plan .* --cell stage2-E1-B-T01-1/);
    assert.match(gate.hint, /obtain a signed independent qualification record/);
  }

  const noApproval = gateBudgetApproval({ root: repo, path: undefined, plan: planStub(), outDir, paths });
  assert.equal(noApproval.ok, false);
  assert.match(noApproval.reason, /no budget approval record was supplied/);
  assert.match(noApproval.hint, /USD ceiling between 5 and 100 USD/);
  const absentApproval = gateBudgetApproval({
    root: repo, path: join(dir, 'approval.json'), plan: planStub(), outDir, paths,
  });
  assert.equal(absentApproval.ok, false);
  assert.match(absentApproval.reason, /does not exist/);

  const missingFreeze = await gateTrustedProvider({
    root: repo, path: undefined, providerFreezePath: undefined, plan: planStub(), dryRun: true, outDir, paths,
  });
  assert.equal(missingFreeze.ok, false);
  assert.match(missingFreeze.reason, /no provider, model or price is frozen for this plan/);
  assert.match(missingFreeze.reproduce, /--dry-run$/);
});

test('run: gate 4 refuses a freeze record that disagrees with the verified plan', async (t) => {
  const dir = scratch(t, 'low-gates-run-freeze-');
  const path = join(dir, 'provider-freeze.json');
  const paths = runPaths();
  const outDir = outDirOf(dir);
  const written = (record) => writeFileSync(path, json(record));

  written(freezeRecord({ frozen: false }));
  const notFrozen = await gateTrustedProvider({
    root: repo, path: undefined, providerFreezePath: rel(path), plan: planStub(), dryRun: true, outDir, paths,
  });
  assert.equal(notFrozen.ok, false);
  assert.match(notFrozen.reason, /only frozen: true can pin a model or a price/);

  written(freezeRecord());
  const unfrozenPlan = planStub();
  unfrozenPlan.protocol.provider = { frozen: false, model: null };
  const planWithoutFreeze = await gateTrustedProvider({
    root: repo, path: undefined, providerFreezePath: rel(path), plan: unfrozenPlan, dryRun: true, outDir, paths,
  });
  assert.equal(planWithoutFreeze.ok, false);
  assert.match(planWithoutFreeze.reason, /the plan cites no frozen provider/);

  const otherModel = planStub();
  otherModel.protocol.provider = { frozen: true, model: 'model-b' };
  const modelMismatch = await gateTrustedProvider({
    root: repo, path: undefined, providerFreezePath: rel(path), plan: otherModel, dryRun: true, outDir, paths,
  });
  assert.equal(modelMismatch.ok, false);
  assert.match(modelMismatch.reason, /the plan freezes model model-b but the record freezes model-a/);

  const dryRun = await gateTrustedProvider({
    root: repo, path: undefined, providerFreezePath: rel(path), plan: planStub(), dryRun: true, outDir, paths,
  });
  assert.equal(dryRun.ok, false);
  assert.match(dryRun.reason, /no host-injected provider module was supplied/);
  assert.match(dryRun.hint, /inject the trusted provider module/);

  const outsideModule = await gateTrustedProvider({
    root: repo, path: join(repo, '..', 'provider.mjs'), providerFreezePath: rel(path), plan: planStub(),
    dryRun: false, outDir, paths,
  });
  assert.equal(outsideModule.ok, false);
  assert.match(outsideModule.reason, /must stay inside the workspace/);
});

test('run: a deferred provider module is imported once and every mismatch is refused', async (t) => {
  const dir = scratch(t, 'low-gates-run-provider-');
  const paths = runPaths();
  const outDir = outDirOf(dir);
  const module = (name, body) => {
    const path = join(dir, name);
    writeFileSync(path, body);
    return path;
  };
  const providerBody = (model) => [
    'export const provider = {',
    "  providerId: 'id',",
    "  provider: 'host',",
    '  model: ' + JSON.stringify(model) + ',',
    '  maxInputTokens: 100,',
    '  maxOutputTokens: 10,',
    '  promptOverheadTokens: 1,',
    "  async run() { return { text: 'stub' }; },",
    '};',
  ].join('\n') + '\n';
  const okModule = module('provider-ok.mjs', providerBody('model-a'));
  const otherModule = module('provider-other.mjs', providerBody('model-b'));
  const brokenModule = module('provider-broken.mjs', 'throw new Error("import exploded");\n');
  const shapelessModule = module('provider-shapeless.mjs', 'export const provider = {};\n');

  const unevaluated = await loadTrustedProvider(undefined, { root: repo, paths, outDir });
  assert.equal(unevaluated.ok, false);
  assert.match(unevaluated.reason, /the trusted provider gate was not evaluated/);

  const undeferred = await loadTrustedProvider({ gate: 'trusted-provider', ok: true, module: 'x' }, { root: repo, paths, outDir });
  assert.equal(undeferred.ok, false);
  assert.match(undeferred.reason, /carries no deferred module to load/);

  const deferred = (absolute, frozenModel) => ({
    gate: 'trusted-provider', ok: true, module: rel(absolute), loaded: false, private: { moduleAbsolute: absolute, frozenModel },
  });
  const loaded = await loadTrustedProvider(deferred(okModule, 'model-a'), { root: repo, paths, outDir });
  assert.equal(loaded.ok, true, loaded.reason);
  assert.equal(loaded.loaded, true);
  assert.equal(loaded.provider, 'host/id');
  assert.equal(loaded.model, 'model-a');

  const mismatched = await loadTrustedProvider(deferred(otherModule, 'model-a'), { root: repo, paths, outDir });
  assert.equal(mismatched.ok, false);
  assert.match(mismatched.reason, /is not the frozen model model-a; a paid run may never substitute an unpriced model/);

  const broken = await loadTrustedProvider(deferred(brokenModule, 'model-a'), { root: repo, paths, outDir });
  assert.equal(broken.ok, false);
  assert.match(broken.reason, /failed to load: import exploded/);

  const shapeless = await loadTrustedProvider(deferred(shapelessModule, 'model-a'), { root: repo, paths, outDir });
  assert.equal(shapeless.ok, false);
  assert.equal(shapeless.gate, 'trusted-provider');
  assert.ok(shapeless.reason.length > 0);
});

test('run: cell identities, plan selection and receipts refuse malformed input', async () => {
  assert.throws(() => runIdForCell(null), /must carry a non-empty cellId/);
  assert.throws(() => runIdForCell({ cellId: '' }), /must carry a non-empty cellId/);
  assert.equal(runIdForCell({ cellId: 'stage2-E1-B-T01-1' }), 'stage2-E1-B-T01-1');
  assert.deepEqual(runDescriptorForCell({ cellId: 'c1', arm: 'B', taskId: 'T01', repetition: 1, seed: 7 }),
    { runId: 'c1', arm: 'B', taskId: 'T01', repetition: 1, seed: 7 });
  assert.equal(runDescriptorForCell({ cellId: 'c1', arm: 'B', taskId: 'T01', repetition: 1, seed: 1.5 }).seed, undefined);

  const cell = { cellId: 'c1', experiment: 'E1', arm: 'B', taskId: 'T01', repetition: 1 };
  assert.match(selectPlanCell(null, 'c1').reason, /plan must be a JSON object with a cells array/);
  assert.match(selectPlanCell([], 'c1').reason, /plan must be a JSON object with a cells array/);
  assert.match(selectPlanCell({ planId: 'p' }, 'c1').reason, /plan\.cells must be an array of cells/);
  assert.match(selectPlanCell({ planId: 'p', cells: [] }, 'c1').reason, /cell c1 is not part of plan p/);
  assert.match(selectPlanCell({ planId: 'p', cells: [cell, cell] }, 'c1').reason, /appears 2 times in plan p/);
  assert.match(selectPlanCell({ planId: 'p', cells: [{ ...cell, experiment: '' }] }, 'c1').reason,
    /is missing a non-empty experiment/);
  assert.match(selectPlanCell({ planId: 'p', cells: [{ ...cell, repetition: 0 }] }, 'c1').reason,
    /must have a positive integer repetition/);
  assert.deepEqual(selectPlanCell({ planId: 'p', cells: [cell] }, 'c1'), { ok: true, cell });

  const limits = { wallSeconds: 5, tokenCeiling: 100, toolCallCeiling: 5 };
  const plan = { cells: [{ ...cell, limits }, { ...cell, cellId: 'c2', limits }] };
  const completed = await executeStage2Plan({
    plan,
    provider: { provider: 'host', providerId: 'id', model: 'model-a', run: async () => ({ text: 'ok' }) },
  });
  assert.deepEqual(completed.map((receipt) => receipt.status), ['completed', 'completed']);
  const failed = await executeStage2Plan({
    plan,
    provider: { provider: 'host', providerId: 'id', model: 'model-a', run: async () => { throw new Error('cell exploded'); } },
  });
  assert.deepEqual(failed.map((receipt) => receipt.status), ['error', 'error']);
  assert.equal(failed[0].reason, 'cell exploded');
  assert.deepEqual([failed[0].inputTokens, failed[0].outputTokens, failed[0].toolCalls, failed[0].wallMs], [0, 0, 0, 0]);
});

test('run: describeResult renders every gate, blocker and evidence artefact', () => {
  assert.deepEqual(describeResult({ exitCode: 2, gates: [] }), []);
  const lines = describeResult({
    exitCode: 3,
    ready: false,
    gates: [
      { gate: 'd2-manifest', ok: true, reason: null, hint: null, reproduce: null },
      { gate: 'budget-approval', ok: false, reason: 'ceiling below the plan', hint: 'raise it', reproduce: 'node x.mjs' },
    ],
    blockers: ['budget-approval: ceiling below the plan', 'plan: plan id does not match'],
    receipts: null,
    artifacts: ['a.json'],
  });
  assert.equal(lines[0], 'stage2 run: 1/2 gates passed (refused)');
  assert.ok(lines.includes('passed d2-manifest'));
  assert.ok(lines.includes('refused budget-approval: ceiling below the plan'));
  assert.ok(lines.includes('  fix: raise it'));
  assert.ok(lines.includes('  reproduce: node x.mjs'));
  assert.ok(lines.includes('refused: plan: plan id does not match'), 'a plan blocker is distinct from a gate refusal');
  assert.equal(lines.filter((line) => line.startsWith('refused: budget-approval')).length, 0,
    'a gate blocker is not repeated as a plain blocker');
  assert.ok(lines.includes('evidence: a.json'));

  const withSummary = describeResult({
    exitCode: 1,
    ready: true,
    gates: [{ gate: 'd2-manifest', ok: true, reason: null, hint: null, reproduce: null }],
    artifacts: [],
    receipts: [{ cellId: 'c1' }],
    summary: { label: 'not-formal', formalBlockers: ['skeleton'] },
  });
  assert.equal(withSummary[0], 'stage2 run: 1/1 gates passed, 1 cells executed');
  assert.ok(withSummary.includes('label: not-formal (skeleton)'));
});
