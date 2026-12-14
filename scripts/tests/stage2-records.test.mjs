import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync, mkdtempSync, rmSync, writeFileSync,
} from 'node:fs';
import { join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { PROVIDER_FREEZE_KIND } from '../../benchmarks/analysis/stage2-plan.mjs';
import {
  BUDGET_APPROVAL_KIND,
  MAX_BUDGET_USD,
  QUALIFICATION_KIND,
  RECORDS_SCHEMA_VERSION,
  Stage2RecordError,
  validateBudgetApproval,
  validateProviderFreeze,
  validateQualification,
  validateRecord,
} from '../../benchmarks/analysis/stage2-records.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const script = join(repo, 'benchmarks/analysis/stage2-records.mjs');
const json = (value) => JSON.stringify(value, null, 2) + '\n';
const rel = (path) => relative(repo, path).split(sep).join('/');
const hex = (character) => character.repeat(64);

const plan = {
  planId: hex('f'),
  budget: {
    tokenCeilingTotal: 1000,
    toolCallCeilingTotal: 100,
    wallSecondsTotal: 600,
    worstCaseUsd: 25,
  },
};

const manifestSha256 = hex('a');

function qualification(overrides = {}) {
  return {
    schemaVersion: RECORDS_SCHEMA_VERSION,
    kind: QUALIFICATION_KIND,
    formal: true,
    independentReview: {
      signed: true,
      signedBy: 'external-reviewer-1',
      role: 'independent',
      signedAt: '2026-12-13T00:00:00.000Z',
    },
    arms: ['B', 'E'],
    citations: {
      d2Manifest: { path: 'benchmarks/snapshots/cms-test/manifest.json', sha256: manifestSha256 },
      acceptance: [
        { arm: 'B', path: '.ocf/review-B/acceptance.json', sha256: hex('b') },
        { arm: 'E', path: '.ocf/review-E/acceptance.json', sha256: hex('c') },
      ],
    },
    ...overrides,
  };
}

function approval(overrides = {}) {
  return {
    schemaVersion: RECORDS_SCHEMA_VERSION,
    kind: BUDGET_APPROVAL_KIND,
    approved: true,
    approvedBy: 'experiment-owner',
    approvedAt: '2026-12-13T00:00:00.000Z',
    planId: plan.planId,
    limits: {
      tokenCeilingTotal: plan.budget.tokenCeilingTotal,
      toolCallCeilingTotal: plan.budget.toolCallCeilingTotal,
      wallSecondsTotal: plan.budget.wallSecondsTotal,
      usdCeiling: plan.budget.worstCaseUsd,
    },
    ...overrides,
  };
}

function providerFreeze(overrides = {}) {
  return {
    schemaVersion: RECORDS_SCHEMA_VERSION,
    kind: PROVIDER_FREEZE_KIND,
    frozen: true,
    provider: {
      id: 'test-provider',
      model: 'fake/model-1',
      pricing: { inputPerMillionTokensUsd: 1, outputPerMillionTokensUsd: 5 },
    },
    ...overrides,
  };
}

function scratch(t) {
  const root = join(repo, '.ocf');
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'stage2-records-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function cli(args) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd: repo, encoding: 'utf8', timeout: 60000 });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

function assertRefused(validation, pattern) {
  assert.equal(validation.ok, false, 'record must be refused: ' + JSON.stringify(validation));
  assert.equal(validation.values, null, 'a refused record yields no values');
  assert.ok(validation.problems.some((problem) => pattern.test(problem)),
    'expected a problem matching ' + pattern + ', got ' + JSON.stringify(validation.problems, null, 2));
}

test('a complete qualification record citing the verified manifest and per-arm acceptance hashes passes', () => {
  const validation = validateQualification(qualification(), { manifestSha256 });
  assert.equal(validation.ok, true, JSON.stringify(validation.problems));
  assert.equal(validation.kind, QUALIFICATION_KIND);
  assert.equal(validation.values.reviewer, 'external-reviewer-1');
  assert.deepEqual(validation.values.arms, ['B', 'E']);
  assert.equal(validation.values.d2Manifest.sha256, manifestSha256);
  assert.deepEqual(validation.values.acceptance.map((entry) => entry.arm), ['B', 'E']);
});

test('an independent qualification record is refused field by field', async (t) => {
  const cases = [
    ['formal false', (record) => { record.formal = false; }, /formal is false; only formal: true qualifies/],
    ['unsigned', (record) => { record.independentReview.signed = false; }, /independentReview\.signed is false; an unsigned review cannot qualify/],
    ['no reviewer', (record) => { delete record.independentReview.signedBy; }, /independentReview\.signedBy must name the reviewer/],
    ['blank reviewer', (record) => { record.independentReview.signedBy = '  '; }, /independentReview\.signedBy must name the reviewer/],
    ['self produced', (record) => { record.independentReview.selfProduced = true; }, /selfProduced is true; self-produced evidence cannot qualify/],
    ['no review object', (record) => { delete record.independentReview; }, /independentReview must be a JSON object/],
    ['no arm coverage', (record) => { delete record.arms; }, /arms must be a non-empty array/],
    ['missing arm E', (record) => { record.arms = ['B']; }, /arms cover no clearance for arm\(s\): E/],
    ['missing arm B', (record) => { record.arms = ['E']; }, /arms cover no clearance for arm\(s\): B/],
    ['no citations', (record) => { delete record.citations; }, /citations must be a JSON object citing the D2 manifest hash/],
    ['no manifest citation', (record) => { delete record.citations.d2Manifest; }, /citations\.d2Manifest must cite the D2 manifest path and sha256/],
    ['no manifest hash', (record) => { delete record.citations.d2Manifest.sha256; }, /citations\.d2Manifest\.sha256 must be a 64-character lowercase sha256/],
    ['short manifest hash', (record) => { record.citations.d2Manifest.sha256 = 'abc'; }, /citations\.d2Manifest\.sha256 must be a 64-character lowercase sha256/],
    ['no acceptance citations', (record) => { record.citations.acceptance = []; }, /citations\.acceptance must be a non-empty array/],
    ['acceptance cites no E hash', (record) => { record.citations.acceptance = record.citations.acceptance.filter((entry) => entry.arm !== 'E'); }, /cites no acceptance hash for arm E/],
    ['acceptance hash missing', (record) => { delete record.citations.acceptance[1].sha256; }, /citations\.acceptance\[1\]\.sha256 must be a 64-character lowercase sha256/],
    ['wrong kind', (record) => { record.kind = BUDGET_APPROVAL_KIND; }, /kind is "stage2-budget-approval"; required stage2-qualification/],
    ['wrong schemaVersion', (record) => { record.schemaVersion = '0.9'; }, /schemaVersion is "0.9"/],
    ['unknown field', (record) => { record.signedBy = 'someone'; }, /has keys this validator does not verify: signedBy/],
  ];
  for (const [label, mutate, pattern] of cases) {
    await t.test(label, () => {
      const record = qualification();
      mutate(record);
      assertRefused(validateQualification(record), pattern);
    });
  }
});

test('a qualification record citing a different D2 manifest hash is refused', () => {
  const validation = validateQualification(qualification(), { manifestSha256: hex('d') });
  assertRefused(validation, /citations\.d2Manifest\.sha256 is a{64} but the verified D2 manifest hashes to d{64}/);
});

test('a qualification record must cover the requested arms, not just B and E by default', () => {
  const requiredArms = ['B', 'E', 'E-no-context'];
  const record = qualification({ arms: ['B', 'E', 'E-no-context'] });
  record.citations.acceptance.push({ arm: 'E-no-context', path: '.ocf/review-E/acceptance.json', sha256: hex('e') });
  assert.equal(validateQualification(record, { requiredArms }).ok, true);
  record.arms = ['B', 'E-no-context'];
  assertRefused(validateQualification(record, { requiredArms }), /arms cover no clearance for arm\(s\): E/);
  record.arms = ['B', 'E'];
  assert.equal(validateQualification(record).ok, true, 'the default contract only requires B and E');
});

test('a budget approval bound to this plan within every ceiling passes', () => {
  const validation = validateBudgetApproval(approval(), { plan });
  assert.equal(validation.ok, true, JSON.stringify(validation.problems));
  assert.equal(validation.values.planId, plan.planId);
  assert.equal(validation.values.limits.usdCeiling, 25);
});

test('a budget approval is refused field by field', async (t) => {
  const cases = [
    ['not approved', (record) => { record.approved = false; }, /approved is false; only approved: true unlocks execution/],
    ['no approver', (record) => { delete record.approvedBy; }, /approvedBy must name who approved the budget/],
    ['a different plan id', (record) => { record.planId = hex('0'); }, new RegExp('planId ' + hex('0') + ' is not the current plan ' + hex('f') + '; an approval never carries over to a different plan')],
    ['no plan id', (record) => { delete record.planId; }, /planId must name the plan this approval covers/],
    ['no limits', (record) => { delete record.limits; }, /limits must be a JSON object of frozen ceilings/],
    ['token ceiling below the plan', (record) => { record.limits.tokenCeilingTotal = 1; }, /budget approval token ceiling 1 is below the plan ceiling 1000/],
    ['tool ceiling below the plan', (record) => { record.limits.toolCallCeilingTotal = 1; }, /budget approval tool call ceiling 1 is below the plan ceiling 100/],
    ['wall ceiling below the plan', (record) => { record.limits.wallSecondsTotal = 1; }, /budget approval wall ceiling 1s is below the plan ceiling 600s/],
    ['no USD ceiling for a priced plan', (record) => { delete record.limits.usdCeiling; }, /limits\.usdCeiling is missing; the frozen provider record prices this plan at 25 USD/],
    ['USD ceiling below the plan worst case', (record) => { record.limits.usdCeiling = 24; }, /budget approval USD ceiling 24 is below the plan worst case 25/],
    ['USD ceiling over the approved maximum', (record) => { record.limits.usdCeiling = MAX_BUDGET_USD + 1; }, /limits\.usdCeiling 101 exceeds the approved maximum of 100 USD/],
    ['negative ceiling', (record) => { record.limits.tokenCeilingTotal = -1; }, /limits\.tokenCeilingTotal must be a finite non-negative number/],
    ['string amount', (record) => { record.limits.usdCeiling = '25'; }, /limits\.usdCeiling must be a finite non-negative number/],
    ['unknown limit', (record) => { record.limits.pizzaCeiling = 1; }, /limits has keys this validator does not verify: pizzaCeiling/],
  ];
  for (const [label, mutate, pattern] of cases) {
    await t.test(label, () => {
      const record = approval();
      mutate(record);
      assertRefused(validateBudgetApproval(record, { plan }), pattern);
    });
  }
});

test('a budget approval cannot exceed the frozen USD maximum without a plan', () => {
  const record = approval();
  record.limits.usdCeiling = MAX_BUDGET_USD + 50;
  assertRefused(validateBudgetApproval(record), /exceeds the approved maximum of 100 USD/);
  record.limits.usdCeiling = MAX_BUDGET_USD;
  assert.equal(validateBudgetApproval(record).ok, true, 'the ceiling itself is allowed');
});

test('a frozen provider record with fixed provider, model and explicit prices passes', () => {
  const validation = validateProviderFreeze(providerFreeze());
  assert.equal(validation.ok, true, JSON.stringify(validation.problems));
  assert.equal(validation.kind, PROVIDER_FREEZE_KIND);
  assert.deepEqual(validation.values, {
    providerId: 'test-provider',
    model: 'fake/model-1',
    pricing: { inputPerMillionTokensUsd: 1, outputPerMillionTokensUsd: 5 },
  });
});

test('a provider freeze record without explicit prices or fixed identity is refused', async (t) => {
  const cases = [
    ['not frozen', (record) => { record.frozen = false; }, /frozen is false; only frozen: true can pin a model or a price/],
    ['no provider object', (record) => { delete record.provider; }, /provider must be a JSON object naming the provider, model and prices/],
    ['no provider id', (record) => { delete record.provider.id; }, /provider\.id must name the provider, not a default/],
    ['no model', (record) => { delete record.provider.model; }, /provider\.model must name the model, not a default/],
    ['no pricing block', (record) => { delete record.provider.pricing; }, /provider\.pricing must list explicit input and output prices; a price is never inferred from a model name/],
    ['no input price', (record) => { delete record.provider.pricing.inputPerMillionTokensUsd; }, /provider\.pricing\.inputPerMillionTokensUsd is missing; a frozen price is never inferred/],
    ['no output price', (record) => { delete record.provider.pricing.outputPerMillionTokensUsd; }, /provider\.pricing\.outputPerMillionTokensUsd is missing; a frozen price is never inferred/],
    ['string price', (record) => { record.provider.pricing.outputPerMillionTokensUsd = '5'; }, /provider\.pricing\.outputPerMillionTokensUsd must be an explicit finite non-negative number in USD/],
    ['negative price', (record) => { record.provider.pricing.inputPerMillionTokensUsd = -1; }, /provider\.pricing\.inputPerMillionTokensUsd must be an explicit finite non-negative number in USD/],
    ['wrong kind', (record) => { record.kind = QUALIFICATION_KIND; }, new RegExp('kind is "' + QUALIFICATION_KIND + '"; required ' + PROVIDER_FREEZE_KIND)],
  ];
  for (const [label, mutate, pattern] of cases) {
    await t.test(label, () => {
      const record = providerFreeze();
      mutate(record);
      assertRefused(validateProviderFreeze(record), pattern);
    });
  }
});

test('validateRecord dispatches on kind and refuses an unknown kind with a usage error', () => {
  assert.equal(validateRecord(QUALIFICATION_KIND, qualification(), { manifestSha256 }).ok, true);
  assert.equal(validateRecord(BUDGET_APPROVAL_KIND, approval(), { plan }).ok, true);
  assert.equal(validateRecord(PROVIDER_FREEZE_KIND, providerFreeze()).ok, true);
  assert.throws(() => validateRecord('stage2-whatever', {}), (error) => {
    assert.ok(error instanceof Stage2RecordError);
    assert.equal(error.exitCode, 2);
    assert.match(error.message, /unknown record kind: stage2-whatever/);
    return true;
  });
});

test('the CLI validates each record kind and exits 3 listing the failing fields', (t) => {
  const dir = scratch(t);
  const qualificationPath = join(dir, 'qualification.json');
  writeFileSync(qualificationPath, json(qualification()));

  const accepted = cli([
    '--kind', 'qualify', '--record', rel(qualificationPath), '--manifest-sha256', manifestSha256,
  ]);
  assert.equal(accepted.status, 0, accepted.stdout);
  assert.match(accepted.stdout, /^qualified .*reviewer external-reviewer-1, arms B, E, D2 manifest a{64}$/m);

  writeFileSync(qualificationPath, json(qualification({ arms: ['B'], formal: false })));
  const refused = cli(['--kind', 'qualify', '--record', rel(qualificationPath)]);
  assert.equal(refused.status, 3, refused.stdout);
  assert.match(refused.stdout, /^refused stage2-qualification record .*: 2 field\(s\) failed$/m);
  assert.match(refused.stdout, /^ {2}- formal is false; only formal: true qualifies/m);
  assert.match(refused.stdout, /^ {2}- arms cover no clearance for arm\(s\): E$/m);

  // The verified manifest digest is compared only when the operator pins one.
  const mismatched = cli([
    '--kind', 'qualify', '--record', rel(qualificationPath), '--manifest-sha256', hex('d'),
  ]);
  assert.equal(mismatched.status, 3, mismatched.stdout);
  assert.match(mismatched.stdout, /citations\.d2Manifest\.sha256 is a{64} but the verified D2 manifest hashes to d{64}/);

  const planPath = join(dir, 'plan.json');
  writeFileSync(planPath, json(plan));
  const approvalPath = join(dir, 'approval.json');
  writeFileSync(approvalPath, json(approval({ limits: { ...approval().limits, usdCeiling: 500 } })));
  const overBudget = cli(['--kind', 'budget', '--record', rel(approvalPath), '--plan', rel(planPath)]);
  assert.equal(overBudget.status, 3, overBudget.stdout);
  assert.match(overBudget.stdout, /exceeds the approved maximum of 100 USD/);

  const freezePath = join(dir, 'provider.json');
  const broken = providerFreeze();
  delete broken.provider.pricing;
  writeFileSync(freezePath, json(broken));
  const missingPrice = cli(['--kind', 'provider', '--record', rel(freezePath)]);
  assert.equal(missingPrice.status, 3, missingPrice.stdout);
  assert.match(missingPrice.stdout, /a price is never inferred from a model name/);

  writeFileSync(freezePath, json(providerFreeze()));
  const frozen = cli(['--kind', 'provider', '--record', rel(freezePath), '--json']);
  assert.equal(frozen.status, 0, frozen.stdout);
  assert.match(frozen.stdout, /^frozen .*fake\/model-1 at 1\/5 USD per Mtok$/m);
  assert.match(frozen.stdout, /"pricing": \{/);
});

test('the CLI refuses a budget approval without the plan it must verify against', (t) => {
  const dir = scratch(t);
  const approvalPath = join(dir, 'approval.json');
  writeFileSync(approvalPath, json(approval()));
  const missingPlan = cli(['--kind', 'budget', '--record', rel(approvalPath)]);
  assert.equal(missingPlan.status, 2, missingPlan.stdout);
  assert.match(missingPlan.stdout, /^usage error: --plan <plan.json> is required/m);

  const unknownKind = cli(['--kind', 'sign', '--record', rel(approvalPath)]);
  assert.equal(unknownKind.status, 2);
  assert.match(unknownKind.stdout, /--kind must be one of qualify, budget, provider/);

  const missingRecord = cli(['--kind', 'qualify', '--record', rel(join(dir, 'absent.json'))]);
  assert.equal(missingRecord.status, 2);
  assert.match(missingRecord.stdout, /qualify record does not exist/);
});
