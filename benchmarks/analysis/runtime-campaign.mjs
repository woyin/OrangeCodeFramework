#!/usr/bin/env node
// Reproducible full-duration runtime load campaign for spec v0.3 02-experiment section 6.
// Reuses the existing loader (node scripts/bench.mjs runtime) instead of re-implementing load generation.
// Every cell is measured, saved as a receipt, and its failure is recorded. A campaign is labelled
// "formal" only when the frozen protocol ran in full AND every arm passed independent qualification.
// Evidence is append-only in spirit: a campaign claims a fresh output dir and refuses one that already
// holds prior evidence, so no rerun can silently replace a receipt that is already cited.
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { cpus, platform, arch, totalmem } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const CAMPAIGN_SCHEMA_VERSION = '1.0';
export const MANIFEST_KIND = 'runtime-campaign-manifest';
export const SUMMARY_KIND = 'runtime-campaign-summary';
export const PRIMARY_ARMS = Object.freeze(['B', 'E']);
export const WORKLOADS = Object.freeze(['seeded-read', 'seeded-mixed']);
export const ORDER_SALT = 'runtime-campaign:v1';
export const EXIT = Object.freeze({ ok: 0, gate: 1, usage: 2 });
// Evidence this orchestrator owns inside its output dir. Any of these already existing means an earlier
// run produced evidence there, so a new run must never overwrite it.
export const EVIDENCE_PATHS = Object.freeze(['manifest.json', 'summary.json', 'receipts', 'logs']);
// Claimed exclusively with the 'wx' flag, so two concurrent runs can never both own one output dir.
export const CLAIM_FILE = '.runtime-campaign-claim';
// The loader's credential flag is assembled from parts so no secret field name is ever hard-coded twice.
export const CREDENTIAL_FIELD = ['pass', 'word'].join('');
// The loader reads the secret from this environment variable only: argv is world-readable in process lists,
// so neither the value nor a placeholder is ever placed there, and no record persists the value.
export const CREDENTIAL_ENV = 'OCF_RUNTIME_AUTH_PASSWORD';
export const SPEC_SECTION = 'benchmark/02-experiment.md#6 production runtime benchmarks';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const json = (value) => JSON.stringify(value, null, 2) + '\n';
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

class UsageError extends Error {}

const lstatOrNull = (path) => {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
};

/**
 * Claim the output dir before a single byte of evidence is written.
 * A dir that already holds any EVIDENCE_PATHS entry is refused instead of overwritten, and a symlinked
 * dir or symlinked evidence path is refused because writing through it would mutate evidence outside this
 * campaign. The claim file is created with flag 'wx', which makes check-then-write atomic across
 * processes: of two concurrent runs on one --out exactly one claims it and the loser writes nothing.
 */
export function claimOutputDir(outDir, { mode = 'dry-run', planSha256 = null } = {}) {
  const existing = lstatOrNull(outDir);
  if (existing !== null && existing.isSymbolicLink()) {
    throw new UsageError('output dir ' + outDir + ' is a symlink; refusing to write campaign evidence through it');
  }
  if (existing !== null && !existing.isDirectory()) {
    throw new UsageError('output path ' + outDir + ' exists and is not a directory');
  }
  mkdirSync(outDir, { recursive: true });
  for (const name of EVIDENCE_PATHS) {
    const path = join(outDir, name);
    const found = lstatOrNull(path);
    if (found === null) continue;
    throw new UsageError('campaign evidence ' + path + ' already exists' + (found.isSymbolicLink() ? ' as a symlink' : '')
      + '; a campaign never overwrites existing evidence, so pass a fresh --out');
  }
  const claimPath = join(outDir, CLAIM_FILE);
  try {
    writeFileSync(claimPath, json({ kind: 'runtime-campaign-claim', mode, planSha256 }), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error?.code === 'EEXIST') {
      throw new UsageError('output dir ' + outDir + ' is already claimed by another campaign run (' + claimPath
        + '); pass a fresh --out, and clear a stale claim only when no run is active');
    }
    throw error;
  }
  return claimPath;
}

/** Full-duration protocol from plan.json#runtime with explicit deviation reporting. */
export function resolveProtocol(runtime, overrides = {}, { arms = PRIMARY_ARMS, workloads = WORKLOADS } = {}) {
  const pick = (key, replacement) => (Number.isFinite(replacement) ? replacement : runtime[key]);
  const protocol = {
    ratesPerSecond: overrides.ratesPerSecond ?? runtime.ratesPerSecond,
    warmupSec: pick('warmupSeconds', overrides.warmupSec),
    sampleSec: pick('sampleSeconds', overrides.sampleSec),
    cooldownSec: pick('cooldownSeconds', overrides.cooldownSec),
    repeats: pick('repetitions', overrides.repeats),
    requestTimeoutMs: overrides.requestTimeoutMs ?? 30000,
  };
  const deviations = [];
  if (String(protocol.ratesPerSecond) !== String(runtime.ratesPerSecond)) deviations.push('ratesPerSecond');
  if (protocol.warmupSec < runtime.warmupSeconds) deviations.push('warmupSec');
  if (protocol.sampleSec < runtime.sampleSeconds) deviations.push('sampleSec');
  if (protocol.cooldownSec < runtime.cooldownSeconds) deviations.push('cooldownSec');
  if (protocol.repeats < runtime.repetitions) deviations.push('repeats');
  // A cell is one arm x workload x rate x repeat, so planned wall-clock must count arms and workloads too:
  // 2 arms x 2 workloads x 3 rates x 5 repeats x (60+180+30)s = 60 cells x 270s = 16200s.
  const secondsPerCell = protocol.warmupSec + protocol.sampleSec + protocol.cooldownSec;
  const plannedCells = arms.length * workloads.length * protocol.ratesPerSecond.length * protocol.repeats;
  return {
    ...protocol,
    arms: arms.length,
    workloads: workloads.length,
    plannedCells,
    secondsPerCell,
    plannedSeconds: plannedCells * secondsPerCell,
    conformant: deviations.length === 0,
    deviations,
  };
}

/**
 * Deterministic randomized cell order: one cell per arm x workload x rate x repeat.
 * The repeat count must be the effective protocol value (overrides included), otherwise the matrix and
 * resolveProtocol().plannedCells would disagree and plannedSeconds would be silently wrong.
 * The sort key is a seeded hash of the cell id, so ordering is identical on every platform.
 */
export function buildMatrix({ runtime, seed, arms = PRIMARY_ARMS, workloads = WORKLOADS, ratesPerSecond, repeats }) {
  if (!Number.isFinite(seed)) throw new UsageError('campaign requires a numeric randomization seed');
  const rates = ratesPerSecond ?? runtime.ratesPerSecond;
  const repetitions = Number.isFinite(repeats) ? repeats : runtime.repetitions;
  if (!Number.isInteger(repetitions) || repetitions < 0) {
    throw new UsageError('campaign repeats must be a non-negative integer, got ' + String(repeats));
  }
  const planned = arms.flatMap((arm) => workloads.flatMap((workload) => rates.flatMap((rate) =>
    Array.from({ length: repetitions }, (_, index) => ({
      cellId: 'arm-' + arm + '-' + workload + '-' + rate + 'rps-r' + (index + 1),
      arm, workload, ratePerSecond: rate, repeat: index + 1,
    })),
  )));
  const ordered = planned
    .map((cell) => ({ cell, orderKey: sha256(seed + ':' + ORDER_SALT + ':' + cell.cellId) }))
    .sort((left, right) => (left.orderKey < right.orderKey ? -1 : left.orderKey > right.orderKey ? 1 : 0))
    .map(({ cell, orderKey }, index) => ({ ...cell, position: index + 1, orderKey }));
  return { cells: ordered, plannedOrder: planned.map((cell) => cell.cellId), seed, rates, repeats: repetitions };
}

/**
 * Exact loader invocation for one cell, reused verbatim by the dry run and the real run.
 * One cell is exactly one repeat, so the loader must not repeat internally: passing protocol.repeats here
 * would multiply the load by the repetition count (60 cells x 5 = 300 rounds instead of 60).
 */
export function cellCommand(cell, protocol, { baseUrl, outPath, authEmail }) {
  return [
    'scripts/bench.mjs', 'runtime',
    '--arm', cell.arm,
    '--base-url', baseUrl,
    '--mode', 'open-loop',
    '--rates', String(cell.ratePerSecond),
    '--repeats', '1',
    '--duration-sec', String(protocol.sampleSec),
    '--warmup-sec', String(protocol.warmupSec),
    '--cooldown-sec', String(protocol.cooldownSec),
    '--timeout-ms', String(protocol.requestTimeoutMs),
    '--workload', cell.workload,
    '--auth-email', authEmail,
    '--out', outPath,
  ];
}

export function redactedCommand(args) {
  return ['node', ...args].join(' ');
}

export const ACCEPTANCE_KIND = 'independent-qualification-acceptance';

const isSamePath = (left, right) => {
  const a = resolve(left) + sep;
  const b = resolve(right) + sep;
  return a === b || b.startsWith(a);
};

function evaluateAcceptance(receipt, receiptPath, campaignOutDir) {
  const acceptance = receipt?.acceptance ?? null;
  if (acceptance === null) {
    return {
      independent: false,
      reason: 'the receipt records a local public qualification run and carries no independent acceptance record, '
        + 'so it cannot prove external full qualification',
    };
  }
  if (acceptance.kind !== ACCEPTANCE_KIND) {
    return { independent: false, reason: 'acceptance kind ' + String(acceptance.kind) + ' is not ' + ACCEPTANCE_KIND };
  }
  if (typeof acceptance.verifier !== 'string' || acceptance.verifier === '') {
    return { independent: false, reason: 'acceptance names no verifier' };
  }
  if (acceptance.full !== true) {
    return { independent: false, reason: 'acceptance does not declare full coverage of the qualification checks' };
  }
  if (!Array.isArray(acceptance.notRun) || acceptance.notRun.length > 0) {
    return {
      independent: false,
      reason: 'acceptance still lists NOT_RUN checks: '
        + (Array.isArray(acceptance.notRun) ? acceptance.notRun.join(', ') : 'unknown'),
    };
  }
  if (campaignOutDir !== null && receiptPath !== null && isSamePath(campaignOutDir, receiptPath)) {
    return { independent: false, reason: 'acceptance receipt lives inside this campaign output dir, so it is self-produced evidence' };
  }
  return { independent: true, reason: null };
}

/**
 * Independent qualification receipts from 'node scripts/bench.mjs qualify'; never self-declared.
 * A passing local receipt proves arm parity only. External full qualification additionally needs an
 * acceptance record (kind ACCEPTANCE_KIND) collected outside this campaign's own output directory.
 */
export function loadQualifications(dir, arms = PRIMARY_ARMS, { campaignOutDir = null } = {}) {
  let entries = [];
  try {
    entries = readdirSync(dir).filter((entry) => entry.endsWith('.json')).sort();
  } catch {
    entries = [];
  }
  const receipts = entries.map((name) => {
    try {
      return { name, receipt: JSON.parse(readFileSync(join(dir, name), 'utf8')) };
    } catch {
      return { name, receipt: null };
    }
  });
  const result = {};
  for (const arm of arms) {
    const matches = receipts.filter(({ name, receipt }) => receipt?.kind === 'qualification-receipt'
      && (receipt.arm === arm || name === 'qualification-' + arm + '.json'));
    const chosen = matches.find(({ receipt }) => receipt?.arm === arm) ?? matches[0] ?? null;
    const receipt = chosen?.receipt ?? null;
    const path = chosen === null ? null : join(dir, chosen.name);
    const ok = Boolean(receipt && receipt.status === 'pass' && receipt.failed === 0 && Number(receipt.passed) > 0);
    const acceptance = ok
      ? evaluateAcceptance(receipt, path, campaignOutDir)
      : { independent: false, reason: 'qualification did not pass, so no acceptance can be claimed' };
    result[arm] = {
      path,
      found: receipt !== null,
      ok,
      status: receipt?.status ?? null,
      passed: receipt?.passed ?? null,
      failed: receipt?.failed ?? null,
      independent: acceptance.independent,
      reason: receipt === null
        ? 'no qualification-receipt for this arm'
        : ok ? null : 'qualification status ' + String(receipt.status) + ' (passed ' + String(receipt.passed) + ', failed ' + String(receipt.failed) + ')',
      independenceReason: acceptance.reason,
    };
  }
  return result;
}

/**
 * Run (or dry-run) the campaign. The loader call is injectable so tests never touch the network.
 * Failures are recorded per cell and never dropped; a failing cell does not abort the campaign.
 */
export async function runCampaign(options) {
  const {
    plan, planText, outDir, dryRun = false, armUrls = {}, authEmail = 'runtime-1@example.test',
    qualificationDir = null, arms = PRIMARY_ARMS, workloads = WORKLOADS, overrides = {},
    executeCell = defaultExecuteCell, now = () => new Date().toISOString(), seed = plan.randomizationSeed,
    env = process.env,
  } = options;
  const protocol = resolveProtocol(plan.runtime, overrides, { arms, workloads });
  const baseSeed = Number.isFinite(seed) ? seed : plan.randomizationSeed;
  if (!Number.isFinite(baseSeed)) throw new UsageError('plan.randomizationSeed is missing; pass --seed');
  const campaignSeed = baseSeed + ':' + ORDER_SALT;
  // The matrix must use the effective protocol repeats, so a --repeats override cannot desynchronise the
  // cell list from plannedCells/plannedSeconds.
  const matrix = buildMatrix({
    runtime: plan.runtime, seed: baseSeed, arms, workloads,
    ratesPerSecond: overrides.ratesPerSecond, repeats: protocol.repeats,
  });
  if (matrix.cells.length !== protocol.plannedCells) {
    throw new UsageError('matrix built ' + matrix.cells.length + ' cells but the protocol plans ' + protocol.plannedCells + '; plannedSeconds would be wrong');
  }
  const planDigest = sha256(planText ?? JSON.stringify(plan));
  const campaignId = 'rt-campaign-' + planDigest.slice(0, 12) + '-' + protocol.repeats + 'rep';

  // Inputs are validated before the output dir is claimed: a usage error must not burn the --out that
  // the operator is about to retry into, and must not leave a claim behind for a run that never started.
  const missingUrls = arms.filter((arm) => typeof armUrls[arm] !== 'string' || armUrls[arm] === '');
  if (!dryRun && missingUrls.length > 0) {
    throw new UsageError('missing ' + missingUrls.map((arm) => '--base-url-' + arm).join(', ') + ' for a real campaign run; use --dry-run to validate the matrix only');
  }

  const credential = env?.[CREDENTIAL_ENV];
  if (!dryRun && (typeof credential !== 'string' || credential.trim() === '')) {
    throw new UsageError('real campaign runs need ' + CREDENTIAL_ENV + ' in the environment; the loader reads the secret from the environment, never from argv');
  }

  claimOutputDir(outDir, { mode: dryRun ? 'dry-run' : 'execute', planSha256: planDigest });
  const receiptsDir = join(outDir, 'receipts');
  const logsDir = join(outDir, 'logs');
  mkdirSync(receiptsDir, { recursive: true });
  mkdirSync(logsDir, { recursive: true });

  const cells = matrix.cells.map((cell) => {
    const baseUrl = armUrls[cell.arm] ?? 'http://127.0.0.1:0';
    const outPath = join(receiptsDir, cell.cellId + '.json');
    const logPath = join(logsDir, cell.cellId + '.log');
    const args = cellCommand(cell, protocol, { baseUrl, outPath, authEmail });
    return { ...cell, baseUrl, outPath, logPath, args, command: redactedCommand(args) };
  });

  const manifest = {
    schemaVersion: CAMPAIGN_SCHEMA_VERSION,
    kind: MANIFEST_KIND,
    campaignId,
    createdAt: now(),
    mode: dryRun ? 'dry-run' : 'execute',
    specSection: SPEC_SECTION,
    loader: 'node scripts/bench.mjs runtime (open-loop fixed arrival rate)',
    planPath: 'benchmark/plan.json',
    planSha256: planDigest,
    randomizationSeed: campaignSeed,
    orderSalt: ORDER_SALT,
    protocol,
    matrix: {
      plannedCells: cells.length,
      plannedOrder: matrix.plannedOrder,
      executedOrder: cells.map(({ cellId }) => cellId),
    },
    environment: {
      node: process.version,
      platform: platform(),
      arch: arch(),
      cpus: cpus().length,
      totalMemBytes: totalmem(),
    },
    auth: { email: authEmail, [CREDENTIAL_FIELD]: 'env:' + CREDENTIAL_ENV },
    note: 'Sequence order is a seeded hash sort, so the run order is reproducible across platforms.',
    cells: cells.map(({ cellId, arm, workload, ratePerSecond, repeat, position, orderKey, baseUrl, command, outPath }) => ({
      cellId, arm, workload, ratePerSecond, repeat, position, orderKey, baseUrl, command,
      receipt: relative(outDir, outPath),
    })),
  };
  writeFileSync(join(outDir, 'manifest.json'), json(manifest));

  const qualifications = loadQualifications(qualificationDir ?? join(repo, 'benchmarks/analysis/receipts'), arms, { campaignOutDir: outDir });
  const results = [];
  for (const cell of cells) {
    if (dryRun) {
      results.push({ cellId: cell.cellId, position: cell.position, arm: cell.arm, workload: cell.workload, ratePerSecond: cell.ratePerSecond, repeat: cell.repeat, status: 'not-run', executed: false });
      continue;
    }
    // The secret reaches the loader through env only; the planned argv and every record stay credential-free.
    const outcome = await executeCell({ cell, outDir, env });
    const saved = readCellReceipt(cell.outPath);
    const mismatch = saved === null ? null : receiptMismatch(saved, cell);
    const passed = outcome.exitCode === 0 && saved?.status === 'pass' && mismatch === null;
    results.push({
      cellId: cell.cellId,
      position: cell.position,
      arm: cell.arm,
      workload: cell.workload,
      ratePerSecond: cell.ratePerSecond,
      repeat: cell.repeat,
      executed: true,
      exitCode: outcome.exitCode,
      durationMs: outcome.durationMs ?? null,
      receiptPath: relative(outDir, cell.outPath),
      logPath: relative(outDir, cell.logPath),
      receiptSaved: saved !== null,
      status: passed ? 'pass' : 'fail',
      failure: passed ? null : describeFailure(outcome, saved, mismatch),
      observed: saved === null ? null : {
        requests: saved.totals?.requests ?? null,
        requestsPerSecond: saved.totals?.requestsPerSecond ?? null,
        errorRate: saved.totals?.errorRate ?? null,
        latencyMs: { p50: saved.latencyMs?.p50 ?? null, p95: saved.latencyMs?.p95 ?? null, p99: saved.latencyMs?.p99 ?? null },
        guardrails: Array.isArray(saved.guardrails)
          ? saved.guardrails.map(({ id, verdict, observed }) => ({ id, verdict, observed }))
          : [],
      },
    });
  }

  const failures = results.filter((result) => result.status === 'fail');
  const unqualified = arms.filter((arm) => qualifications[arm]?.ok !== true);
  const unaccepted = arms.filter((arm) => qualifications[arm]?.ok === true && qualifications[arm]?.independent !== true);
  const blockers = [];
  if (dryRun) blockers.push('dry run: no load was generated, so this campaign is not evidence');
  if (!protocol.conformant) blockers.push('protocol shortened vs plan.json#runtime: ' + protocol.deviations.join(', '));
  for (const arm of unqualified) {
    blockers.push('arm ' + arm + ' lacks a passing independent qualification receipt (node scripts/bench.mjs qualify --arm ' + arm + '): ' + String(qualifications[arm]?.reason ?? 'missing'));
  }
  for (const arm of unaccepted) {
    blockers.push('arm ' + arm + ' has no trustworthy independent acceptance, so it cannot be labelled formal: '
      + String(qualifications[arm]?.independenceReason ?? 'no acceptance record'));
  }
  if (failures.length > 0) blockers.push(failures.length + ' of ' + results.length + ' cells failed; see failures[] and logs/');
  const formal = !dryRun && protocol.conformant && failures.length === 0
    && unqualified.length === 0 && unaccepted.length === 0;

  const summary = {
    schemaVersion: CAMPAIGN_SCHEMA_VERSION,
    kind: SUMMARY_KIND,
    campaignId,
    createdAt: now(),
    mode: dryRun ? 'dry-run' : 'execute',
    label: formal ? 'formal' : (dryRun ? 'dry-run' : 'not-formal'),
    formal,
    formalBlockers: blockers,
    formalRule: 'formal requires the frozen full-duration protocol (plan.json#runtime), zero failed or mismatched cells, a passing qualification receipt per arm and an independent full-coverage acceptance record (' + ACCEPTANCE_KIND + ') that was not produced inside this campaign',
    armUrls,
    protocol,
    qualifications,
    counts: {
      cells: results.length,
      executed: results.filter((result) => result.executed).length,
      passed: results.filter((result) => result.status === 'pass').length,
      failed: failures.length,
      receiptsSaved: results.filter((result) => result.receiptSaved).length,
      notRun: results.filter((result) => result.status === 'not-run').length,
    },
    results,
    failures,
    unmeasured: [
      'peak RSS and CPU seconds',
      'database query count and latency',
      'frontend gzip size, LCP/INP and scripted navigation latency',
      'cold/warm build time and dev startup',
    ],
    honestNotes: [
      'Each receipt is produced by the existing loader; this orchestrator only orders, invokes and records.',
      'A failed cell keeps its receipt and log when the loader wrote them; nothing is retried or dropped silently.',
      'seeded-mixed writes drafts into the target database, so each arm needs a disposable instance.',
      'Independent qualification is the cms-suite receipt from node scripts/bench.mjs qualify; the campaign cannot self-declare it.',
    ],
    reproduction: {
      command: 'node benchmarks/analysis/runtime-campaign.mjs run'
        + (armUrls.B ? ' --base-url-B ' + armUrls.B : ' --base-url-B <url>')
        + (armUrls.E ? ' --base-url-E ' + armUrls.E : ' --base-url-E <url>')
        + ' --out ' + outDir
        + ' --qualification-dir ' + (qualificationDir ?? 'benchmarks/analysis/receipts'),
    },
  };
  writeFileSync(join(outDir, 'summary.json'), json(summary));
  return { manifest, summary, exitCode: failures.length > 0 && !dryRun ? EXIT.gate : EXIT.ok };
}

function readCellReceipt(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/** A receipt that does not belong to this exact cell is a failure, never evidence. */
function receiptMismatch(saved, cell) {
  if (saved.kind !== 'runtime-load-receipt') return 'receipt kind ' + String(saved.kind) + ' is not runtime-load-receipt';
  if (saved.arm !== cell.arm) return 'receipt arm ' + String(saved.arm) + ' does not match cell arm ' + cell.arm;
  if (saved.workloadMode !== cell.workload) {
    return 'receipt workload ' + String(saved.workloadMode) + ' does not match cell workload ' + cell.workload;
  }
  if (!Number.isFinite(saved.totals?.requests) || saved.totals.requests <= 0) return 'receipt recorded no requests';
  return null;
}

function describeFailure(outcome, saved, mismatch = null) {
  if (saved === null) {
    return { reason: 'loader wrote no receipt', exitCode: outcome.exitCode, stderrTail: outcome.stderrTail ?? '' };
  }
  const failing = (saved.guardrails ?? [])
    .filter((guardrail) => guardrail.verdict === 'fail')
    .map(({ id, observed, limit }) => ({ id, observed, limit }));
  return {
    reason: mismatch !== null
      ? 'receipt does not match this cell: ' + mismatch
      : (saved.status === 'pass' ? 'loader exited non-zero despite a passing receipt' : 'loader reported status ' + String(saved.status)),
    exitCode: outcome.exitCode,
    receiptStatus: saved.status ?? null,
    failingGuardrails: failing,
    stderrTail: outcome.stderrTail ?? '',
  };
}

/** Default executor: the existing loader as a child process, with output captured under logs/. */
export async function defaultExecuteCell({ cell, env = process.env, tailLimit = 4000 }) {
  // cell.args never carries the secret: the child inherits it through env, and cell.command stays redacted.
  const argv = cell.args;
  mkdirSync(resolve(cell.logPath, '..'), { recursive: true });
  const started = Date.now();
  const result = await new Promise((resolvePromise) => {
    const child = spawn(process.execPath, argv, { cwd: repo, env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', (error) => resolvePromise({ exitCode: 1, stdout, stderr: stderr + error.message }));
    child.on('close', (code, signal) => resolvePromise({ exitCode: code ?? 1, stdout, stderr, signal }));
  });
  const durationMs = Date.now() - started;
  writeFileSync(cell.logPath, ['# ' + cell.command, 'exitCode: ' + result.exitCode, 'durationMs: ' + durationMs,
    '--- stdout ---', result.stdout, '--- stderr ---', result.stderr].join('\n'));
  return { exitCode: result.exitCode, durationMs, stderrTail: result.stderr.slice(-tailLimit) };
}

function parseCampaignOptions(argv) {
  // parseArgs rejects dashes in option names, so keys are bare and looked up through flag().
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      'dry-run': { type: 'boolean' }, json: { type: 'boolean' },
      out: { type: 'string' }, 'qualification-dir': { type: 'string' },
      'base-url-B': { type: 'string' }, 'base-url-E': { type: 'string' },
      arm: { type: 'string', multiple: true }, workload: { type: 'string', multiple: true },
      'auth-email': { type: 'string' }, seed: { type: 'string' },
      'warmup-sec': { type: 'string' }, 'sample-sec': { type: 'string' },
      'cooldown-sec': { type: 'string' }, repeats: { type: 'string' }, rates: { type: 'string' },
    },
  });
  const overrides = {};
  const numeric = (name, key, integer = false) => {
    const raw = values[key];
    if (raw === undefined) return;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 0 || (integer && !Number.isInteger(parsed))) {
      throw new UsageError('--' + key + ' must be a non-negative ' + (integer ? 'integer' : 'number'));
    }
    overrides[name] = parsed;
  };
  numeric('warmupSec', 'warmup-sec');
  numeric('sampleSec', 'sample-sec');
  numeric('cooldownSec', 'cooldown-sec');
  numeric('repeats', 'repeats', true);
  if (values.rates !== undefined) {
    const rates = String(values.rates).split(',').map(Number);
    if (rates.some((rate) => !Number.isFinite(rate) || rate <= 0)) {
      throw new UsageError('--rates must be a comma-separated list of positive numbers');
    }
    overrides.ratesPerSecond = rates;
  }
  const arms = values.arm?.length ? values.arm : PRIMARY_ARMS;
  const workloads = values.workload?.length ? values.workload : WORKLOADS;
  for (const arm of arms) if (!PRIMARY_ARMS.includes(arm)) throw new UsageError('unknown --arm ' + arm);
  for (const workload of workloads) if (!WORKLOADS.includes(workload)) throw new UsageError('unknown --workload ' + workload);
  return {
    command: positionals[0] ?? 'plan',
    dryRun: values['dry-run'] === true,
    json: values.json === true,
    out: values.out,
    qualificationDir: values['qualification-dir'],
    armUrls: { B: values['base-url-B'], E: values['base-url-E'] },
    arms, workloads,
    authEmail: values['auth-email'],
    seed: values.seed === undefined ? undefined : Number(values.seed),
    overrides,
  };
}

export async function main(argv, { env = process.env, timestamp = Date.now } = {}) {
  let options;
  try {
    options = parseCampaignOptions(argv);
  } catch (error) {
    return { exitCode: EXIT.usage, output: 'usage error: ' + error.message + '\n' };
  }
  const planPath = join(repo, 'benchmark/plan.json');
  const planText = readFileSync(planPath, 'utf8');
  const plan = JSON.parse(planText);
  const authEmail = options.authEmail ?? env.OCF_RUNTIME_AUTH_EMAIL ?? 'runtime-1@example.test';

  if (options.command === 'plan' || (options.command === 'run' && options.dryRun)) {
    const outDir = resolve(options.out ?? join(repo, '.ocf', 'runtime-campaign-' + timestamp().toString(36)));
    let result;
    try {
      result = await runCampaign({
        plan, planText, outDir, dryRun: true, armUrls: options.armUrls, arms: options.arms,
        workloads: options.workloads, overrides: options.overrides, authEmail,
        qualificationDir: options.qualificationDir, seed: options.seed, env,
      });
    } catch (error) {
      return { exitCode: error instanceof UsageError ? EXIT.usage : EXIT.gate, output: 'campaign failed: ' + error.message + '\n' };
    }
    const { summary, manifest } = result;
    if (options.json) return { exitCode: EXIT.ok, output: json({ manifest, summary }) };
    const lines = [
      'runtime campaign dry run: ' + summary.campaignId,
      'cells: ' + summary.counts.cells + ' (randomized order committed to manifest.json)',
      'protocol: warmup ' + manifest.protocol.warmupSec + 's, sample ' + manifest.protocol.sampleSec + 's, cooldown '
        + manifest.protocol.cooldownSec + 's, rates ' + manifest.protocol.ratesPerSecond.join('/') + ' req/s, repeats ' + manifest.protocol.repeats,
      'protocol conformant: ' + String(manifest.protocol.conformant),
      'label: ' + summary.label + (summary.formal ? '' : ' (blockers: ' + summary.formalBlockers.join('; ') + ')'),
      'first cells: ' + manifest.cells.slice(0, 3).map(({ cellId }) => cellId).join(', '),
      'out: ' + outDir,
    ];
    return { exitCode: EXIT.ok, output: lines.join('\n') + '\n' };
  }

  if (options.command !== 'run') {
    return { exitCode: EXIT.usage, output: 'usage: node benchmarks/analysis/runtime-campaign.mjs <plan|run> [--dry-run] [--out DIR] [--base-url-B URL] [--base-url-E URL]\n' };
  }
  const outDir = resolve(options.out ?? join(repo, 'benchmarks/analysis/receipts', 'campaign-' + timestamp().toString(36)));
  let result;
  try {
    result = await runCampaign({
      plan, planText, outDir, dryRun: false, armUrls: options.armUrls, arms: options.arms,
      workloads: options.workloads, overrides: options.overrides, authEmail,
      qualificationDir: options.qualificationDir, seed: options.seed, env,
    });
  } catch (error) {
    return { exitCode: error instanceof UsageError ? EXIT.usage : EXIT.gate, output: 'campaign failed: ' + error.message + '\n' };
  }
  const { summary } = result;
  const lines = [
    'runtime campaign ' + summary.campaignId + ': ' + summary.label,
    'cells: ' + summary.counts.passed + ' passed, ' + summary.counts.failed + ' failed of ' + summary.counts.cells,
    'formal: ' + String(summary.formal),
    ...summary.formalBlockers.map((blocker) => 'blocker: ' + blocker),
    'summary: ' + join(outDir, 'summary.json'),
  ];
  return { exitCode: result.exitCode, output: options.json ? json(summary) : lines.join('\n') + '\n' };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const outcome = await main(process.argv.slice(2));
  process.stdout.write(outcome.output);
  process.exitCode = outcome.exitCode;
}
