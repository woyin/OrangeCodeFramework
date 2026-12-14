#!/usr/bin/env node
// Generator and verifier for the Stage-2 qualification draft.
//
// The stop gate needs an independent reviewer's signature on a qualification record, and that record
// has to cite the run's own evidence: the sealed D2 snapshot manifest plus one acceptance file per
// arm. Assembling it by hand invites a citation of a stale acceptance file or a manifest hash typed
// from memory, and neither is visible in the signed JSON. This module builds that package as an
// explicitly unsigned draft (formal: false, independentReview.signed: false, reviewer: null) and later
// verifies that a signature cites exactly those bytes. It never signs: no path writes signed: true,
// and a draft offered as a signature is refused field by field.
//
// Exit codes follow stage2-records.mjs: 0 verified, 2 invocation error, 3 refused with every reason.
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { verifyManifest } from '../evaluator/freeze.mjs';
import { PRIMARY_ARMS, QUALIFICATION_KIND, RECORDS_SCHEMA_VERSION } from './stage2-records.mjs';

export const DRAFT_KIND = QUALIFICATION_KIND;
export const DRAFT_FILE_NAME = 'qualification-draft.json';
export const DRAFT_STATUS = 'awaiting-independent-review';
export const ACCEPTANCE_KIND = 'ocf-cms-independent-acceptance';
export const ACCEPTANCE_SCHEMA_VERSION = '1.0';
export const COVERAGE_ARMS = PRIMARY_ARMS;
export const EXIT = Object.freeze({ ok: 0, usage: 2, refusal: 3 });

const repo = fileURLToPath(new URL('../../', import.meta.url));
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const COMMIT_PATTERN = /^[0-9a-f]{40}$/;

/** A refusal that lists every failing field, so an operator never has to fix them one run at a time. */
export class Stage2QualifyError extends Error {
  constructor(message, { exitCode = EXIT.usage, problems = [] } = {}) {
    super(message);
    this.name = 'Stage2QualifyError';
    this.exitCode = exitCode;
    this.problems = problems;
  }
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmptyString = (value) => typeof value === 'string' && value.trim() !== '';
const isSha256 = (value) => typeof value === 'string' && SHA256_PATTERN.test(value);
const isCommit = (value) => typeof value === 'string' && COMMIT_PATTERN.test(value);
const isIsoTimestamp = (value) => typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Date.parse(value));
const shown = (value) => JSON.stringify(value) ?? String(value);
const digest = (data) => createHash('sha256').update(data).digest('hex');
const serialize = (value) => JSON.stringify(value, null, 2) + '\n';
const byArm = (left, right) => (left.arm === right.arm ? 0 : left.arm < right.arm ? -1 : 1);
const sameSet = (left, right) => left.length === right.length && left.every((item) => right.includes(item));
const normalizeArm = (arm) => String(arm).trim().toUpperCase();

/** Resolve a path the caller named and refuse anything outside the workspace: evidence must be auditable. */
function resolveInside(root, path, label) {
  const target = resolve(root, path);
  const rel = relative(root, target);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Stage2QualifyError(label + ' must stay inside the workspace: ' + path);
  }
  return { target, rel: rel.split(sep).join('/') };
}

/** Read a JSON file inside the workspace; the bytes digest is returned beside the parsed value. */
function readJsonInside(root, path, label) {
  const { target, rel } = resolveInside(root, path, label);
  const info = lstatSync(target, { throwIfNoEntry: false });
  if (info === undefined) throw new Stage2QualifyError(label + ' does not exist: ' + rel);
  if (!info.isFile()) throw new Stage2QualifyError(label + ' must be a regular file: ' + rel);
  const bytes = readFileSync(target);
  let value;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    throw new Stage2QualifyError(label + ' at ' + rel + ' is not valid JSON: ' + error.message);
  }
  return { value, rel, sha256: digest(bytes), bytes };
}

/** One digest over the evaluator file list, so two arms cannot silently cite different evaluator bytes. */
function evaluatorFingerprint(files) {
  if (!Array.isArray(files) || files.length === 0) return null;
  const lines = [];
  for (const file of files) {
    if (!isPlainObject(file) || !nonEmptyString(file.path) || !isSha256(file.sha256)) return null;
    lines.push(file.sha256 + '  ' + file.path + '\n');
  }
  lines.sort();
  return digest(Buffer.from(lines.join(''), 'utf8'));
}

/** Every field that would turn a draft into a sign-off; a draft must report none of them. */
function signatureMarkers(record) {
  const markers = [];
  if (!isPlainObject(record)) return markers;
  if (record.formal === true) markers.push('formal: true');
  const review = isPlainObject(record.independentReview) ? record.independentReview : null;
  if (review !== null) {
    if (review.signed === true) markers.push('independentReview.signed: true');
    if (nonEmptyString(review.reviewer)) markers.push('independentReview.reviewer: ' + review.reviewer);
    if (nonEmptyString(review.signedBy)) markers.push('independentReview.signedBy: ' + review.signedBy);
    if (nonEmptyString(review.signedAt)) markers.push('independentReview.signedAt: ' + review.signedAt);
  }
  return markers;
}

/** Validate the citation block; a signature must repeat it verbatim because those hashes are its subject. */
function validateCitations(citations, problems, prefix) {
  if (!isPlainObject(citations)) {
    problems.push(prefix + 'citations must be a JSON object citing the D2 manifest and one acceptance hash per arm');
    return null;
  }
  let manifest = null;
  if (!isPlainObject(citations.d2Manifest)) {
    problems.push(prefix + 'citations.d2Manifest must cite the D2 manifest path and sha256');
  } else {
    const cited = citations.d2Manifest;
    if (!nonEmptyString(cited.path)) problems.push(prefix + 'citations.d2Manifest.path must name the D2 manifest');
    if (!isSha256(cited.sha256)) problems.push(prefix + 'citations.d2Manifest.sha256 must be a 64-character lowercase sha256');
    if (nonEmptyString(cited.path) && isSha256(cited.sha256)) manifest = { path: cited.path, sha256: cited.sha256 };
  }
  const entries = [];
  if (!Array.isArray(citations.acceptance) || citations.acceptance.length === 0) {
    problems.push(prefix + 'citations.acceptance must be a non-empty array of per-arm acceptance hashes');
    return { manifest, entries };
  }
  const seen = new Set();
  citations.acceptance.forEach((entry, index) => {
    const at = prefix + 'citations.acceptance[' + index + ']';
    if (!isPlainObject(entry)) {
      problems.push(at + ' must be an object with arm, path and sha256');
      return;
    }
    const arm = nonEmptyString(entry.arm) ? normalizeArm(entry.arm) : null;
    if (arm === null) problems.push(at + '.arm must name the arm whose acceptance record is cited');
    if (!nonEmptyString(entry.path)) problems.push(at + '.path must name the acceptance record');
    if (!isSha256(entry.sha256)) problems.push(at + '.sha256 must be a 64-character lowercase sha256');
    if (arm === null) return;
    if (seen.has(arm)) problems.push(at + '.arm repeats arm ' + arm + '; one acceptance hash per arm');
    seen.add(arm);
    if (nonEmptyString(entry.path) && isSha256(entry.sha256)) entries.push({ arm, path: entry.path, sha256: entry.sha256 });
  });
  return { manifest, entries };
}

/**
 * Validate a qualification draft.
 *
 * A draft is the package handed to a reviewer, so it must be complete (every primary arm cited, the
 * snapshot sealed, one evaluator recorded for all arms) and provably unsigned. Reporting signed: true
 * or a reviewer here is refused rather than ignored: those words mean the file is a signature
 * pretending to be a draft.
 */
export function validateDraft(draft, { requiredArms = COVERAGE_ARMS } = {}) {
  const problems = [];
  if (!isPlainObject(draft)) return { ok: false, problems: ['qualification draft must be a JSON object'], values: null };
  if (draft.schemaVersion !== RECORDS_SCHEMA_VERSION) {
    problems.push('schemaVersion is ' + shown(draft.schemaVersion) + '; this validator reads ' + RECORDS_SCHEMA_VERSION);
  }
  if (draft.kind !== DRAFT_KIND) problems.push('kind is ' + shown(draft.kind) + '; required ' + DRAFT_KIND);
  if (draft.draft !== true) problems.push('draft marker is ' + shown(draft.draft) + '; a qualification draft carries draft: true');
  if (draft.formal !== false) problems.push('formal is ' + shown(draft.formal) + '; a draft is never formal');
  if (draft.status !== DRAFT_STATUS) problems.push('status is ' + shown(draft.status) + '; required ' + DRAFT_STATUS);

  const arms = Array.isArray(draft.arms) ? draft.arms.filter(nonEmptyString).map(normalizeArm) : [];
  if (!Array.isArray(draft.arms) || draft.arms.length === 0) problems.push('arms must list the arms this draft covers');
  const uncovered = requiredArms.filter((arm) => !arms.includes(arm));
  if (uncovered.length > 0) {
    problems.push('arms cover no qualification for arm(s) ' + uncovered.join(', ') + '; a draft must cover '
      + requiredArms.join(' and ') + ' before it can be signed');
  }

  if (!isPlainObject(draft.independentReview)) {
    problems.push('independentReview must be a JSON object stating that nothing is signed yet');
  } else {
    const review = draft.independentReview;
    if (review.signed !== false) problems.push('independentReview.signed is ' + shown(review.signed) + '; a draft states signed: false');
    if (!Object.hasOwn(review, 'reviewer')) {
      problems.push('independentReview.reviewer is missing; a draft states that no reviewer is named with null');
    } else if (review.reviewer !== null) {
      problems.push('independentReview.reviewer is ' + shown(review.reviewer) + '; a draft names no reviewer (null)');
    }
    for (const key of ['signedBy', 'signedAt']) {
      if (review[key] !== undefined && review[key] !== null) {
        problems.push('independentReview.' + key + ' is ' + shown(review[key]) + '; a draft records no sign-off');
      }
    }
    if (review.selfProduced !== undefined && review.selfProduced !== null) {
      problems.push('independentReview.selfProduced is ' + shown(review.selfProduced) + '; a draft records no sign-off');
    }
  }

  const citations = validateCitations(draft.citations, problems, '');
  let snapshot = null;
  const coverage = draft.coverage;
  if (!isPlainObject(coverage)) {
    problems.push('coverage must be a JSON object naming the covered arms, the D2 snapshot and each arm evaluation');
  } else {
    const coveredArms = Array.isArray(coverage.arms) ? coverage.arms.filter(nonEmptyString).map(normalizeArm) : [];
    if (!Array.isArray(coverage.arms) || coverage.arms.length === 0) {
      problems.push('coverage.arms must list the covered arms');
    } else if (!sameSet(coveredArms, arms)) {
      problems.push('coverage.arms (' + coveredArms.join(', ') + ') does not match arms (' + arms.join(', ') + ')');
    }
    if (!isPlainObject(coverage.snapshot)) {
      problems.push('coverage.snapshot must cite the D2 manifest path, file hash, seal digest and source commit');
    } else {
      const cited = coverage.snapshot;
      if (!nonEmptyString(cited.path)) problems.push('coverage.snapshot.path must name the D2 manifest');
      if (!isSha256(cited.sha256)) problems.push('coverage.snapshot.sha256 must be the 64-character file hash of the D2 manifest');
      if (!isSha256(cited.selfSha256)) problems.push('coverage.snapshot.selfSha256 must be the 64-character seal digest recorded inside the D2 manifest');
      if (!isCommit(cited.sourceCommit)) problems.push('coverage.snapshot.sourceCommit must be the full git commit the snapshot sealed');
      if (!nonEmptyString(cited.sourceRef)) problems.push('coverage.snapshot.sourceRef must name the ref the snapshot sealed');
      if (citations !== null && citations.manifest !== null) {
        if (isSha256(cited.sha256) && cited.sha256 !== citations.manifest.sha256) {
          problems.push('coverage.snapshot.sha256 ' + cited.sha256 + ' does not match citations.d2Manifest.sha256 ' + citations.manifest.sha256);
        }
        if (nonEmptyString(cited.path) && cited.path !== citations.manifest.path) {
          problems.push('coverage.snapshot.path ' + cited.path + ' does not match citations.d2Manifest.path ' + citations.manifest.path);
        }
      }
      if (nonEmptyString(cited.path) && isSha256(cited.sha256) && isSha256(cited.selfSha256)
        && isCommit(cited.sourceCommit) && nonEmptyString(cited.sourceRef)) {
        snapshot = {
          path: cited.path,
          sha256: cited.sha256,
          selfSha256: cited.selfSha256,
          sourceCommit: cited.sourceCommit,
          sourceRef: cited.sourceRef,
        };
      }
    }
    if (!Array.isArray(coverage.evidence) || coverage.evidence.length === 0) {
      problems.push('coverage.evidence must list the evaluator and package every arm ran');
    } else {
      const recorded = new Set();
      coverage.evidence.forEach((item, index) => {
        const at = 'coverage.evidence[' + index + ']';
        if (!isPlainObject(item)) {
          problems.push(at + ' must be an object describing one arm run');
          return;
        }
        const arm = nonEmptyString(item.arm) ? normalizeArm(item.arm) : null;
        if (arm === null) problems.push(at + '.arm must name the arm');
        else if (recorded.has(arm)) problems.push(at + '.arm repeats arm ' + arm);
        else recorded.add(arm);
        if (!nonEmptyString(item.acceptancePath)) problems.push(at + '.acceptancePath must name the acceptance record');
        if (!isCommit(item.evaluatorCommit)) problems.push(at + '.evaluatorCommit must be the full git commit of the evaluator');
        if (typeof item.evaluatorDirty !== 'boolean') problems.push(at + '.evaluatorDirty must be a boolean; a dirty tree is recorded, never omitted');
        if (!isSha256(item.evaluatorFingerprint)) problems.push(at + '.evaluatorFingerprint must be the 64-character digest of the evaluator file list');
        if (!nonEmptyString(item.packageArchive)) problems.push(at + '.packageArchive must name the sealed arm archive');
        if (!isSha256(item.packageSha256)) problems.push(at + '.packageSha256 must be the 64-character archive hash');
        if (!isSha256(item.packageContentSha256)) problems.push(at + '.packageContentSha256 must be the 64-character content hash');
        const cited = citations === null ? undefined : citations.entries.find((entry) => entry.arm === arm);
        if (cited !== undefined && nonEmptyString(item.acceptancePath) && item.acceptancePath !== cited.path) {
          problems.push(at + '.acceptancePath ' + item.acceptancePath + ' is not the path cited for arm ' + arm + ' (' + cited.path + ')');
        }
        if (item.evaluatorDirty === true) {
          problems.push(at + '.evaluatorDirty is true; an arm accepted from an uncommitted evaluator cannot be qualified');
        }
      });
      for (const arm of arms) {
        if (!recorded.has(arm)) problems.push('coverage.evidence records no run for arm ' + arm);
      }
      if (citations !== null) {
        for (const entry of citations.entries) {
          if (!recorded.has(entry.arm)) problems.push('coverage.evidence records no run for cited arm ' + entry.arm);
        }
      }
      const commits = new Set(coverage.evidence.map((item) => (isPlainObject(item) ? item.evaluatorCommit : null)));
      const fingerprints = new Set(coverage.evidence.map((item) => (isPlainObject(item) ? item.evaluatorFingerprint : null)));
      if (commits.size > 1 || fingerprints.size > 1) {
        problems.push('coverage.evidence cites different evaluators across arms; one comparison needs one evaluator');
      }
    }
  }

  const markers = signatureMarkers(draft);
  if (markers.length > 0) {
    problems.push('the draft carries a sign-off (' + markers.join(', ') + '); a draft is never a signature');
  }

  if (problems.length > 0) return { ok: false, problems, values: null };
  return {
    ok: true,
    problems,
    values: {
      arms: [...arms].sort(),
      citations: {
        d2Manifest: { path: citations.manifest.path, sha256: citations.manifest.sha256 },
        acceptance: citations.entries.map((entry) => ({ arm: entry.arm, path: entry.path, sha256: entry.sha256 })).sort(byArm),
      },
      snapshot,
    },
  };
}

function normalizeArms(arms) {
  const unique = [...new Set(arms.map(normalizeArm))];
  if (unique.length === 0) throw new Stage2QualifyError('--arm must name at least one arm (accepts ' + COVERAGE_ARMS.join(', ') + ')');
  for (const arm of unique) {
    if (!COVERAGE_ARMS.includes(arm)) {
      throw new Stage2QualifyError('--arm must be one of ' + COVERAGE_ARMS.join(', ') + ', got ' + arm);
    }
  }
  return unique.sort();
}

/** Describe one acceptance record as a citation plus the provenance the draft has to carry. */
function describeAcceptance(file, { wanted, snapshot, problems }) {
  const label = 'acceptance ' + file.rel;
  const value = file.value;
  if (!isPlainObject(value)) {
    problems.push(label + ' must be a JSON object');
    return null;
  }
  if (value.schemaVersion !== ACCEPTANCE_SCHEMA_VERSION) {
    problems.push(label + ' schemaVersion is ' + shown(value.schemaVersion) + '; this builder reads ' + ACCEPTANCE_SCHEMA_VERSION);
  }
  if (value.kind !== ACCEPTANCE_KIND) {
    problems.push(label + ' kind is ' + shown(value.kind) + '; required ' + ACCEPTANCE_KIND);
  }
  if (value.status !== 'pass') {
    problems.push(label + ' status is ' + shown(value.status) + '; only status "pass" can be cited as an acceptance');
  }
  if (!nonEmptyString(value.arm)) {
    problems.push(label + ' arm must name the arm it accepted');
    return null;
  }
  const arm = normalizeArm(value.arm);
  if (!wanted.includes(arm)) {
    problems.push(label + ' accepted arm ' + arm + ', which --arm does not include (' + wanted.join(', ') + ')');
    return null;
  }
  if (!isPlainObject(value.manifest)) {
    problems.push(label + ' manifest block is missing; an acceptance must cite the snapshot it verified');
  } else {
    const cited = value.manifest;
    if (cited.verified !== true) {
      problems.push(label + ' manifest.verified is ' + shown(cited.verified) + '; an unverified snapshot cannot be cited');
    }
    if (cited.sha256 !== snapshot.sha256) {
      problems.push(label + ' cites manifest sha256 ' + shown(cited.sha256) + ' but ' + snapshot.path + ' hashes to ' + snapshot.sha256);
    }
    if (cited.selfSha256 !== undefined && cited.selfSha256 !== snapshot.selfSha256) {
      problems.push(label + ' cites manifest self digest ' + shown(cited.selfSha256) + ' but the sealed manifest records ' + shown(snapshot.selfSha256));
    }
  }

  let evaluatorCommit = null;
  let evaluatorDirty = null;
  let fingerprint = null;
  if (!isPlainObject(value.evaluator)) {
    problems.push(label + ' evaluator block is missing; the draft must record the evaluator the arm ran');
  } else {
    const evaluator = value.evaluator;
    if (!isCommit(evaluator.commit)) {
      problems.push(label + ' evaluator.commit is ' + shown(evaluator.commit) + '; a full git commit id is required');
    } else {
      evaluatorCommit = evaluator.commit;
    }
    if (typeof evaluator.dirty !== 'boolean') {
      problems.push(label + ' evaluator.dirty must be a boolean; a dirty tree is recorded, never omitted');
    } else {
      evaluatorDirty = evaluator.dirty;
    }
    fingerprint = evaluatorFingerprint(evaluator.files);
    if (fingerprint === null) {
      problems.push(label + ' evaluator.files must list the evaluator file paths and sha256 values the arm ran');
    }
  }

  let packageArchive = null;
  let packageSha256 = null;
  let packageContentSha256 = null;
  if (!isPlainObject(value.package)) {
    problems.push(label + ' package block is missing; the draft must cite the sealed arm archive');
  } else {
    const pkg = value.package;
    if (!nonEmptyString(pkg.archive)) problems.push(label + ' package.archive must name the sealed arm archive');
    else packageArchive = pkg.archive;
    if (!isSha256(pkg.sha256)) problems.push(label + ' package.sha256 must be the 64-character archive hash');
    else packageSha256 = pkg.sha256;
    if (!isSha256(pkg.contentSha256)) problems.push(label + ' package.contentSha256 must be the 64-character content hash');
    else packageContentSha256 = pkg.contentSha256;
  }

  return {
    citation: { arm, path: file.rel, sha256: file.sha256 },
    evidence: {
      arm,
      acceptancePath: file.rel,
      evaluatorCommit,
      evaluatorDirty,
      evaluatorFingerprint: fingerprint,
      packageArchive,
      packageSha256,
      packageContentSha256,
    },
  };
}

/**
 * Build the unsigned qualification draft from the D2 manifest and one acceptance record per arm.
 *
 * Every accepted fact is re-derived here: the manifest is checked against the seal its generator wrote,
 * each acceptance must cite that exact file hash and seal digest, and both arms must cite one evaluator.
 * A draft that cannot cite both primary arms is refused, because no reviewer can sign it into a
 * qualification and a half-covered draft reads like a full one.
 */
export function buildDraft({ acceptancePaths, manifestPath, arms = COVERAGE_ARMS, root = repo }) {
  const wanted = normalizeArms(arms.length === 0 ? COVERAGE_ARMS : arms);
  const problems = [];
  // A narrowed --arm set can never become a signable draft, so it is refused before any file is read.
  for (const arm of COVERAGE_ARMS) {
    if (!wanted.includes(arm)) {
      problems.push('no acceptance record covers arm ' + arm + '; a draft must cover ' + COVERAGE_ARMS.join(' and '));
    }
  }
  const manifestFile = readJsonInside(root, manifestPath, 'D2 manifest');
  try {
    verifyManifest(manifestFile.value);
  } catch (error) {
    problems.push('D2 manifest ' + manifestFile.rel + ' is not a sealed arm snapshot: ' + error.message);
  }
  const sealed = isPlainObject(manifestFile.value) ? manifestFile.value : {};
  const snapshot = {
    path: manifestFile.rel,
    sha256: manifestFile.sha256,
    selfSha256: isSha256(sealed.manifestSha256) ? sealed.manifestSha256 : null,
    sourceCommit: isCommit(sealed.sourceCommit) ? sealed.sourceCommit : null,
    sourceRef: nonEmptyString(sealed.sourceRef) ? sealed.sourceRef : null,
  };
  if (snapshot.selfSha256 === null) problems.push('D2 manifest ' + manifestFile.rel + ' records no sealed manifestSha256');

  const evidence = [];
  const citations = [];
  const seen = new Set();
  for (const path of acceptancePaths) {
    const file = readJsonInside(root, path, 'acceptance record');
    const described = describeAcceptance(file, { wanted, snapshot, problems });
    if (described === null) continue;
    if (seen.has(described.evidence.arm)) {
      problems.push('two acceptance records claim arm ' + described.evidence.arm + '; the draft needs exactly one per arm');
      continue;
    }
    seen.add(described.evidence.arm);
    evidence.push(described.evidence);
    citations.push(described.citation);
  }
  for (const arm of wanted) {
    if (!seen.has(arm)) {
      problems.push('no acceptance record covers arm ' + arm + '; a draft must cover ' + COVERAGE_ARMS.join(' and '));
    }
  }
  const commits = new Set(evidence.map((item) => item.evaluatorCommit));
  const fingerprints = new Set(evidence.map((item) => item.evaluatorFingerprint));
  if (commits.size > 1 || fingerprints.size > 1) {
    problems.push('the acceptance records cite different evaluator commits or file digests; a comparison needs one evaluator across arms');
  }

  if (problems.length > 0) {
    throw new Stage2QualifyError('refusing to build a qualification draft: ' + problems.length + ' problem(s)', {
      exitCode: EXIT.refusal,
      problems,
    });
  }

  evidence.sort(byArm);
  citations.sort(byArm);
  const draft = {
    schemaVersion: RECORDS_SCHEMA_VERSION,
    kind: DRAFT_KIND,
    draft: true,
    formal: false,
    status: DRAFT_STATUS,
    arms: [...wanted].sort(),
    independentReview: { signed: false, reviewer: null },
    citations: { d2Manifest: { path: snapshot.path, sha256: snapshot.sha256 }, acceptance: citations },
    coverage: { arms: [...wanted].sort(), snapshot, evidence },
  };
  const check = validateDraft(draft);
  if (!check.ok) {
    throw new Stage2QualifyError('refusing to write a draft that fails its own field contract', {
      exitCode: EXIT.refusal,
      problems: check.problems,
    });
  }
  return { draft, values: check.values };
}

/**
 * Write the draft into the workspace and never over an existing record that is not an unsigned draft.
 *
 * The text guard is the last line of defence: even if a future edit changed how a draft is composed,
 * no file written here can carry signed: true or formal: true.
 */
export function writeDraft({ draft, outDir, root = repo }) {
  const { target, rel } = resolveInside(root, join(outDir, DRAFT_FILE_NAME), 'qualification draft');
  mkdirSync(dirname(target), { recursive: true });
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (existing !== undefined) {
    if (!existing.isFile()) {
      throw new Stage2QualifyError('qualification draft target is not a regular file: ' + rel, { exitCode: EXIT.refusal });
    }
    let previous = null;
    try {
      previous = JSON.parse(readFileSync(target, 'utf8'));
    } catch {
      previous = null;
    }
    const overwritable = isPlainObject(previous)
      && previous.draft === true
      && previous.formal === false
      && isPlainObject(previous.independentReview)
      && previous.independentReview.signed === false;
    if (!overwritable) {
      throw new Stage2QualifyError('refusing to overwrite ' + rel + ': it is not an unsigned qualification draft', {
        exitCode: EXIT.refusal,
        problems: ['refusing to overwrite ' + rel + ': it is not an unsigned qualification draft (a signed record is never replaced by a draft)'],
      });
    }
  }
  const text = serialize(draft);
  if (/"formal"\s*:\s*true/.test(text) || /"signed"\s*:\s*true/.test(text)) {
    throw new Stage2QualifyError('refusing to write a draft that claims a sign-off', {
      exitCode: EXIT.refusal,
      problems: ['a qualification draft never carries formal: true or signed: true; only an independent reviewer can sign'],
    });
  }
  writeFileSync(target, text, 'utf8');
  return { rel, sha256: digest(Buffer.from(text, 'utf8')), text };
}

/**
 * Verify that a signed record cites exactly the draft an operator offers.
 *
 * The check is field by field and every failure is listed: the draft must still be an unsigned draft,
 * the signature must be formal, review-signed and name a reviewer, it must bind the draft's bytes by
 * hash, and its citations must repeat the draft's manifest and per-arm acceptance hashes. A draft
 * offered as its own signature therefore fails on the draft marker, the byte-identity check and every
 * signature field at once instead of passing on a shared file name.
 */
export function verifySignature({
  draft, draftSha256, draftPath = '', signed, signedSha256, signedPath = '',
}) {
  const problems = [];
  const draftCheck = validateDraft(draft);
  for (const problem of draftCheck.problems) problems.push('draft: ' + problem);
  if (!isPlainObject(signed)) {
    problems.push('signed: ' + (signedPath === '' ? 'the signed record' : signedPath) + ' must be a JSON object');
    return { ok: false, problems, values: null };
  }
  if (signed.kind !== DRAFT_KIND) problems.push('signed: kind is ' + shown(signed.kind) + '; required ' + DRAFT_KIND);
  if (signed.schemaVersion !== RECORDS_SCHEMA_VERSION) {
    problems.push('signed: schemaVersion is ' + shown(signed.schemaVersion) + '; this verifier reads ' + RECORDS_SCHEMA_VERSION);
  }
  if (signed.draft === true) {
    problems.push('signed: the record carries the draft marker (draft: true); an unsigned draft is not a signature');
  }
  if (signed.status === DRAFT_STATUS) {
    problems.push('signed: status is ' + DRAFT_STATUS + '; a signed record carries the reviewer sign-off, not the draft status');
  }
  if (signed.formal !== true) problems.push('signed: formal is ' + shown(signed.formal) + '; only formal: true qualifies an arm');

  let reviewer = null;
  if (!isPlainObject(signed.independentReview)) {
    problems.push('signed: independentReview must be a JSON object naming the reviewer and the sign-off');
  } else {
    const review = signed.independentReview;
    if (review.signed !== true) {
      problems.push('signed: independentReview.signed is ' + shown(review.signed) + '; an unsigned review cannot qualify');
    }
    const named = nonEmptyString(review.reviewer) ? review.reviewer.trim() : null;
    const legacyNamed = nonEmptyString(review.signedBy) ? review.signedBy.trim() : null;
    if (named === null && legacyNamed === null) {
      problems.push('signed: independentReview.reviewer is missing; an independent qualification needs a named reviewer');
    } else if (named !== null && legacyNamed !== null && named !== legacyNamed) {
      problems.push('signed: independentReview.reviewer (' + named + ') and signedBy (' + legacyNamed + ') name different reviewers');
    } else {
      reviewer = named ?? legacyNamed;
    }
    if (review.signedAt !== undefined && !isIsoTimestamp(review.signedAt)) {
      problems.push('signed: independentReview.signedAt must be an ISO timestamp');
    }
    if (review.selfProduced === true) {
      problems.push('signed: independentReview.selfProduced is true; self-produced evidence cannot qualify');
    }
  }

  if (signedSha256 !== undefined && signedSha256 === draftSha256) {
    problems.push('signed: the supplied record is byte-identical to the draft; a draft cannot sign itself');
  }
  if (!isPlainObject(signed.draft)) {
    problems.push('signed: draft must cite the draft path and its sha256, so the signature covers exact bytes');
  } else {
    const binding = signed.draft;
    const normalizedSignedPath = nonEmptyString(binding.path) ? binding.path.split(sep).join('/').replace(/^\.\//, '') : null;
    if (normalizedSignedPath === null) {
      problems.push('signed: draft.path must name the draft this signature covers');
    } else if (draftPath !== '' && draftPath !== normalizedSignedPath) {
      problems.push('signed: draft.path is ' + binding.path + ' but the verified draft is ' + draftPath);
    }
    if (!isSha256(binding.sha256)) {
      problems.push('signed: draft.sha256 must be the 64-character hash of the draft file');
    } else if (binding.sha256 !== draftSha256) {
      problems.push('signed: draft.sha256 is ' + binding.sha256 + ' but the draft hashes to ' + draftSha256);
    }
  }

  const draftArms = draftCheck.values === null ? [] : draftCheck.values.arms;
  const signedArms = Array.isArray(signed.arms) ? signed.arms.filter(nonEmptyString).map(normalizeArm) : [];
  if (signedArms.length === 0) {
    problems.push('signed: arms must list the arms this signature qualifies');
  } else {
    const absent = draftArms.filter((arm) => !signedArms.includes(arm));
    if (absent.length > 0) {
      problems.push('signed: arms (' + signedArms.join(', ') + ') cover no signature for draft arm(s) ' + absent.join(', '));
    }
  }

  const signedCitations = validateCitations(signed.citations, problems, 'signed: ');
  const draftCitations = draftCheck.values === null ? null : draftCheck.values.citations;
  if (signedCitations !== null && draftCitations !== null) {
    const signedManifest = signedCitations.manifest;
    if (signedManifest === null) {
      problems.push('signed: citations.d2Manifest is missing; the signature must repeat the draft manifest hash');
    } else {
      if (signedManifest.sha256 !== draftCitations.d2Manifest.sha256) {
        problems.push('signed: citations.d2Manifest.sha256 ' + signedManifest.sha256 + ' does not match the draft ' + draftCitations.d2Manifest.sha256);
      }
      if (signedManifest.path !== draftCitations.d2Manifest.path) {
        problems.push('signed: citations.d2Manifest.path ' + signedManifest.path + ' does not match the draft ' + draftCitations.d2Manifest.path);
      }
    }
    for (const cited of draftCitations.acceptance) {
      const match = signedCitations.entries.find((entry) => entry.arm === cited.arm);
      if (match === undefined) {
        problems.push('signed: citations carry no acceptance hash for arm ' + cited.arm);
        continue;
      }
      if (match.sha256 !== cited.sha256) {
        problems.push('signed: acceptance hash for arm ' + cited.arm + ' is ' + match.sha256 + ' but the draft records ' + cited.sha256);
      }
      if (match.path !== cited.path) {
        problems.push('signed: acceptance path for arm ' + cited.arm + ' is ' + match.path + ' but the draft records ' + cited.path);
      }
    }
    for (const extra of signedCitations.entries) {
      if (!draftCitations.acceptance.some((cited) => cited.arm === extra.arm)) {
        problems.push('signed: citations add arm ' + extra.arm + ', which the draft does not cover');
      }
    }
  }

  if (problems.length > 0) return { ok: false, problems, values: null };
  return {
    ok: true,
    problems,
    values: {
      reviewer,
      arms: [...signedArms].sort(),
      draftSha256,
      d2Manifest: draftCitations.d2Manifest,
      acceptance: draftCitations.acceptance,
    },
  };
}

export function describeDraft(draft, { draftPath, draftSha256 }) {
  const snapshot = draft.coverage.snapshot;
  const lines = [
    'qualification draft ' + draftPath + ' (unsigned: formal false, independentReview.signed false, reviewer null)',
    '  draft sha256 ' + draftSha256,
    '  coverage arms ' + draft.arms.join(', ') + ' (one acceptance hash per primary arm)',
    '  D2 manifest ' + snapshot.path + ' sha256 ' + snapshot.sha256,
    '  snapshot seal ' + snapshot.selfSha256 + ' of source ' + snapshot.sourceCommit + ' (' + snapshot.sourceRef + ')',
  ];
  for (const item of draft.coverage.evidence) {
    const cited = draft.citations.acceptance.find((entry) => entry.arm === item.arm);
    lines.push('  arm ' + item.arm + ' acceptance ' + item.acceptancePath + ' sha256 ' + cited.sha256);
    lines.push('    evaluator ' + item.evaluatorCommit + ' (' + (item.evaluatorDirty ? 'dirty tree' : 'clean tree')
      + ', files ' + item.evaluatorFingerprint + ')');
    lines.push('    package ' + item.packageArchive + ' sha256 ' + item.packageSha256 + ' content ' + item.packageContentSha256);
  }
  lines.push('  this file is not a signature: an independent reviewer signs it, then run');
  lines.push('  node benchmarks/analysis/stage2-qualify.mjs verify --draft ' + draftPath + ' --signed <signed.json>');
  return lines;
}

export function describeSignature({ verification, draftPath, signedPath, draftSha256 }) {
  if (!verification.ok) {
    return ['refused signature ' + signedPath + ' for draft ' + draftPath + ': ' + verification.problems.length + ' field(s) failed']
      .concat(verification.problems.map((problem) => '  - ' + problem));
  }
  const values = verification.values;
  return [
    'verified signature ' + signedPath + ': reviewer ' + values.reviewer + ', arms ' + values.arms.join(', '),
    '  draft sha256 ' + draftSha256,
    '  D2 manifest ' + values.d2Manifest.path + ' sha256 ' + values.d2Manifest.sha256,
    '  acceptance ' + values.acceptance.map((entry) => entry.arm + ' ' + entry.sha256).join(', '),
  ];
}

const CLI_USAGE = [
  'usage: node benchmarks/analysis/stage2-qualify.mjs build --acceptance <acceptance.json> [--acceptance <acceptance.json>]'
    + ' [--arm B] [--arm E] --manifest <D2 manifest> --out <dir> [--json]',
  '       node benchmarks/analysis/stage2-qualify.mjs verify --draft <qualification-draft.json> --signed <signed.json> [--json]',
];

function usageFailure(message) {
  return { exitCode: EXIT.usage, lines: ['usage error: ' + message].concat(CLI_USAGE), problems: [] };
}

function failureFrom(error) {
  if (!(error instanceof Stage2QualifyError)) throw error;
  const lines = [error.message].concat(error.problems.map((problem) => '  - ' + problem));
  if (error.exitCode === EXIT.usage) lines.push(CLI_USAGE[0], CLI_USAGE[1]);
  return { exitCode: error.exitCode, lines, problems: error.problems };
}

/**
 * CLI entry point.
 *
 * build assembles the draft and prints the hashes a reviewer has to sign; verify refuses with exit 3
 * and one line per failing field, so a refused signature can be repaired in one pass. Exit 2 is an
 * invocation error: no command, no --manifest, or a file that does not exist where it was named.
 */
export function main(argv, { root = repo } = {}) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        arm: { type: 'string', multiple: true, default: [] },
        acceptance: { type: 'string', multiple: true, default: [] },
        manifest: { type: 'string' },
        out: { type: 'string' },
        draft: { type: 'string' },
        signed: { type: 'string' },
        json: { type: 'boolean', default: false },
      },
    });
  } catch (error) {
    return usageFailure(error.message);
  }
  const command = parsed.positionals[0];
  if (command === undefined) return usageFailure('a command is required: build or verify');
  if (command !== 'build' && command !== 'verify') {
    return usageFailure('unknown command ' + command + '; expected build or verify');
  }
  if (command === 'build') {
    const values = parsed.values;
    if (values.acceptance.length === 0) return usageFailure('--acceptance <acceptance.json> is required at least once');
    if (values.manifest === undefined) return usageFailure('--manifest <D2 manifest> is required');
    if (values.out === undefined) return usageFailure('--out <dir> is required');
    let built;
    let written;
    try {
      built = buildDraft({
        acceptancePaths: values.acceptance, manifestPath: values.manifest, arms: values.arm, root,
      });
      written = writeDraft({ draft: built.draft, outDir: values.out, root });
    } catch (error) {
      return failureFrom(error);
    }
    const lines = describeDraft(built.draft, { draftPath: written.rel, draftSha256: written.sha256 });
    if (values.json) {
      lines.push(serialize({ draft: written.rel, sha256: written.sha256, record: built.draft }));
    }
    return {
      exitCode: EXIT.ok, lines, draft: written.rel, draftSha256: written.sha256, record: built.draft,
    };
  }
  const values = parsed.values;
  if (values.draft === undefined) return usageFailure('--draft <qualification-draft.json> is required');
  if (values.signed === undefined) return usageFailure('--signed <signed.json> is required');
  let draftFile;
  let signedFile;
  try {
    draftFile = readJsonInside(root, values.draft, 'qualification draft');
    signedFile = readJsonInside(root, values.signed, 'signed qualification record');
  } catch (error) {
    return failureFrom(error);
  }
  const verification = verifySignature({
    draft: draftFile.value,
    draftSha256: draftFile.sha256,
    draftPath: draftFile.rel,
    signed: signedFile.value,
    signedSha256: signedFile.sha256,
    signedPath: signedFile.rel,
  });
  const lines = describeSignature({
    verification, draftPath: draftFile.rel, signedPath: signedFile.rel, draftSha256: draftFile.sha256,
  });
  if (values.json) lines.push(serialize({ draft: draftFile.rel, signed: signedFile.rel, ...verification }));
  return {
    exitCode: verification.ok ? EXIT.ok : EXIT.refusal, lines, verification,
  };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const outcome = main(process.argv.slice(2));
  process.stdout.write(outcome.lines.join('\n') + '\n');
  process.exitCode = outcome.exitCode;
}
