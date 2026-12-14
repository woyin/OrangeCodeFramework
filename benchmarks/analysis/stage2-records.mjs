#!/usr/bin/env node
// Content validators for the three Stage-2 gate records.
//
// stage2-run used to accept these records by checking that a JSON file existed and carried a handful of
// keys. A gate that only proves a file exists is not a gate that verifies content: a qualification
// record with no reviewer, a budget approval for a different plan, or a provider record without prices
// all passed. This module turns each record into an explicit field contract. Every required field is
// named, every failure is reported by field, and the CLI exposes the same contract so an operator can
// check a record before anything is spent.
//
// The validators never invent data. A missing price is never inferred from a model name, a reviewer is
// never inferred from a file name, and a record is never rewritten: a refusal lists the fields that must
// change and leaves the signed bytes exactly as they are. Exit code 3 means "this record does not
// qualify"; exit code 2 means the invocation itself was wrong.
import { lstatSync, readFileSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { PROVIDER_FREEZE_KIND, STAGE2_SCHEMA_VERSION } from './stage2-plan.mjs';

export const RECORDS_SCHEMA_VERSION = STAGE2_SCHEMA_VERSION;
export const QUALIFICATION_KIND = 'stage2-qualification';
export const BUDGET_APPROVAL_KIND = 'stage2-budget-approval';
// The Stage-2 envelope may never approve more than this in USD, whatever else the plan says. It is a
// protocol constant, not a tunable: raising it is a new stop-gate decision, not a configuration change.
export const MAX_BUDGET_USD = 100;
// The primary arms every qualification record must clear. A context ablation variant is the treatment
// application without graph/context/MCP, so it is covered by its base arm and never accepted separately.
export const PRIMARY_ARMS = Object.freeze(['B', 'E']);
export const EXIT = Object.freeze({ ok: 0, usage: 2, refusal: 3 });

export const KINDS = Object.freeze({
  qualify: QUALIFICATION_KIND,
  budget: BUDGET_APPROVAL_KIND,
  provider: PROVIDER_FREEZE_KIND,
});

const repo = fileURLToPath(new URL('../../', import.meta.url));
const QUALIFICATION_KEYS = new Set(['schemaVersion', 'kind', 'formal', 'independentReview', 'arms', 'citations', 'notes']);
const REVIEW_KEYS = new Set(['signed', 'signedBy', 'role', 'signedAt', 'selfProduced']);
const CITATION_KEYS = new Set(['d2Manifest', 'acceptance']);
const MANIFEST_CITATION_KEYS = new Set(['path', 'sha256']);
const ACCEPTANCE_CITATION_KEYS = new Set(['arm', 'path', 'sha256']);
const APPROVAL_KEYS = new Set(['schemaVersion', 'kind', 'approved', 'approvedBy', 'approvedAt', 'planId', 'limits', 'notes']);
const APPROVAL_LIMIT_KEYS = new Set(['tokenCeilingTotal', 'toolCallCeilingTotal', 'wallSecondsTotal', 'usdCeiling']);
const PROVIDER_FREEZE_KEYS = new Set(['schemaVersion', 'kind', 'frozen', 'provider', 'notes']);
const PROVIDER_KEYS = new Set(['id', 'model', 'pricing']);
const PRICING_KEYS = new Set(['inputPerMillionTokensUsd', 'outputPerMillionTokensUsd']);
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export class Stage2RecordError extends Error {
  constructor(message, exitCode = EXIT.usage) {
    super(message);
    this.name = 'Stage2RecordError';
    this.exitCode = exitCode;
  }
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmptyString = (value) => typeof value === 'string' && value.trim() !== '';
const isSha256 = (value) => typeof value === 'string' && SHA256_PATTERN.test(value);
const isAmount = (value) => Number.isFinite(value) && value >= 0;
const isIsoTimestamp = (value) => typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Date.parse(value));
const shown = (value) => JSON.stringify(value) ?? String(value);
const posixFrom = (root, path) => relative(root, path).split(sep).join('/');

/** Record unknown keys instead of silently ignoring them: a signed record has no undocumented fields. */
function unknownKeys(object, allowed, label, problems) {
  if (!isPlainObject(object)) return false;
  const unknown = Object.keys(object).filter((key) => !allowed.has(key));
  if (unknown.length > 0) problems.push(label + ' has keys this validator does not verify: ' + unknown.join(', '));
  return true;
}

function checkVersionAndKind(record, kind, problems) {
  if (record.schemaVersion !== RECORDS_SCHEMA_VERSION) {
    problems.push('schemaVersion is ' + shown(record.schemaVersion) + '; this validator reads ' + RECORDS_SCHEMA_VERSION);
  }
  if (record.kind !== kind) problems.push('kind is ' + shown(record.kind) + '; required ' + kind);
}

const result = (kind, problems, values) => ({ ok: problems.length === 0, kind, problems, values });

/**
 * Validate an independent qualification record.
 *
 * A record qualifies only when it is formal, signed by a named reviewer, covers B and E, and cites the
 * exact D2 manifest hash plus one acceptance hash per covered arm. The hashes are the link between the
 * signature and the bytes a reviewer actually saw; without them a signature covers nothing in
 * particular. When the caller supplies manifestSha256 (the verified digest from the built plan), a
 * citation of a different manifest is refused, so a record cannot point at another snapshot.
 */
export function validateQualification(record, { requiredArms = PRIMARY_ARMS, manifestSha256 } = {}) {
  const problems = [];
  if (!isPlainObject(record)) return result(QUALIFICATION_KIND, ['qualification record must be a JSON object'], null);
  unknownKeys(record, QUALIFICATION_KEYS, 'qualification record', problems);
  checkVersionAndKind(record, QUALIFICATION_KIND, problems);
  if (record.formal !== true) {
    problems.push('formal is ' + shown(record.formal) + '; only formal: true qualifies an arm');
  }
  if (record.notes !== undefined && !nonEmptyString(record.notes)) {
    problems.push('notes must be a non-empty string when present');
  }

  let reviewer = null;
  if (!isPlainObject(record.independentReview)) {
    problems.push('independentReview must be a JSON object naming the reviewer and the sign-off');
  } else {
    const review = record.independentReview;
    unknownKeys(review, REVIEW_KEYS, 'independentReview', problems);
    if (review.signed !== true) {
      problems.push('independentReview.signed is ' + shown(review.signed) + '; an unsigned review cannot qualify');
    }
    if (!nonEmptyString(review.signedBy)) {
      problems.push('independentReview.signedBy must name the reviewer');
    } else {
      reviewer = review.signedBy;
    }
    if (review.role !== undefined && !nonEmptyString(review.role)) {
      problems.push('independentReview.role must be a non-empty string when present');
    }
    if (review.signedAt !== undefined && !isIsoTimestamp(review.signedAt)) {
      problems.push('independentReview.signedAt must be an ISO timestamp');
    }
    if (review.selfProduced === true) {
      problems.push('independentReview.selfProduced is true; self-produced evidence cannot qualify');
    }
  }

  const arms = record.arms;
  if (!Array.isArray(arms) || arms.length === 0) {
    problems.push('arms must be a non-empty array of arm ids');
  } else {
    const missing = requiredArms.filter((arm) => !arms.includes(arm));
    if (missing.length > 0) problems.push('arms cover no clearance for arm(s): ' + missing.join(', '));
  }

  let manifestCitation = null;
  const acceptanceCitations = [];
  if (!isPlainObject(record.citations)) {
    problems.push('citations must be a JSON object citing the D2 manifest hash and each arm acceptance hash');
  } else {
    const citations = record.citations;
    unknownKeys(citations, CITATION_KEYS, 'citations', problems);
    if (!isPlainObject(citations.d2Manifest)) {
      problems.push('citations.d2Manifest must cite the D2 manifest path and sha256');
    } else {
      const citation = citations.d2Manifest;
      unknownKeys(citation, MANIFEST_CITATION_KEYS, 'citations.d2Manifest', problems);
      if (!nonEmptyString(citation.path)) problems.push('citations.d2Manifest.path must name the D2 manifest');
      if (!isSha256(citation.sha256)) {
        problems.push('citations.d2Manifest.sha256 must be a 64-character lowercase sha256');
      } else if (manifestSha256 !== undefined && citation.sha256 !== manifestSha256) {
        problems.push('citations.d2Manifest.sha256 is ' + citation.sha256
          + ' but the verified D2 manifest hashes to ' + manifestSha256);
      } else {
        manifestCitation = { path: citation.path, sha256: citation.sha256 };
      }
    }
    if (!Array.isArray(citations.acceptance) || citations.acceptance.length === 0) {
      problems.push('citations.acceptance must be a non-empty array of per-arm acceptance citations');
    } else {
      const citedArms = new Set();
      citations.acceptance.forEach((entry, index) => {
        const label = 'citations.acceptance[' + index + ']';
        if (!isPlainObject(entry)) {
          problems.push(label + ' must be an object with arm, path and sha256');
          return;
        }
        unknownKeys(entry, ACCEPTANCE_CITATION_KEYS, label, problems);
        if (!nonEmptyString(entry.arm)) {
          problems.push(label + '.arm must name the arm whose acceptance record is cited');
        }
        if (!nonEmptyString(entry.path)) problems.push(label + '.path must name the acceptance record');
        if (!isSha256(entry.sha256)) problems.push(label + '.sha256 must be a 64-character lowercase sha256');
        if (nonEmptyString(entry.arm) && isSha256(entry.sha256) && nonEmptyString(entry.path)) {
          citedArms.add(entry.arm);
          acceptanceCitations.push({ arm: entry.arm, path: entry.path, sha256: entry.sha256 });
        }
      });
      for (const arm of requiredArms) {
        if (!citedArms.has(arm)) problems.push('citations.acceptance cites no acceptance hash for arm ' + arm);
      }
    }
  }

  return result(QUALIFICATION_KIND, problems, problems.length === 0
    ? {
      reviewer,
      arms: arms.slice().sort(),
      d2Manifest: manifestCitation,
      acceptance: acceptanceCitations,
    }
    : null);
}

/**
 * Validate a budget approval record against the plan it claims to approve.
 *
 * The plan id binds the approval to one exact plan: re-freezing an input or widening the protocol
 * produces a different plan id, so an earlier approval can never carry over. The ceilings must not sit
 * below what the plan can consume, and the USD ceiling can neither fall below the plan worst case nor
 * exceed the frozen $100 envelope.
 */
export function validateBudgetApproval(record, { plan, maxUsd = MAX_BUDGET_USD } = {}) {
  const problems = [];
  if (!isPlainObject(record)) return result(BUDGET_APPROVAL_KIND, ['budget approval record must be a JSON object'], null);
  unknownKeys(record, APPROVAL_KEYS, 'budget approval record', problems);
  checkVersionAndKind(record, BUDGET_APPROVAL_KIND, problems);
  if (record.approved !== true) {
    problems.push('approved is ' + shown(record.approved) + '; only approved: true unlocks execution');
  }
  if (!nonEmptyString(record.approvedBy)) problems.push('approvedBy must name who approved the budget');
  if (record.approvedAt !== undefined && !isIsoTimestamp(record.approvedAt)) {
    problems.push('approvedAt must be an ISO timestamp');
  }
  if (record.notes !== undefined && !nonEmptyString(record.notes)) {
    problems.push('notes must be a non-empty string when present');
  }

  let planId = null;
  if (!nonEmptyString(record.planId)) {
    problems.push('planId must name the plan this approval covers');
  } else if (plan !== undefined) {
    if (record.planId !== plan.planId) {
      problems.push('planId ' + record.planId + ' is not the current plan ' + plan.planId
        + '; an approval never carries over to a different plan');
    } else {
      planId = record.planId;
    }
  } else {
    planId = record.planId;
  }

  let limits = null;
  if (!isPlainObject(record.limits)) {
    problems.push('limits must be a JSON object of frozen ceilings');
  } else {
    const source = record.limits;
    unknownKeys(source, APPROVAL_LIMIT_KEYS, 'limits', problems);
    for (const key of ['tokenCeilingTotal', 'toolCallCeilingTotal', 'wallSecondsTotal']) {
      if (!isAmount(source[key])) problems.push('limits.' + key + ' must be a finite non-negative number');
    }
    if (source.usdCeiling !== undefined && !isAmount(source.usdCeiling)) {
      problems.push('limits.usdCeiling must be a finite non-negative number when present');
    }
    if (isAmount(source.tokenCeilingTotal) && isAmount(source.toolCallCeilingTotal) && isAmount(source.wallSecondsTotal)) {
      limits = {
        tokenCeilingTotal: source.tokenCeilingTotal,
        toolCallCeilingTotal: source.toolCallCeilingTotal,
        wallSecondsTotal: source.wallSecondsTotal,
      };
      if (source.usdCeiling !== undefined) limits.usdCeiling = source.usdCeiling;
    }
    if (isAmount(source.usdCeiling) && source.usdCeiling > maxUsd) {
      problems.push('limits.usdCeiling ' + source.usdCeiling + ' exceeds the approved maximum of ' + maxUsd + ' USD');
    }
    if (plan !== undefined) {
      if (isAmount(source.tokenCeilingTotal) && source.tokenCeilingTotal < plan.budget.tokenCeilingTotal) {
        problems.push('budget approval token ceiling ' + source.tokenCeilingTotal
          + ' is below the plan ceiling ' + plan.budget.tokenCeilingTotal);
      }
      if (isAmount(source.toolCallCeilingTotal) && source.toolCallCeilingTotal < plan.budget.toolCallCeilingTotal) {
        problems.push('budget approval tool call ceiling ' + source.toolCallCeilingTotal
          + ' is below the plan ceiling ' + plan.budget.toolCallCeilingTotal);
      }
      if (isAmount(source.wallSecondsTotal) && source.wallSecondsTotal < plan.budget.wallSecondsTotal) {
        problems.push('budget approval wall ceiling ' + source.wallSecondsTotal + 's is below the plan ceiling '
          + plan.budget.wallSecondsTotal + 's');
      }
      if (plan.budget.worstCaseUsd !== null) {
        if (source.usdCeiling === undefined) {
          problems.push('limits.usdCeiling is missing; the frozen provider record prices this plan at '
            + plan.budget.worstCaseUsd + ' USD, so an approval must name a USD ceiling');
        } else if (isAmount(source.usdCeiling) && source.usdCeiling < plan.budget.worstCaseUsd) {
          problems.push('budget approval USD ceiling ' + source.usdCeiling
            + ' is below the plan worst case ' + plan.budget.worstCaseUsd);
        }
      }
    }
  }

  return result(BUDGET_APPROVAL_KIND, problems, problems.length === 0
    ? { approvedBy: record.approvedBy, planId, limits }
    : null);
}

/**
 * Validate a provider freeze record.
 *
 * The provider id and model are literal strings and both unit prices are literal numbers, because a
 * price is evidence, never a derivation: a missing input or output price is refused rather than guessed
 * from the model name, a default table or an earlier run. Nothing here can be enabled by an environment
 * variable, so a record either states the frozen facts or fails.
 */
export function validateProviderFreeze(record) {
  const problems = [];
  if (!isPlainObject(record)) return result(PROVIDER_FREEZE_KIND, ['frozen provider record must be a JSON object'], null);
  unknownKeys(record, PROVIDER_FREEZE_KEYS, 'frozen provider record', problems);
  checkVersionAndKind(record, PROVIDER_FREEZE_KIND, problems);
  if (record.frozen !== true) {
    problems.push('frozen is ' + shown(record.frozen) + '; only frozen: true can pin a model or a price');
  }
  if (record.notes !== undefined && !nonEmptyString(record.notes)) {
    problems.push('notes must be a non-empty string when present');
  }

  let values = null;
  if (!isPlainObject(record.provider)) {
    problems.push('provider must be a JSON object naming the provider, model and prices');
  } else {
    const provider = record.provider;
    unknownKeys(provider, PROVIDER_KEYS, 'provider', problems);
    const providerId = nonEmptyString(provider.id) ? provider.id : null;
    const model = nonEmptyString(provider.model) ? provider.model : null;
    if (providerId === null) problems.push('provider.id must name the provider, not a default');
    if (model === null) problems.push('provider.model must name the model, not a default');
    if (!isPlainObject(provider.pricing)) {
      problems.push('provider.pricing must list explicit input and output prices; a price is never inferred from a model name');
    } else {
      const pricing = provider.pricing;
      unknownKeys(pricing, PRICING_KEYS, 'provider.pricing', problems);
      const prices = {};
      for (const key of PRICING_KEYS) {
        const amount = pricing[key];
        if (amount === undefined) {
          problems.push('provider.pricing.' + key + ' is missing; a frozen price is never inferred');
        } else if (!isAmount(amount)) {
          problems.push('provider.pricing.' + key + ' must be an explicit finite non-negative number in USD');
        } else {
          prices[key] = amount;
        }
      }
      if (Object.keys(prices).length === PRICING_KEYS.size) {
        values = {
          providerId,
          model,
          pricing: {
            inputPerMillionTokensUsd: prices.inputPerMillionTokensUsd,
            outputPerMillionTokensUsd: prices.outputPerMillionTokensUsd,
          },
        };
      }
    }
  }

  return result(PROVIDER_FREEZE_KIND, problems, problems.length === 0 ? values : null);
}

/** Dispatch by record kind so callers can validate any of the three records without branching on shape. */
export function validateRecord(kind, record, options = {}) {
  if (kind === QUALIFICATION_KIND) return validateQualification(record, options);
  if (kind === BUDGET_APPROVAL_KIND) return validateBudgetApproval(record, options);
  if (kind === PROVIDER_FREEZE_KIND) return validateProviderFreeze(record);
  throw new Stage2RecordError('unknown record kind: ' + String(kind) + '; expected one of '
    + Object.values(KINDS).join(', '));
}

/** Read a record from inside the workspace; a record outside it would cite bytes nobody can audit. */
export function readRecordFile(root, path, label) {
  const target = resolve(root, path);
  const rel = relative(root, target);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Stage2RecordError(label + ' must stay inside the workspace: ' + path);
  }
  const info = lstatSync(target, { throwIfNoEntry: false });
  if (info === undefined) throw new Stage2RecordError(label + ' does not exist: ' + posixFrom(root, target));
  if (!info.isFile()) throw new Stage2RecordError(label + ' must be a regular file: ' + posixFrom(root, target));
  const text = readFileSync(target, 'utf8');
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Stage2RecordError(label + ' at ' + posixFrom(root, target) + ' is not valid JSON: ' + error.message);
  }
  return { value, path: posixFrom(root, target) };
}

const CLI_USAGE = 'usage: node benchmarks/analysis/stage2-records.mjs --kind qualify|budget|provider '
  + '--record <record.json> [--plan <plan.json>] [--required-arms B,E] [--manifest-sha256 <hex>] [--json]';

export function describeValidation({ kind, recordPath, validation }) {
  if (validation.ok) {
    const values = validation.values;
    if (kind === QUALIFICATION_KIND) {
      return ['qualified ' + recordPath + ': reviewer ' + values.reviewer + ', arms ' + values.arms.join(', ')
        + ', D2 manifest ' + values.d2Manifest.sha256];
    }
    if (kind === BUDGET_APPROVAL_KIND) {
      return ['approved ' + recordPath + ': plan ' + values.planId + ', approved by ' + values.approvedBy];
    }
    return ['frozen ' + recordPath + ': ' + values.providerId + ' ' + values.model
      + ' at ' + values.pricing.inputPerMillionTokensUsd + '/' + values.pricing.outputPerMillionTokensUsd + ' USD per Mtok'];
  }
  return ['refused ' + kind + ' record ' + recordPath + ': ' + validation.problems.length + ' field(s) failed']
    .concat(validation.problems.map((problem) => '  - ' + problem));
}

/**
 * CLI entry point.
 *
 * Exit 3 is the refusal a gate uses, and it always lists the failing fields. Exit 2 is an invocation
 * error: an unknown kind, a missing --plan for a budget approval, or a record that is not where it says.
 */
export function main(argv, { root = repo } = {}) {
  let values;
  try {
    values = parseArgs({
      args: argv,
      allowPositionals: false,
      strict: true,
      options: {
        kind: { type: 'string' },
        record: { type: 'string' },
        plan: { type: 'string' },
        'required-arms': { type: 'string' },
        'manifest-sha256': { type: 'string' },
        json: { type: 'boolean', default: false },
      },
    }).values;
    if (values.kind === undefined) throw new Stage2RecordError('--kind <qualify|budget|provider> is required');
    if (values.record === undefined) throw new Stage2RecordError('--record <record.json> is required');
    if (!Object.hasOwn(KINDS, values.kind)) {
      throw new Stage2RecordError('--kind must be one of ' + Object.keys(KINDS).join(', ') + ', got ' + values.kind);
    }
    if (values.kind === 'budget' && values.plan === undefined) {
      throw new Stage2RecordError('--plan <plan.json> is required to check the plan id and ceilings of a budget approval');
    }
  } catch (error) {
    return { exitCode: error.exitCode ?? EXIT.usage, lines: ['usage error: ' + error.message, CLI_USAGE] };
  }
  const kind = KINDS[values.kind];
  let record;
  let plan;
  try {
    record = readRecordFile(root, resolve(root, values.record), values.kind + ' record');
    if (values.kind === 'budget') plan = readRecordFile(root, resolve(root, values.plan), 'plan').value;
  } catch (error) {
    return {
      exitCode: error.exitCode ?? EXIT.usage,
      lines: ['usage error: ' + error.message, CLI_USAGE],
    };
  }
  const requiredArms = values['required-arms'] === undefined
    ? PRIMARY_ARMS
    : values['required-arms'].split(',').map((arm) => arm.trim()).filter((arm) => arm !== '');
  let validation;
  try {
    validation = validateRecord(kind, record.value, {
      requiredArms,
      manifestSha256: values['manifest-sha256'],
      plan,
    });
  } catch (error) {
    return { exitCode: error.exitCode ?? EXIT.usage, lines: ['usage error: ' + error.message, CLI_USAGE] };
  }
  const lines = describeValidation({ kind, recordPath: record.path, validation });
  if (values.json) lines.push(JSON.stringify({ kind, record: record.path, ...validation }, null, 2));
  return {
    exitCode: validation.ok ? EXIT.ok : EXIT.refusal,
    lines,
    validation,
    record: record.path,
    planId: plan?.planId ?? null,
  };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const outcome = main(process.argv.slice(2));
  process.stdout.write(outcome.lines.join('\n') + '\n');
  process.exitCode = outcome.exitCode;
}
