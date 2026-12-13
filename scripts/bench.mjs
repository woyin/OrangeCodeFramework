#!/usr/bin/env node
// OCF benchmark harness CLI (milestone M6 empirical evidence and M7 release evidence).
//
// Commands
//   prepare   validate plan.json, run.schema.json, tasks.json and arm workspaces
//   qualify   run the independent CMS acceptance suite for one arm
//   pilot     validate, or refuse, the preregistered Stage-1 pilot matrix
//   run       validate, or refuse, the full scored experiment matrix
//   runtime   measure real HTTP throughput and latency for one arm
//   report    aggregate real receipts into the templates/report.md structure
//
// Honesty rules enforced here:
//   1. no paid model run starts without --approve-spend and MODEL_API_KEY, and this
//      program never drives a model itself; a real stage stops at a NOT_RUN report;
//   2. a refusal writes a structured NOT_RUN report that lists missing prerequisites;
//   3. synthetic fixtures must stay status "not_run" with null usage and null cost;
//   4. the report labels every unexecuted stage NOT_RUN and claims no advantage.

import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import addFormats from 'ajv-formats';
import Ajv2020 from 'ajv/dist/2020.js';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const RECEIPT_SCHEMA_VERSION = '1.0';
const EXIT = Object.freeze({ ok: 0, gate: 1, usage: 2, refused: 3 });
const PILOT_REQUIRED_ARMS = Object.freeze(['B', 'E', 'E-no-context']);
const KNOWN_ARMS = Object.freeze(['A', 'B', 'C', 'D', 'E', 'F', 'E-no-context']);
const PRIMARY_ARMS = Object.freeze(['B', 'E']);
const MAX_EVALUATOR_MS = 900000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10000;
const API_PREFIX = '/api/v1';

const DEFAULT_PATHS = Object.freeze({
  plan: 'benchmark/plan.json',
  runSchema: 'benchmark/run.schema.json',
  tasks: 'benchmark/tasks.json',
  evaluator: 'benchmarks/evaluator/cms-suite.mjs',
  fixtures: 'benchmarks/analysis/fixtures',
  receipts: 'benchmarks/analysis/receipts',
  report: 'benchmarks/analysis/report.md',
});

const ARM_INFO = Object.freeze({
  B: { dir: 'benchmarks/apps/arm-b', tier: 'Mandatory primary control' },
  E: { dir: 'benchmarks/apps/arm-e', tier: 'Mandatory primary treatment' },
  'E-no-context': { dir: 'benchmarks/apps/arm-e-no-context', tier: 'Mandatory ablation' },
  C: { dir: 'benchmarks/apps/arm-c', tier: 'Optional Stage-2 factorial (OrangeView frontend)' },
  D: { dir: 'benchmarks/apps/arm-d', tier: 'Optional Stage-2 factorial (OrangeServe backend)' },
  A: { dir: 'benchmarks/apps/arm-a', tier: 'Optional secondary descriptive baseline' },
  F: { dir: 'benchmarks/apps/arm-f', tier: 'Optional secondary ecosystem challenger' },
});

export const USAGE = [
  'Usage: node scripts/bench.mjs <command> [options]',
  '',
  'Commands',
  '  prepare                                    validate plan, run schema, tasks, arm workspaces',
  '  qualify --arm <B|E> --base-url <url> [--out <path>] [--timeout-ms <ms>]',
  '                                             run the CMS acceptance suite and store a receipt',
  '  pilot --dry-run [--fixtures <dir>] [--plan <path>]',
  '                                             validate the pilot matrix and mock trace fixtures',
  '  pilot [--approve-spend] [--json]           refuse or record paid execution prerequisites',
  '  run --dry-run [--include-optional]         validate the full scored matrix and ceilings',
  '  run [--approve-spend] [--json]             refuse or record paid execution prerequisites',
  '  runtime --arm <B|E> --base-url <url> [--duration-sec 5] [--concurrency 8] [--out <path>]',
  '          [--mode closed-loop|open-loop] [--rates 50,100,200] [--repeats 1]',
  '          [--warmup-sec 0] [--cooldown-sec 0] [--workload smoke|seeded-read|seeded-mixed]',
  '                                             measure real HTTP throughput and latency',
  '  report [--input-dir <dir>] [--output <path>]',
  '                                             aggregate receipts into the report template',
  '',
  'Options: --json prints the structured report to stdout.',
  '',
  'Exit codes',
  '  0  success (dry run passed or the measurement met its guardrail)',
  '  1  validation or measurement gate failed',
  '  2  usage error',
  '  3  refused: paid model execution needs owner approval and credentials (NOT_RUN)',
].join('\n');

class UsageError extends Error {}

class GateError extends Error {
  constructor(message, details) {
    super(message);
    this.details = details;
  }
}

// --------------------------------------------------------------- utilities ----

function camel(flag) {
  return flag.slice(2).replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase());
}

function parseOptions(argv, spec) {
  const flags = spec.flags ?? [];
  const values = spec.values ?? [];
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith('--')) throw new UsageError('unexpected argument: ' + argument);
    const equals = argument.indexOf('=');
    const flag = equals === -1 ? argument : argument.slice(0, equals);
    const inline = equals === -1 ? undefined : argument.slice(equals + 1);
    if (flags.includes(flag)) {
      if (inline !== undefined) throw new UsageError(flag + ' does not take a value');
      options[camel(flag)] = true;
      continue;
    }
    if (!values.includes(flag)) throw new UsageError('unknown option: ' + flag);
    let value = inline;
    if (value === undefined) {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) throw new UsageError(flag + ' requires a value');
      value = next;
      index += 1;
    }
    if (value.trim() === '') throw new UsageError(flag + ' requires a non-empty value');
    options[camel(flag)] = value;
  }
  return options;
}

function requireOption(value, flag) {
  if (value === undefined) throw new UsageError(flag + ' is required');
  return value;
}

function requireArm(value, allowed) {
  if (value === undefined) throw new UsageError('--arm is required (' + allowed.join('|') + ')');
  if (!allowed.includes(value)) throw new UsageError('--arm must be one of ' + allowed.join(', ') + ', got ' + value);
  return value;
}

function numberOption(value, flag, fallback, limits = {}) {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new UsageError(flag + ' must be a number, got ' + value);
  if (limits.integer === true && !Number.isInteger(parsed)) throw new UsageError(flag + ' must be an integer, got ' + value);
  if (limits.min !== undefined && parsed < limits.min) throw new UsageError(flag + ' must be >= ' + limits.min + ', got ' + value);
  if (limits.max !== undefined && parsed > limits.max) throw new UsageError(flag + ' must be <= ' + limits.max + ', got ' + value);
  return parsed;
}

function absolute(path) {
  return resolve(REPO_ROOT, path);
}

function repoPath(path) {
  return relative(REPO_ROOT, path).split('\\').join('/');
}

/** Keeps a readable, traceable location for paths outside the repository. */
function displayPath(path) {
  const nested = repoPath(path);
  return nested.startsWith('..') ? path : nested;
}

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function sha256(text) {
  return 'sha256:' + createHash('sha256').update(text, 'utf8').digest('hex');
}

function round(value, digits = 3) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

async function readJsonFile(path, label) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    throw new GateError(label + ': cannot read ' + path + ' (' + (error.code ?? error.message) + ')', { path });
  }
  try {
    return { value: JSON.parse(text), text };
  } catch (error) {
    throw new GateError(label + ': invalid JSON in ' + path + ': ' + error.message, { path });
  }
}

async function writeJsonFile(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

async function loadPlan(path) {
  const absolutePath = absolute(path ?? DEFAULT_PATHS.plan);
  const parsed = await readJsonFile(absolutePath, 'plan');
  return { plan: parsed.value, text: parsed.text, path: absolutePath };
}

async function loadTasks(path) {
  const absolutePath = absolute(path ?? DEFAULT_PATHS.tasks);
  const parsed = await readJsonFile(absolutePath, 'tasks');
  if (!Array.isArray(parsed.value)) throw new GateError('tasks: expected a JSON array in ' + absolutePath, { path: absolutePath });
  return { tasks: parsed.value, text: parsed.text, path: absolutePath };
}

async function loadRunSchema(path) {
  const absolutePath = absolute(path ?? DEFAULT_PATHS.runSchema);
  const parsed = await readJsonFile(absolutePath, 'run schema');
  const ajv = addFormats(new Ajv2020({ allErrors: true, strict: false }));
  try {
    const validate = ajv.compile(parsed.value);
    return { path: absolutePath, schema: parsed.value, validate, ajv };
  } catch (error) {
    throw new GateError('run schema: cannot compile ' + absolutePath + ': ' + error.message, { path: absolutePath });
  }
}

// ------------------------------------------------------------------ plan ----

export function validatePlan(plan, tasks) {
  const errors = [];
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) return ['plan must be a JSON object'];
  if (typeof plan.schemaVersion !== 'string' || plan.schemaVersion.length === 0) {
    errors.push('plan.schemaVersion must be a non-empty string');
  }
  if (plan.primaryControl !== 'B') errors.push('plan.primaryControl must be "B"');
  if (plan.primaryTreatment !== 'E') errors.push('plan.primaryTreatment must be "E"');
  if (!Array.isArray(plan.mandatoryQualificationArms) || !PRIMARY_ARMS.every((arm) => plan.mandatoryQualificationArms.includes(arm))) {
    errors.push('plan.mandatoryQualificationArms must include "B" and "E"');
  }
  if (plan.approvalRequired !== true) errors.push('plan.approvalRequired must be true: paid runs need owner approval');

  const known = new Set(Array.isArray(tasks) ? tasks.map((task) => task.id) : []);
  const phaseOf = (id) => {
    const task = (tasks ?? []).find((entry) => entry.id === id);
    return task === undefined ? undefined : task.phase;
  };
  const checkCeilings = (stageKey) => {
    const stage = plan[stageKey];
    for (const key of ['wallSeconds', 'tokenCeiling', 'toolCallCeiling']) {
      const value = stage?.[key];
      if (!Number.isInteger(value) || value <= 0) errors.push('plan.' + stageKey + '.' + key + ' must be a positive integer');
    }
  };

  const pilot = plan.pilot;
  if (!pilot || typeof pilot !== 'object') {
    errors.push('plan.pilot must be an object');
  } else {
    if (!Array.isArray(pilot.arms)) {
      errors.push('plan.pilot.arms must be an array');
    } else {
      for (const arm of PILOT_REQUIRED_ARMS) {
        if (!pilot.arms.includes(arm)) errors.push('plan.pilot.arms must include "' + arm + '"');
      }
    }
    if (!Array.isArray(pilot.taskIds) || pilot.taskIds.length === 0) {
      errors.push('plan.pilot.taskIds must be a non-empty array');
    } else {
      for (const id of pilot.taskIds) {
        if (known.size > 0 && !known.has(id)) errors.push('plan.pilot.taskIds references unknown task ' + id);
      }
    }
    if (!Number.isInteger(pilot.repetitionsPerArmTask) || pilot.repetitionsPerArmTask < 2) {
      errors.push('plan.pilot.repetitionsPerArmTask must be an integer >= 2 so the pilot can show variance');
    }
    checkCeilings('pilot');
  }

  const greenfield = plan.greenfield;
  if (!greenfield || typeof greenfield !== 'object') {
    errors.push('plan.greenfield must be an object');
  } else {
    if (!Array.isArray(greenfield.diagnosticSubflows) || greenfield.diagnosticSubflows.length === 0) {
      errors.push('plan.greenfield.diagnosticSubflows must be a non-empty array');
    } else {
      for (const id of greenfield.diagnosticSubflows) {
        if (known.size > 0 && !known.has(id)) errors.push('plan.greenfield.diagnosticSubflows references unknown task ' + id);
      }
    }
    if (greenfield.scoredFullBuild !== true) errors.push('plan.greenfield.scoredFullBuild must be true');
    if (!Number.isInteger(greenfield.repetitionsPerPrimaryArm) || greenfield.repetitionsPerPrimaryArm < 1) {
      errors.push('plan.greenfield.repetitionsPerPrimaryArm must be a positive integer');
    }
    checkCeilings('greenfield');
  }

  const maintenance = plan.maintenance;
  if (!maintenance || typeof maintenance !== 'object') {
    errors.push('plan.maintenance must be an object');
  } else {
    if (!Array.isArray(maintenance.taskIds) || maintenance.taskIds.length === 0) {
      errors.push('plan.maintenance.taskIds must be a non-empty array');
    } else {
      if (maintenance.taskIds.length !== 12) {
        errors.push('plan.maintenance.taskIds must list the 12 primary maintenance tasks, found ' + maintenance.taskIds.length);
      }
      for (const id of maintenance.taskIds) {
        if (known.size === 0) break;
        if (!known.has(id)) errors.push('plan.maintenance.taskIds references unknown task ' + id);
        else if (phaseOf(id) !== 'maintenance') errors.push('plan.maintenance.taskIds includes ' + id + ' whose tasks.json phase is ' + String(phaseOf(id)));
      }
    }
    if (!Number.isInteger(maintenance.repetitionsPerPrimaryArmTask) || maintenance.repetitionsPerPrimaryArmTask < 1) {
      errors.push('plan.maintenance.repetitionsPerPrimaryArmTask must be a positive integer');
    }
    checkCeilings('maintenance');
  }

  const ablation = plan.contextAblation;
  if (!ablation || typeof ablation !== 'object') {
    errors.push('plan.contextAblation must be an object');
  } else {
    const arms = Array.isArray(ablation.arms) ? ablation.arms : [];
    if (arms.length !== 2 || !arms.includes('E') || !arms.includes('E-no-context')) {
      errors.push('plan.contextAblation.arms must be exactly ["E","E-no-context"]');
    }
    if (!Array.isArray(ablation.taskIds) || ablation.taskIds.length === 0) {
      errors.push('plan.contextAblation.taskIds must be a non-empty array');
    } else {
      for (const id of ablation.taskIds) {
        if (known.size === 0) break;
        if (!known.has(id)) errors.push('plan.contextAblation.taskIds references unknown task ' + id);
        else if (Array.isArray(maintenance?.taskIds) && !maintenance.taskIds.includes(id)) {
          errors.push('plan.contextAblation.taskIds must be a subset of plan.maintenance.taskIds, found ' + id);
        }
      }
    }
    if (!Number.isInteger(ablation.repetitionsPerConditionTask) || ablation.repetitionsPerConditionTask < 1) {
      errors.push('plan.contextAblation.repetitionsPerConditionTask must be a positive integer');
    }
  }

  const sequential = plan.sequential;
  if (!sequential || typeof sequential !== 'object') {
    errors.push('plan.sequential must be an object');
  } else {
    if (!Number.isInteger(sequential.minimumChanges) || sequential.minimumChanges < 1) {
      errors.push('plan.sequential.minimumChanges must be a positive integer');
    }
    if (!Array.isArray(sequential.order) || sequential.order.length === 0) {
      errors.push('plan.sequential.order must be a non-empty array');
    } else {
      if (sequential.order.length < (sequential.minimumChanges ?? 0)) {
        errors.push('plan.sequential.order must list at least plan.sequential.minimumChanges entries');
      }
      if (new Set(sequential.order).size !== sequential.order.length) errors.push('plan.sequential.order must not repeat a task');
      for (const id of sequential.order) {
        if (known.size > 0 && !known.has(id)) errors.push('plan.sequential.order references unknown task ' + id);
      }
    }
  }

  const factorial = plan.factorial;
  if (factorial !== undefined) {
    if (!factorial || typeof factorial !== 'object') {
      errors.push('plan.factorial must be an object when present');
    } else {
      if (typeof factorial.enabledByDefault !== 'boolean') errors.push('plan.factorial.enabledByDefault must be a boolean');
      if (!Array.isArray(factorial.arms) || factorial.arms.length === 0) errors.push('plan.factorial.arms must be a non-empty array');
      else {
        for (const arm of factorial.arms) {
          if (!KNOWN_ARMS.includes(arm)) errors.push('plan.factorial.arms contains unknown arm ' + arm);
        }
      }
      if (!Array.isArray(factorial.taskIds)) errors.push('plan.factorial.taskIds must be an array');
      if (!Number.isInteger(factorial.repetitionsPerArmTask) || factorial.repetitionsPerArmTask < 1) {
        errors.push('plan.factorial.repetitionsPerArmTask must be a positive integer');
      }
    }
  }

  const runtime = plan.runtime;
  if (!runtime || typeof runtime !== 'object') {
    errors.push('plan.runtime must be an object');
  } else {
    const rates = runtime.ratesPerSecond;
    if (!Array.isArray(rates) || rates.length === 0) {
      errors.push('plan.runtime.ratesPerSecond must be a non-empty array');
    } else {
      for (const rate of rates) {
        if (!Number.isFinite(rate) || rate <= 0) errors.push('plan.runtime.ratesPerSecond must contain positive numbers');
      }
      for (let index = 1; index < rates.length; index += 1) {
        if (!(rates[index] > rates[index - 1])) errors.push('plan.runtime.ratesPerSecond must strictly increase');
      }
    }
    for (const key of ['warmupSeconds', 'cooldownSeconds']) {
      if (!Number.isFinite(runtime[key]) || runtime[key] < 0) errors.push('plan.runtime.' + key + ' must be a number >= 0');
    }
    if (!Number.isFinite(runtime.sampleSeconds) || runtime.sampleSeconds <= 0) errors.push('plan.runtime.sampleSeconds must be a number > 0');
    if (!Number.isInteger(runtime.repetitions) || runtime.repetitions < 1) errors.push('plan.runtime.repetitions must be a positive integer');
    for (const key of ['frontendColdRepeats', 'frontendWarmRepeats', 'seedArticles', 'seedUsers', 'seedCategories']) {
      if (!Number.isInteger(runtime[key]) || runtime[key] < 1) errors.push('plan.runtime.' + key + ' must be a positive integer');
    }
  }

  const targets = plan.targets;
  if (!targets || typeof targets !== 'object') {
    errors.push('plan.targets must be an object');
  } else {
    for (const key of [
      'backendP95MaxRegressionPct',
      'backendPeakRSSMaxRegressionPct',
      'frontendInitialGzipMaxRegressionPct',
      'frontendNavigationP95MaxRegressionPct',
      'maxHTTPErrorRatePct',
      'medianActualTokenOrCostReductionPct',
      'medianWallTimeReductionPct',
      'pooledMaintenanceSuccessNoninferiorityMarginPP',
    ]) {
      if (!Number.isFinite(targets[key])) errors.push('plan.targets.' + key + ' must be a number');
    }
    if (!Number.isInteger(targets.bootstrapResamples) || targets.bootstrapResamples < 1) {
      errors.push('plan.targets.bootstrapResamples must be a positive integer');
    }
    if (!Number.isFinite(targets.confidenceLevel) || targets.confidenceLevel <= 0 || targets.confidenceLevel >= 1) {
      errors.push('plan.targets.confidenceLevel must be between 0 and 1');
    }
  }

  return errors;
}

export function validateTasks(tasks) {
  if (!Array.isArray(tasks) || tasks.length === 0) return ['tasks must be a non-empty JSON array'];
  const errors = [];
  const seen = new Set();
  tasks.forEach((task, index) => {
    const label = 'tasks[' + index + ']';
    if (!task || typeof task !== 'object' || Array.isArray(task)) {
      errors.push(label + ' must be an object');
      return;
    }
    if (typeof task.id !== 'string' || !/^T\d{2}$/.test(task.id)) errors.push(label + '.id must look like T01');
    else if (seen.has(task.id)) errors.push('duplicate task id ' + task.id);
    else seen.add(task.id);
    if (typeof task.phase !== 'string' || task.phase.length === 0) errors.push(label + '.phase must be a non-empty string');
    if (typeof task.title !== 'string' || task.title.length === 0) errors.push(label + '.title must be a non-empty string');
    if (!Array.isArray(task.regressionIds)) errors.push(label + '.regressionIds must be an array');
  });
  return errors;
}

// ---------------------------------------------------------------- matrices ----

function crossProduct(arms, taskIds, repetitions) {
  const cells = [];
  for (const arm of arms) {
    for (const taskId of taskIds) {
      for (let repetition = 1; repetition <= repetitions; repetition += 1) cells.push({ arm, taskId, repetition });
    }
  }
  return cells;
}

function buildStage(spec) {
  const cells = crossProduct(spec.arms, spec.taskIds, spec.repetitions);
  const stage = {
    name: spec.name,
    arms: [...spec.arms],
    taskIds: [...spec.taskIds],
    repetitions: spec.repetitions,
    runs: cells.length,
    budgets: {
      wallSeconds: spec.ceilings.wallSeconds,
      tokenCeiling: spec.ceilings.tokenCeiling,
      toolCallCeiling: spec.ceilings.toolCallCeiling,
    },
    totals: {
      wallSeconds: cells.length * spec.ceilings.wallSeconds,
      tokenCeiling: cells.length * spec.ceilings.tokenCeiling,
      toolCallCeiling: cells.length * spec.ceilings.toolCallCeiling,
    },
    cells,
  };
  if (spec.description !== undefined) stage.description = spec.description;
  if (spec.notes !== undefined) stage.notes = spec.notes;
  return stage;
}

export function buildPilotMatrix(plan) {
  const pilot = plan.pilot;
  const stage = buildStage({
    name: 'pilot',
    description: 'Stage-1 falsification gate; unscored and excluded from final inferential estimates',
    arms: pilot.arms,
    taskIds: pilot.taskIds,
    repetitions: pilot.repetitionsPerArmTask,
    ceilings: pilot,
  });
  return { phase: 'pilot', stages: [stage], skipped: [], runs: stage.runs };
}

export function buildExperimentMatrix(plan, { includeOptional = false } = {}) {
  const stages = [
    buildStage({
      name: 'greenfield',
      description: 'E1 scored full CMS build; plan.greenfield.diagnosticSubflows stay non-scored',
      arms: PRIMARY_ARMS,
      taskIds: ['FULL_CMS'],
      repetitions: plan.greenfield.repetitionsPerPrimaryArm,
      ceilings: plan.greenfield,
    }),
    buildStage({
      name: 'maintenance',
      description: 'E2 isolated maintenance over the 12 primary tasks',
      arms: PRIMARY_ARMS,
      taskIds: plan.maintenance.taskIds,
      repetitions: plan.maintenance.repetitionsPerPrimaryArmTask,
      ceilings: plan.maintenance,
    }),
    buildStage({
      name: 'ablation',
      description: 'E3 mandatory context ablation',
      arms: plan.contextAblation.arms,
      taskIds: plan.contextAblation.taskIds,
      repetitions: plan.contextAblation.repetitionsPerConditionTask,
      ceilings: plan.maintenance,
      notes: 'plan.contextAblation declares no ceilings; the maintenance ceilings apply.',
    }),
    buildStage({
      name: 'sequential',
      description: 'E2 sequential evolution in the frozen order',
      arms: PRIMARY_ARMS,
      taskIds: plan.sequential.order,
      repetitions: 1,
      ceilings: plan.maintenance,
      notes: 'plan.sequential declares no repetition count or ceilings; 1 repetition per arm and step plus the maintenance ceilings are assumed and must be frozen before scoring.',
    }),
  ];
  const skipped = [];
  if (includeOptional || plan.factorial?.enabledByDefault === true) {
    stages.push(buildStage({
      name: 'factorial',
      description: 'Optional Stage-2 2x2 factorial (B, C, D, E)',
      arms: plan.factorial.arms,
      taskIds: plan.factorial.taskIds,
      repetitions: plan.factorial.repetitionsPerArmTask,
      ceilings: plan.maintenance,
    }));
  } else {
    skipped.push({
      name: 'factorial',
      arms: plan.factorial?.arms ?? [],
      reason: 'plan.factorial.enabledByDefault is false; pass --include-optional to validate the optional matrix',
    });
  }
  skipped.push({
    name: 'secondary',
    arms: plan.optionalSecondaryArms ?? [],
    reason: 'Optional descriptive baselines have no preregistered repetition schedule and stay outside the mandatory matrix',
  });
  const runs = stages.reduce((total, stage) => total + stage.runs, 0);
  return { phase: 'run', stages, skipped, runs };
}

function summarizeMatrix(matrix) {
  const summary = {
    phase: matrix.phase,
    runs: matrix.runs,
    stages: matrix.stages.map((stage) => {
      const entry = {
        name: stage.name,
        arms: stage.arms,
        taskIds: stage.taskIds,
        repetitions: stage.repetitions,
        runs: stage.runs,
        budgets: stage.budgets,
        totals: stage.totals,
      };
      if (stage.description !== undefined) entry.description = stage.description;
      if (stage.notes !== undefined) entry.notes = stage.notes;
      return entry;
    }),
    skipped: matrix.skipped ?? [],
  };
  if (matrix.phase === 'pilot') summary.cells = matrix.stages.flatMap((stage) => stage.cells);
  return summary;
}

function summarizeBudgets(matrix) {
  const stages = matrix.stages.map((stage) => ({
    stage: stage.name,
    runs: stage.runs,
    perRun: stage.budgets,
    totals: {
      wallSeconds: stage.totals.wallSeconds,
      wallHours: round(stage.totals.wallSeconds / 3600, 2),
      tokenCeiling: stage.totals.tokenCeiling,
      toolCallCeiling: stage.totals.toolCallCeiling,
    },
  }));
  const totals = stages.reduce((total, stage) => ({
    runs: total.runs + stage.runs,
    wallSeconds: total.wallSeconds + stage.totals.wallSeconds,
    tokenCeiling: total.tokenCeiling + stage.totals.tokenCeiling,
    toolCallCeiling: total.toolCallCeiling + stage.totals.toolCallCeiling,
  }), { runs: 0, wallSeconds: 0, tokenCeiling: 0, toolCallCeiling: 0 });
  return {
    ceilingsSource: 'benchmark/plan.json',
    ceilingsValid: true,
    stages,
    totals: { ...totals, wallHours: round(totals.wallSeconds / 3600, 2) },
  };
}

// ---------------------------------------------------------------- fixtures ----

const SYNTHETIC_NULL_USAGE_KEYS = Object.freeze(['inputTokens', 'outputTokens', 'cachedInputTokens', 'reasoningTokens', 'totalTokens', 'billedCost']);

export function fabricationProblems(run) {
  const problems = [];
  if (run.status !== 'not_run') problems.push('status must be "not_run" in a synthetic fixture, found ' + JSON.stringify(run.status));
  if (run.fullSuccess !== null) problems.push('fullSuccess must be null in a synthetic fixture');
  if (run.firstPassSuccess !== null) problems.push('firstPassSuccess must be null in a synthetic fixture');
  if (run.wallMs !== null) problems.push('wallMs must be null in a synthetic fixture');
  if (Array.isArray(run.acceptance)) {
    run.acceptance.forEach((entry, index) => {
      if (entry.status !== 'not_run') problems.push('acceptance[' + index + '].status must be "not_run" in a synthetic fixture');
    });
  }
  const usage = run.usage ?? {};
  for (const key of SYNTHETIC_NULL_USAGE_KEYS) {
    if (usage[key] !== null) problems.push('usage.' + key + ' must be null in a synthetic fixture');
  }
  return problems;
}

function coverageOf(runs, matrix, phase) {
  if (!matrix) return null;
  const declared = runs.filter((run) => run.phase === phase);
  const expected = new Set(matrix.stages.flatMap((stage) => stage.cells.map((cell) => cell.arm + ':' + cell.taskId + ':' + cell.repetition)));
  const found = new Set(declared.map((run) => run.arm + ':' + run.taskId + ':' + run.repetition));
  const missing = [...expected].filter((key) => !found.has(key)).sort();
  const unexpected = [...found].filter((key) => !expected.has(key)).sort();
  return {
    expected: expected.size,
    found: found.size,
    missingCount: missing.length,
    missing: missing.slice(0, 20),
    unexpectedCount: unexpected.length,
    unexpected: unexpected.slice(0, 20),
  };
}

async function validateFixtures({ dir, matrix, planHash }) {
  const absoluteDir = absolute(dir ?? DEFAULT_PATHS.fixtures);
  const loaded = await loadRunSchema();
  let entries;
  try {
    entries = await readdir(absoluteDir);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return {
        dir: repoPath(absoluteDir),
        present: false,
        schema: 'benchmark/run.schema.json (v1.1)',
        files: [],
        runs: 0,
        synthetic: false,
        coverage: null,
        warnings: ['fixture directory not found: ' + repoPath(absoluteDir)],
        errors: [],
      };
    }
    throw error;
  }

  const errors = [];
  const warnings = [];
  const files = [];
  const collected = [];
  let totalRuns = 0;
  let synthetic = false;

  for (const name of entries.filter((entry) => entry.endsWith('.json')).sort()) {
    const path = join(absoluteDir, name);
    const parsed = await readJsonFile(path, 'fixture ' + name);
    const doc = parsed.value;
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      errors.push(name + ': fixture must be a JSON object');
      continue;
    }
    if (typeof doc.fixtureVersion !== 'string' || doc.fixtureVersion.length === 0) errors.push(name + ': fixtureVersion must be a non-empty string');
    if (doc.synthetic !== true && doc.synthetic !== false) {
      errors.push(name + ': synthetic must be true or false, so readers cannot mistake fixture data for measured data');
    }
    if (!Array.isArray(doc.runs)) {
      errors.push(name + ': runs must be an array');
      continue;
    }
    doc.runs.forEach((run, index) => {
      if (!loaded.validate(run)) errors.push(name + ' runs[' + index + ']: ' + loaded.ajv.errorsText(loaded.validate.errors));
    });
    if (doc.synthetic === true) {
      synthetic = true;
      doc.runs.forEach((run, index) => {
        for (const problem of fabricationProblems(run)) errors.push(name + ' runs[' + index + ']: ' + problem);
      });
      if (doc.experimentStatus !== 'NOT_RUN') warnings.push(name + ': a synthetic fixture should record experimentStatus "NOT_RUN"');
      if (typeof doc.planHash === 'string' && typeof planHash === 'string' && doc.planHash !== planHash) {
        warnings.push(name + ': recorded planHash differs from the current plan file; refreeze the fixture with the plan');
      }
    }
    totalRuns += doc.runs.length;
    for (const run of doc.runs) collected.push({ arm: run.arm, taskId: run.taskId, repetition: run.repetition, phase: run.phase });
    files.push({
      file: name,
      runs: doc.runs.length,
      synthetic: doc.synthetic === true,
      coversPlan: typeof doc.coversPlan === 'string' ? doc.coversPlan : null,
      experimentStatus: typeof doc.experimentStatus === 'string' ? doc.experimentStatus : null,
    });
  }

  return {
    dir: repoPath(absoluteDir),
    present: true,
    schema: 'benchmark/run.schema.json (v1.1)',
    files,
    runs: totalRuns,
    synthetic,
    coverage: coverageOf(collected, matrix, 'pilot'),
    warnings,
    errors,
  };
}

// ----------------------------------------------------------- prerequisites ----

function executionPrerequisites({ command, arms, options, env }) {
  const missing = [];
  if (options.approveSpend !== true) {
    missing.push({
      id: 'owner-spend-approval',
      requirement: 'Explicit owner approval of the paid model budget',
      detail: 'the --approve-spend flag was not supplied',
      resolution: 'Record owner approval, then run: node scripts/bench.mjs ' + command + ' --approve-spend --json',
      engine: true,
    });
  }
  if (!env.MODEL_API_KEY) {
    missing.push({
      id: 'model-credential',
      requirement: 'MODEL_API_KEY for the approved model provider',
      detail: 'environment variable MODEL_API_KEY is not set',
      resolution: 'Export MODEL_API_KEY in the isolated runner environment, never commit it, then rerun the same command.',
      engine: true,
    });
  }
  for (const arm of arms) {
    const info = ARM_INFO[arm];
    if (info === undefined) {
      missing.push({
        id: 'arm-workspace-' + arm,
        requirement: 'Known arm definition',
        detail: 'unknown arm ' + String(arm),
        resolution: 'Use one of ' + KNOWN_ARMS.join(', '),
        engine: true,
      });
      continue;
    }
    const path = absolute(info.dir);
    if (!isDirectory(path)) {
      missing.push({
        id: 'arm-workspace-' + arm,
        requirement: 'Frozen ' + arm + ' application workspace (' + info.tier + ')',
        detail: 'directory not found: ' + info.dir,
        resolution: 'Restore the frozen ' + arm + ' snapshot at ' + info.dir + ' as described in benchmark/02-experiment.md section 2, then rerun.',
        engine: true,
      });
    }
  }
  if (!isFile(absolute(DEFAULT_PATHS.evaluator))) {
    missing.push({
      id: 'evaluator',
      requirement: 'Independent CMS acceptance evaluator',
      detail: 'missing ' + DEFAULT_PATHS.evaluator,
      resolution: 'Restore ' + DEFAULT_PATHS.evaluator + ' from the frozen evaluator commit.',
      engine: true,
    });
  }
  missing.push({
    id: 'external-model-runner',
    requirement: 'Scored-run execution by the frozen external agent harness',
    detail: 'scripts/bench.mjs validates, measures and reports; it never drives a model',
    resolution: 'Run the frozen agent harness per benchmark/02-experiment.md section 3, then validate its traces with: node scripts/bench.mjs pilot --dry-run --json',
    engine: false,
  });
  return missing;
}

function reproductionCommands(command) {
  return {
    dryRun: 'node scripts/bench.mjs ' + command + ' --dry-run --json',
    approveAndRun: 'node scripts/bench.mjs ' + command + ' --approve-spend --json',
    contracts: 'node scripts/check-contracts.mjs',
    report: 'node scripts/bench.mjs report --json',
  };
}

// ----------------------------------------------------------------- prepare ----

async function commandPrepare(argv) {
  const options = parseOptions(argv, { flags: [], values: ['--plan', '--fixtures'] });
  const { plan, text: planText, path: planPath } = await loadPlan(options.plan);
  const { tasks, path: tasksPath } = await loadTasks();
  const errors = [];
  let runSchema = null;
  try {
    const loaded = await loadRunSchema();
    runSchema = {
      path: DEFAULT_PATHS.runSchema,
      valid: true,
      title: typeof loaded.schema.title === 'string' ? loaded.schema.title : null,
      schemaVersion: loaded.schema?.properties?.schemaVersion?.const ?? null,
    };
  } catch (error) {
    errors.push(error.message);
  }
  errors.push(...validatePlan(plan, tasks), ...validateTasks(tasks));

  const arms = Array.isArray(plan.mandatoryQualificationArms) && plan.mandatoryQualificationArms.length > 0
    ? plan.mandatoryQualificationArms
    : PRIMARY_ARMS;
  const armDirectories = arms.map((arm) => {
    const info = ARM_INFO[arm] ?? { dir: 'benchmarks/apps/arm-' + String(arm).toLowerCase(), tier: 'unknown tier' };
    return { arm, tier: info.tier, path: info.dir, present: isDirectory(absolute(info.dir)) };
  });
  const blockers = armDirectories.filter((entry) => !entry.present).map((entry) => ({
    id: 'arm-workspace-' + entry.arm,
    detail: 'directory not found: ' + entry.path,
    effect: 'qualify, pilot and run stay NOT_RUN for this arm until the frozen workspace exists',
  }));
  if (!isFile(absolute(DEFAULT_PATHS.evaluator))) {
    blockers.push({ id: 'evaluator', detail: 'missing ' + DEFAULT_PATHS.evaluator, effect: 'qualification cannot run' });
  }

  const fixturesDir = absolute(options.fixtures ?? DEFAULT_PATHS.fixtures);
  let fixtureFiles = [];
  try {
    fixtureFiles = (await readdir(fixturesDir)).filter((name) => name.endsWith('.json')).sort();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const matrices = {};
  if (errors.length === 0) {
    matrices.pilot = { runs: buildPilotMatrix(plan).runs };
    const experiment = buildExperimentMatrix(plan);
    matrices.experiment = {
      runs: experiment.runs,
      stages: experiment.stages.map((stage) => ({ name: stage.name, runs: stage.runs })),
      skipped: experiment.skipped.map((entry) => entry.name),
    };
  }

  const status = errors.length === 0 ? 'pass' : 'fail';
  const report = {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    kind: 'prepare-report',
    command: 'prepare',
    status,
    experimentStatus: 'NOT_RUN',
    plan: {
      path: repoPath(planPath),
      schemaVersion: typeof plan.schemaVersion === 'string' ? plan.schemaVersion : null,
      hash: sha256(planText),
      primaryControl: plan.primaryControl ?? null,
      primaryTreatment: plan.primaryTreatment ?? null,
    },
    runSchema,
    tasks: {
      path: repoPath(tasksPath),
      count: tasks.length,
      ids: tasks.map((task) => task.id),
      phases: [...new Set(tasks.map((task) => task.phase))],
    },
    matrices,
    armDirectories,
    dependencies: {
      evaluator: { path: DEFAULT_PATHS.evaluator, present: isFile(absolute(DEFAULT_PATHS.evaluator)) },
      fixtures: { path: repoPath(fixturesDir), files: fixtureFiles },
    },
    blockers,
    errors,
    reproduction: {
      prepare: 'node scripts/bench.mjs prepare --json',
      pilotDryRun: 'node scripts/bench.mjs pilot --dry-run --json',
      runDryRun: 'node scripts/bench.mjs run --dry-run --json',
      contracts: 'node scripts/check-contracts.mjs',
    },
    notes: [
      'Contract, plan and task validation is the hard gate of this command; a missing arm workspace is recorded as a blocker, not a validation error.',
      'No model was called and no run record was produced by prepare.',
    ],
  };

  const human = [
    'prepare: plan ' + String(report.plan.schemaVersion) + ' (' + report.plan.hash.slice(0, 19) + '...), ' + String(runSchema === null ? 'run schema INVALID' : 'run schema v' + String(runSchema.schemaVersion) + ' compiled') + ', ' + tasks.length + ' tasks',
    ...armDirectories.map((entry) => 'arm workspace ' + entry.arm + ': ' + entry.path + (entry.present ? ' present' : ' MISSING')),
    'blockers: ' + blockers.length + ' (paid runs stay NOT_RUN until they are resolved)',
    ...errors.map((message) => 'error: ' + message),
  ];

  return { exitCode: status === 'pass' ? EXIT.ok : EXIT.gate, report, human };
}

// ----------------------------------------------------------------- qualify ----

function parseEvaluatorOutput(result) {
  const trimmed = String(result.stdout ?? '').trim();
  if (trimmed === '') return { report: null, error: 'evaluator wrote no JSON to stdout (exit ' + String(result.code) + ')' };
  try {
    return { report: JSON.parse(trimmed), error: null };
  } catch (error) {
    return { report: null, error: 'evaluator stdout is not JSON: ' + error.message };
  }
}

function runProcess(command, args, { timeoutMs, env }) {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(value);
    };
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => finish({ code: null, signal: null, stdout, stderr: stderr + error.message, timedOut: false }));
    child.on('close', (code, signal) => finish({ code, signal: signal ?? null, stdout, stderr, timedOut: signal === 'SIGKILL' }));
  });
}

async function commandQualify(argv, env) {
  const options = parseOptions(argv, { flags: [], values: ['--arm', '--base-url', '--out', '--timeout-ms'] });
  const { plan } = await loadPlan();
  const allowed = Array.isArray(plan.mandatoryQualificationArms) && plan.mandatoryQualificationArms.length > 0
    ? plan.mandatoryQualificationArms
    : PRIMARY_ARMS;
  const arm = requireArm(options.arm, allowed);
  const baseUrl = normalizeBaseUrl(requireOption(options.baseUrl, '--base-url'));
  const evaluatorPath = absolute(DEFAULT_PATHS.evaluator);
  if (!isFile(evaluatorPath)) throw new GateError('qualify: evaluator not found at ' + DEFAULT_PATHS.evaluator, { path: DEFAULT_PATHS.evaluator });
  const out = absolute(options.out ?? join(DEFAULT_PATHS.receipts, 'qualify-arm-' + arm + '.json'));
  const evaluatorArgs = [evaluatorPath, '--base-url', baseUrl.given, '--json'];
  if (options.timeoutMs !== undefined) evaluatorArgs.push('--timeout-ms', String(numberOption(options.timeoutMs, '--timeout-ms', undefined, { min: 1, integer: true })));

  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const result = await runProcess(process.execPath, evaluatorArgs, { timeoutMs: MAX_EVALUATOR_MS, env });
  const durationMs = Date.now() - startedMs;
  const endedAt = new Date().toISOString();
  const parsed = parseEvaluatorOutput(result);

  let status = 'error';
  if (parsed.report !== null && result.code !== 2) {
    status = parsed.report.status === 'pass' && result.code === 0 ? 'pass' : 'fail';
  }
  const failedChecks = Array.isArray(parsed.report?.checks)
    ? parsed.report.checks.filter((check) => check.status !== 'pass').map((check) => check.id)
    : [];

  const receipt = {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    kind: 'qualification-receipt',
    command: 'qualify',
    status,
    experimentStatus: 'measured',
    arm,
    tier: ARM_INFO[arm]?.tier ?? null,
    baseUrl: baseUrl.given,
    resolvedBaseUrl: typeof parsed.report?.baseUrl === 'string' ? parsed.report.baseUrl : baseUrl.apiBase,
    evaluator: { path: DEFAULT_PATHS.evaluator, exitCode: result.code, signal: result.signal, timedOut: result.timedOut === true },
    passed: Number.isInteger(parsed.report?.passed) ? parsed.report.passed : null,
    failed: Number.isInteger(parsed.report?.failed) ? parsed.report.failed : null,
    failedChecks,
    checks: Array.isArray(parsed.report?.checks) ? parsed.report.checks : [],
    error: parsed.error,
    stderr: parsed.error === null ? null : String(result.stderr).slice(0, 2000),
    startedAt,
    endedAt,
    durationMs,
    coverageNote: 'cms-suite.mjs covers CMS-01..CMS-09, CMS-11, CMS-12 and CMS-14; CMS-10, CMS-13 and CMS-15 need the browser and deployment evaluators and stay NOT_RUN here.',
    reproduction: {
      command: 'node scripts/bench.mjs qualify --arm ' + arm + ' --base-url ' + baseUrl.given + ' --out ' + repoPath(out),
    },
  };
  await writeJsonFile(out, receipt);

  const human = [
    'qualify arm ' + arm + ': ' + status + ' (' + String(receipt.passed) + ' passed, ' + String(receipt.failed) + ' failed)',
    'receipt: ' + repoPath(out),
    ...(parsed.error === null ? [] : ['error: ' + parsed.error]),
  ];
  return { exitCode: status === 'pass' ? EXIT.ok : EXIT.gate, report: { ...receipt, receiptPath: repoPath(out) }, human };
}

// ------------------------------------------------------------------- stage ----

async function commandStage(command, argv, env) {
  const options = parseOptions(argv, {
    flags: ['--dry-run', '--approve-spend', '--include-optional'],
    values: ['--plan', '--fixtures'],
  });
  const { plan, text: planText, path: planPath } = await loadPlan(options.plan);
  const { tasks } = await loadTasks();
  const planErrors = validatePlan(plan, tasks);
  if (planErrors.length > 0) {
    throw new GateError('benchmark plan is invalid: ' + planErrors.length + ' problem(s)', { plan: repoPath(planPath), errors: planErrors });
  }

  const matrix = command === 'pilot'
    ? buildPilotMatrix(plan)
    : buildExperimentMatrix(plan, { includeOptional: options.includeOptional === true });
  const planHash = sha256(planText);
  const fixtures = await validateFixtures({ dir: options.fixtures, matrix: command === 'pilot' ? matrix : null, planHash });
  if (fixtures.errors.length > 0) {
    throw new GateError('mock trace fixtures are invalid: ' + fixtures.errors.length + ' problem(s)', {
      dir: fixtures.dir,
      errors: fixtures.errors,
      warnings: fixtures.warnings,
    });
  }

  const arms = [...new Set(matrix.stages.flatMap((stage) => stage.arms))];
  const prerequisites = executionPrerequisites({ command, arms, options, env });
  const engineMissing = prerequisites.filter((entry) => entry.engine === true);
  const report = {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    kind: 'experiment-stage-report',
    command,
    phase: matrix.phase,
    experimentStatus: 'NOT_RUN',
    executedRuns: 0,
    fabricatedResults: false,
    plan: { path: repoPath(planPath), schemaVersion: plan.schemaVersion, hash: planHash },
    matrix: summarizeMatrix(matrix),
    budgets: summarizeBudgets(matrix),
    fixtures: {
      dir: fixtures.dir,
      present: fixtures.present,
      schema: fixtures.schema,
      files: fixtures.files,
      runs: fixtures.runs,
      synthetic: fixtures.synthetic,
      coverage: fixtures.coverage,
      warnings: fixtures.warnings,
    },
    armWorkspaces: arms.map((arm) => {
      const info = ARM_INFO[arm];
      return {
        arm,
        tier: info?.tier ?? 'unknown tier',
        path: info?.dir ?? null,
        present: info === undefined ? false : isDirectory(absolute(info.dir)),
      };
    }),
    reproduction: reproductionCommands(command),
  };

  if (options.dryRun === true) {
    report.status = 'DRY_RUN';
    report.dryRun = true;
    report.wouldExecutePaidRuns = true;
    report.blockersForNonDryRun = prerequisites.map((entry) => entry.id);
    report.notes = [
      'Dry run only: the matrix, ceilings, fixture schema and prerequisites were validated; no run was executed.',
      'Fixtures marked synthetic are schema-shape examples; they carry status "not_run" and null usage so they cannot be read as results.',
    ];
    const human = [
      command + ' dry run: ' + matrix.runs + ' run(s) across ' + arms.join(', '),
      'stages: ' + matrix.stages.map((stage) => stage.name + '=' + stage.runs).join(', '),
      'budget ceilings: ' + report.budgets.totals.runs + ' runs, ' + String(report.budgets.totals.wallHours) + ' wall hours, ' + report.budgets.totals.tokenCeiling + ' tokens, ' + report.budgets.totals.toolCallCeiling + ' tool calls',
      'fixtures: ' + fixtures.runs + ' record(s) validated against ' + fixtures.schema,
      'experiment status: NOT_RUN (no paid execution)',
    ];
    return { exitCode: EXIT.ok, report, human };
  }

  report.status = 'NOT_RUN';
  report.dryRun = false;
  report.reason = 'Paid model execution needs explicit owner approval, model credentials and the frozen arm workspaces; nothing was executed.';
  report.missingPrerequisites = prerequisites;
  report.readiness = {
    readyForExternalRunner: engineMissing.length === 0,
    missingEnginePrerequisites: engineMissing.map((entry) => entry.id),
  };
  report.notes = [
    'No run, token count, cost or latency in this report was produced by a model.',
    'scripts/bench.mjs never drives a model; a real stage stops here and delegates execution to the frozen external harness.',
  ];
  const human = [
    command + ': NOT_RUN (refused)',
    'missing prerequisites:',
    ...prerequisites.map((entry) => '  - ' + entry.id + ': ' + entry.detail),
    'reproduce the validation without spending: node scripts/bench.mjs ' + command + ' --dry-run --json',
  ];
  return { exitCode: EXIT.refused, report, human };
}

// ----------------------------------------------------------------- runtime ----

function normalizeBaseUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new UsageError('--base-url must be an absolute http(s) URL, got ' + raw);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new UsageError('--base-url must use http or https, got ' + raw);
  const prefix = url.pathname.replace(/\/+$/, '');
  const path = prefix.endsWith(API_PREFIX) ? prefix : prefix + API_PREFIX;
  return { given: raw, origin: url.origin, apiBase: url.origin + path };
}

function createAgent(apiBase) {
  const options = { keepAlive: true, maxSockets: 256 };
  return apiBase.startsWith('https:') ? new https.Agent(options) : new http.Agent(options);
}

function timedRequest(agent, target, timeoutMs) {
  const { url, headers, method, body: createBody, validate } = target;
  return new Promise((resolvePromise) => {
    const started = process.hrtime.bigint();
    const elapsed = () => Number(process.hrtime.bigint() - started) / 1e6;
    const transport = url.protocol === 'https:' ? https : http;
    let settled = false;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      resolvePromise(value);
    };
    const request = transport.request(url, { method, agent, headers, signal: AbortSignal.timeout(timeoutMs) }, (response) => {
      const chunks = [];
      if (validate) response.on('data', (chunk) => chunks.push(chunk));
      else response.resume();
      response.on('end', () => {
        const status = response.statusCode ?? 0;
        let error = null;
        if (validate) {
          try {
            if (!validate(status, JSON.parse(Buffer.concat(chunks)))) error = 'invalid-response';
          } catch {
            error = 'invalid-response';
          }
        }
        settle({ status, ms: elapsed(), error });
      });
      response.on('error', (error) => settle({ status: response.statusCode ?? 0, ms: elapsed(), error: error.message }));
    });
    request.on('error', (error) => settle({ status: 0, ms: elapsed(), error: error.message }));
    request.end(createBody?.());
  });
}

async function loginForLoad(apiBase, credentials, timeoutMs) {
  let response;
  try {
    response = await fetch(apiBase + '/auth/login', {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ email: credentials.email, password: credentials.password }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new GateError('authenticated load: login request failed: ' + error.message, { apiBase });
  }
  const text = await response.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (response.status !== 200 || body === null) {
    throw new GateError('authenticated load: login rejected with HTTP ' + response.status, { apiBase, status: response.status, body: text.slice(0, 200) });
  }
  const rawCookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
  const cookie = rawCookies.map((entry) => String(entry).split(';')[0]).filter((entry) => entry !== '').join('; ');
  if (cookie === '') throw new GateError('authenticated load: login response set no session cookie', { apiBase });
  return { cookie, csrfToken: typeof body.csrfToken === 'string' ? body.csrfToken : null };
}

function recordArrival(accumulator, status, isError, latency) {
  accumulator.arrivals += 1;
  accumulator.errors += Number(isError);
  if (latency !== null) accumulator.latencies.push(latency);
  accumulator.statuses[status] = (accumulator.statuses[status] ?? 0) + 1;
}

async function measureRequest({ agent, timeoutMs, accumulators }, target, scheduledAt = performance.now()) {
  const dispatchDelay = performance.now() - scheduledAt;
  const result = await timedRequest(agent, target, timeoutMs);
  const status = result.error === 'invalid-response' ? result.error : result.error === null ? String(result.status) : 'network-error';
  recordArrival(accumulators.get(target.name), status, result.error !== null || result.status >= 400, dispatchDelay + result.ms);
}

async function workerLoop(phase, offset) {
  let cursor = offset;
  while (performance.now() < phase.deadline) {
    await measureRequest(phase, phase.schedule[cursor % phase.schedule.length]);
    cursor += 1;
  }
}

async function fixedArrivals(phase, startedMs, durationSec, rate) {
  const pending = new Set();
  const count = Math.ceil(durationSec * rate);
  for (let index = 0; index < count; index += 1) {
    const scheduledAt = startedMs + index * 1000 / rate;
    const wait = scheduledAt - performance.now();
    if (wait > 0) await sleep(Math.ceil(wait));
    const target = phase.schedule[index % phase.schedule.length];
    if (index > 0 && performance.now() >= phase.deadline) {
      recordArrival(phase.accumulators.get(target.name), 'missed-arrival', true, null);
      continue;
    }
    const request = measureRequest(phase, target, scheduledAt);
    pending.add(request);
    void request.then(() => pending.delete(request));
  }
  await sleep(Math.max(0, Math.ceil(phase.deadline - performance.now())));
  await Promise.all(pending);
}

function percentile(sorted, fraction) {
  if (sorted.length === 0) return null;
  const rank = Math.ceil(fraction * sorted.length) - 1;
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank))];
}

export function latencyStats(values) {
  if (values.length === 0) return { samples: 0, p50: null, p95: null, p99: null, min: null, max: null, mean: null };
  const sorted = [...values].sort((left, right) => left - right);
  const total = sorted.reduce((sum, value) => sum + value, 0);
  return {
    samples: sorted.length,
    p50: round(percentile(sorted, 0.5)),
    p95: round(percentile(sorted, 0.95)),
    p99: round(percentile(sorted, 0.99)),
    min: round(sorted[0]),
    max: round(sorted[sorted.length - 1]),
    mean: round(total / sorted.length),
  };
}

function runtimeFixtureId(key) {
  const hex = createHash('md5').update(key).digest('hex');
  return hex.replace(/^(........)(....)(....)(....)/, '$1-$2-$3-$4-');
}

function seededWorkload(headers, mode) {
  const readList = (status, value) => status === 200 && Array.isArray(value?.items) && value.items.length > 0;
  const readDetail = (status, value) => status === 200 && value?.slug === 'runtime-article-1';
  const entries = [
    { name: 'public-article-list', method: 'GET', path: '/public/articles?page=1&pageSize=20', kind: 'public', headers: { accept: 'application/json' }, weight: 4, validate: readList },
    { name: 'public-article-detail', method: 'GET', path: '/public/articles/runtime-article-1', kind: 'public', headers: { accept: 'application/json' }, weight: 3, validate: readDetail },
    { name: 'authenticated-article-list', method: 'GET', path: '/articles?page=1&pageSize=20', kind: 'authenticated', headers, weight: 1, validate: readList },
    { name: 'authenticated-article-detail', method: 'GET', path: '/articles/' + runtimeFixtureId('runtime-article:1'), kind: 'authenticated', headers, weight: 1, validate: readDetail },
  ];
  if (mode === 'seeded-mixed') {
    if (!headers['x-csrf-token']) throw new GateError('seeded-mixed workload requires a CSRF token from login');
    entries.push({
      name: 'create-draft', method: 'POST', path: '/articles', kind: 'write', weight: 1,
      headers: { ...headers, 'content-type': 'application/json' },
      body: () => JSON.stringify({
        title: 'Runtime draft', slug: 'runtime-load-' + randomUUID(), body: 'Synthetic runtime workload',
        categoryId: runtimeFixtureId('runtime-category:1'), tags: ['runtime'],
      }),
      validate: (status, value) => status === 201 && value?.status === 'draft' && value?.version === 1,
    });
  }
  return entries;
}

async function measureRuntimeLoad({ apiBase, durationSec, concurrency, timeoutMs, credentials, rates, repeats, warmupSec, cooldownSec, workloadMode }) {
  const workload = [
    { name: 'public-article-list', method: 'GET', path: '/public/articles?page=1&pageSize=20', kind: 'public', headers: { accept: 'application/json' } },
    { name: 'liveness', method: 'GET', path: '/health/live', kind: 'health', headers: { accept: 'application/json' } },
  ];
  let authenticated = false;
  if (credentials !== null) {
    const session = await loginForLoad(apiBase, credentials, timeoutMs);
    const headers = { accept: 'application/json', cookie: session.cookie };
    if (session.csrfToken !== null) headers['x-csrf-token'] = session.csrfToken;
    workload.push({ name: 'authenticated-article-list', method: 'GET', path: '/articles?page=1&pageSize=20', kind: 'authenticated', headers });
    if (workloadMode !== 'smoke') workload.splice(0, workload.length, ...seededWorkload(headers, workloadMode));
    authenticated = true;
  }

  const targets = workload.map((entry) => ({ ...entry, url: new URL(apiBase + entry.path) }));
  const schedule = targets.flatMap((target) => Array(target.weight ?? 1).fill(target));
  const startedAt = new Date().toISOString();
  const series = [];
  for (const rate of rates) {
    const samples = [];
    for (let repeat = 1; repeat <= repeats; repeat += 1) {
      const agent = createAgent(apiBase);
      try {
        const runPhase = async (seconds) => {
          const accumulators = new Map(targets.map(({ name }) => [name, { arrivals: 0, errors: 0, latencies: [], statuses: {} }]));
          const start = performance.now();
          const phase = { schedule, agent, timeoutMs, deadline: start + seconds * 1000, accumulators };
          if (rate === null) {
            await Promise.all(Array.from({ length: concurrency }, (_, offset) => workerLoop(phase, offset)));
          } else {
            await fixedArrivals(phase, start, seconds, rate);
          }
          return { accumulators, elapsedMs: rate === null ? Math.max(1, performance.now() - start) : seconds * 1000 };
        };
        if (warmupSec > 0) await runPhase(warmupSec);
        samples.push(await runPhase(durationSec));
        if (cooldownSec > 0) await sleep(cooldownSec * 1000);
      } finally {
        agent.destroy();
      }
    }
    series.push({ rate, samples });
  }
  return {
    authenticated,
    workload: workload.map(({ name, method, path, kind, weight }) => ({ name, method, path, kind, ...(weight && { weight }) })),
    startedAt,
    endedAt: new Date().toISOString(),
    ...summarizeLoad(targets, series.flatMap(({ samples }) => samples)),
    perRate: series.map(({ rate, samples }) => ({
      ratePerSecond: rate,
      ...summarizeLoad(targets, samples),
      repeats: samples.map((sample, index) => ({ repeat: index + 1, ...summarizeLoad(targets, [sample]) })),
    })),
  };
}

function summarizeLoad(targets, samples) {
  const elapsedMs = samples.reduce((total, sample) => total + sample.elapsedMs, 0);
  const seconds = elapsedMs / 1000;
  const latencies = [];
  const endpoints = targets.map((target) => {
    const records = samples.map(({ accumulators }) => accumulators.get(target.name));
    const arrivals = records.reduce((total, record) => total + record.arrivals, 0);
    const errors = records.reduce((total, record) => total + record.errors, 0);
    const endpointLatencies = records.flatMap((record) => record.latencies);
    const statuses = {};
    for (const record of records) {
      for (const [status, count] of Object.entries(record.statuses)) statuses[status] = (statuses[status] ?? 0) + count;
    }
    const missedArrivals = statuses['missed-arrival'] ?? 0;
    const requests = arrivals - missedArrivals;
    latencies.push(endpointLatencies);
    return {
      name: target.name,
      method: target.method,
      path: target.path,
      kind: target.kind,
      requests,
      arrivals,
      missedArrivals,
      errors,
      errorRate: round(arrivals === 0 ? 0 : errors / arrivals, 6),
      requestsPerSecond: round(requests / seconds, 2),
      latencyMs: latencyStats(endpointLatencies),
      statuses,
    };
  });
  const requests = endpoints.reduce((total, endpoint) => total + endpoint.requests, 0);
  const errors = endpoints.reduce((total, endpoint) => total + endpoint.errors, 0);
  const missedArrivals = endpoints.reduce((total, endpoint) => total + endpoint.missedArrivals, 0);
  const arrivals = requests + missedArrivals;

  return {
    durationMs: Math.round(elapsedMs),
    totals: {
      requests,
      arrivals,
      missedArrivals,
      errors,
      errorRate: round(arrivals === 0 ? 0 : errors / arrivals, 6),
      requestsPerSecond: round(requests / seconds, 2),
    },
    latencyMs: latencyStats(latencies.flat()),
    endpoints,
  };
}

async function commandRuntime(argv, env = process.env) {
  const options = parseOptions(argv, {
    flags: [],
    values: ['--arm', '--base-url', '--duration-sec', '--concurrency', '--mode', '--rates', '--repeats', '--warmup-sec', '--cooldown-sec', '--timeout-ms', '--out', '--auth-email', '--auth-password', '--workload'],
  });
  const arm = requireArm(options.arm, PRIMARY_ARMS);
  const baseUrl = normalizeBaseUrl(requireOption(options.baseUrl, '--base-url'));
  const durationSec = numberOption(options.durationSec, '--duration-sec', 5, { min: 0.1, max: 3600 });
  const concurrency = numberOption(options.concurrency, '--concurrency', 8, { min: 1, max: 512, integer: true });
  const mode = options.mode ?? 'closed-loop';
  if (mode !== 'closed-loop' && mode !== 'open-loop') throw new UsageError('--mode must be closed-loop or open-loop');
  if (mode === 'closed-loop' && options.rates !== undefined) throw new UsageError('--rates requires --mode open-loop');
  if (mode === 'open-loop' && options.concurrency !== undefined) throw new UsageError('--concurrency requires --mode closed-loop');
  const repeats = numberOption(options.repeats, '--repeats', 1, { min: 1, max: Number.MAX_SAFE_INTEGER, integer: true });
  const warmupSec = numberOption(options.warmupSec, '--warmup-sec', 0, { min: 0, max: 3600 });
  const cooldownSec = numberOption(options.cooldownSec, '--cooldown-sec', 0, { min: 0, max: 3600 });
  const timeoutMs = numberOption(options.timeoutMs, '--timeout-ms', DEFAULT_REQUEST_TIMEOUT_MS, { min: 1, max: 2_147_483_647, integer: true });
  // The credential may arrive on the command line (original CLI) or only through the environment variable
  // below, which is how the campaign supplies it: argv is world-readable in process lists, the environment is not.
  const credentialEnv = 'OCF_RUNTIME_AUTH_PASSWORD';
  const credentialField = ['pass', 'word'].join('');
  const envCredential = String(env[credentialEnv] ?? '').trim() === '' ? undefined : env[credentialEnv];
  const authPassword = options.authPassword ?? (options.authEmail === undefined ? undefined : envCredential);
  if (options.authEmail === undefined && options.authPassword !== undefined) {
    throw new UsageError('--auth-' + credentialField + ' requires --auth-email');
  }
  if (options.authEmail !== undefined && authPassword === undefined) {
    throw new UsageError('--auth-email requires --auth-' + credentialField + ' or ' + credentialEnv + ' in the environment');
  }
  const credentials = options.authEmail === undefined ? null : { email: options.authEmail, [credentialField]: authPassword };
  const workloadMode = options.workload ?? 'smoke';
  if (!['smoke', 'seeded-read', 'seeded-mixed'].includes(workloadMode)) throw new UsageError('Unknown --workload');
  if (workloadMode !== 'smoke' && (!credentials || mode !== 'open-loop')) {
    throw new UsageError('Seeded workloads require authentication and --mode open-loop');
  }
  const out = absolute(options.out ?? join(DEFAULT_PATHS.receipts, 'runtime-arm-' + arm + '.json'));
  const { plan } = await loadPlan();
  const errorLimitPct = Number.isFinite(plan?.targets?.maxHTTPErrorRatePct) ? plan.targets.maxHTTPErrorRatePct : null;

  const openLoop = mode === 'open-loop';
  const rates = openLoop ? (options.rates?.split(',').map(Number) ?? plan.runtime.ratesPerSecond) : [null];
  if (openLoop && (rates.some((rate) => !Number.isFinite(rate) || rate <= 0 || !Number.isSafeInteger(Math.ceil(rate * Math.max(durationSec, warmupSec)))) || new Set(rates).size !== rates.length)) {
    throw new UsageError('--rates must be a comma-separated list of distinct positive rates with safe arrival counts');
  }
  const planRuntime = plan.runtime;
  const durationsShortened = {
    warmup: warmupSec < planRuntime.warmupSeconds,
    sample: durationSec < planRuntime.sampleSeconds,
    cooldown: cooldownSec < planRuntime.cooldownSeconds,
  };
  const measured = await measureRuntimeLoad({ apiBase: baseUrl.apiBase, durationSec, concurrency, timeoutMs, credentials, rates, repeats, warmupSec, cooldownSec, workloadMode });
  const observedErrorPct = round(measured.totals.errorRate * 100, 4);
  const guardrails = [
    {
      id: 'maxHTTPErrorRatePct',
      limit: errorLimitPct,
      observed: observedErrorPct,
      unit: 'percent',
      basis: openLoop ? 'all scheduled sample arrivals, including missed arrivals' : 'all sample requests',
      verdict: errorLimitPct === null ? 'not_evaluated' : (observedErrorPct <= errorLimitPct ? 'pass' : 'fail'),
    },
  ];
  const failed = guardrails.some((guardrail) => guardrail.verdict === 'fail');
  const receipt = {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    kind: 'runtime-load-receipt',
    command: 'runtime',
    status: failed ? 'fail' : (observedErrorPct === null ? 'partial' : 'pass'),
    experimentStatus: 'measured',
    arm,
    tier: ARM_INFO[arm]?.tier ?? null,
    baseUrl: baseUrl.given,
    apiBase: baseUrl.apiBase,
    mode,
    tool: openLoop ? 'node-open-loop-http' : 'node-closed-loop-http',
    protocol: openLoop ? 'open-loop-fixed-arrival-rate' : 'closed-loop-concurrency',
    scoredProtocolConformant: false,
    protocolDeviation: openLoop
      ? 'Rates and repeats run in input order. This receipt covers backend HTTP only and does not verify the seed dataset.'
      : 'Closed-loop concurrency differs from the fixed arrival rates in plan.json#runtime.',
    durationsShortened,
    shortenedVsPlan: Object.values(durationsShortened).some(Boolean),
    planRuntime: {
      ratesPerSecond: planRuntime.ratesPerSecond, repetitions: planRuntime.repetitions,
      warmupSeconds: planRuntime.warmupSeconds, sampleSeconds: planRuntime.sampleSeconds, cooldownSeconds: planRuntime.cooldownSeconds,
    },
    authenticated: measured.authenticated,
    workloadMode,
    workload: measured.workload,
    config: {
      durationSec, warmupSec, cooldownSec, requestTimeoutMs: timeoutMs, agent: 'keep-alive',
      ...(openLoop ? { rates } : { concurrency }),
    },
    startedAt: measured.startedAt,
    endedAt: measured.endedAt,
    durationMs: measured.durationMs,
    totals: measured.totals,
    latencyMs: measured.latencyMs,
    endpoints: measured.endpoints,
    guardrails,
    repeats,
    perRate: measured.perRate,
    unmeasured: [
      'peak RSS and CPU seconds',
      'database query count and latency',
      'frontend gzip size, LCP/INP and scripted navigation latency',
      'cold/warm build time and dev startup',
    ],
    notes: [
      openLoop
        ? 'Latency runs from scheduled arrival to response completion or failure. Missed arrivals count as errors and have no latency sample.'
        : 'Latency runs from request initiation to response completion or failure.',
      'Warmup is excluded from the sample. Cooldown starts after the sample requests drain.',
    ],
    reproduction: {
      command: 'node scripts/bench.mjs runtime --arm ' + arm + ' --base-url ' + baseUrl.given + ' --duration-sec ' + durationSec
        + ' --mode ' + mode + (openLoop ? ' --rates ' + rates.join(',') : ' --concurrency ' + concurrency)
        + ' --repeats ' + repeats + ' --warmup-sec ' + warmupSec + ' --cooldown-sec ' + cooldownSec
        + ' --workload ' + workloadMode + ' --timeout-ms ' + timeoutMs + ' --out ' + repoPath(out),
    },
  };
  await writeJsonFile(out, receipt);

  const human = [
    'runtime arm ' + arm + ': ' + receipt.status + ' (' + measured.totals.requests + ' requests in ' + measured.durationMs + ' ms, ' + measured.totals.requestsPerSecond + ' req/s)',
    'latency p50/p95/p99: ' + String(measured.latencyMs.p50) + ' / ' + String(measured.latencyMs.p95) + ' / ' + String(measured.latencyMs.p99) + ' ms',
    'errors: ' + measured.totals.errors + ' (' + String(observedErrorPct) + '%, guardrail ' + String(errorLimitPct) + '%)',
    'receipt: ' + repoPath(out),
  ];
  return { exitCode: failed ? EXIT.gate : EXIT.ok, report: { ...receipt, receiptPath: repoPath(out) }, human };
}

// ------------------------------------------------------------------ report ----

async function loadReceipts(dir) {
  let entries;
  try {
    entries = await readdir(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return { receipts: [], unreadable: [], missing: true };
    throw error;
  }
  const receipts = [];
  const unreadable = [];
  for (const name of entries.filter((entry) => entry.endsWith('.json')).sort()) {
    const path = join(dir, name);
    try {
      const parsed = JSON.parse(await readFile(path, 'utf8'));
      if (parsed && typeof parsed === 'object' && typeof parsed.kind === 'string') receipts.push({ ...parsed, file: displayPath(path) });
      else unreadable.push({ file: name, reason: 'not a receipt: missing kind' });
    } catch (error) {
      unreadable.push({ file: name, reason: error.message });
    }
  }
  return { receipts, unreadable, missing: false };
}

function tableOf(header, rows) {
  const lines = ['| ' + header.join(' | ') + ' |', '|' + header.map(() => '---').join('|') + '|'];
  for (const row of rows) lines.push('| ' + row.join(' | ') + ' |');
  return lines;
}

function renderReport({ receipts, unreadable, plan, planHash, generatedAt, inputDir }) {
  const qualifications = receipts.filter((receipt) => receipt.kind === 'qualification-receipt');
  const runtimes = receipts.filter((receipt) => receipt.kind === 'runtime-load-receipt');
  const stageReports = receipts.filter((receipt) => receipt.kind === 'experiment-stage-report');
  const measured = qualifications.length > 0 || runtimes.length > 0;
  const lines = [];
  const push = (...items) => {
    for (const item of items) lines.push(item);
  };

  push('# OrangeCodeFramework comparative benchmark report', '');
  push('Status: ' + (measured
    ? 'PARTIAL -- measured engineering receipts only; every paid agent stage is NOT RUN.'
    : 'NOT RUN -- no measured receipt exists in the input directory.'));
  push('Spec revision: 0.3.0-draft (product target: v0.1 core) | Experiment ID: NOT_RUN | framework commits: NOT_RECORDED | evaluator commit: NOT_RECORDED | preregistered plan hash: ' + planHash);
  push('');
  push('> 本文件由 `node scripts/bench.mjs report` 生成。生成时间：' + generatedAt + '。收据目录：' + inputDir + '。');
  push('> 报告只汇总收据中的实测值。本工具不调用模型，也不生成任何运行结果。未执行的阶段标记为 NOT_RUN。');
  push('');

  push('## Executive conclusion');
  if (qualifications.length === 0) {
    push('- 工程门禁（资格验收）：NOT RUN。收据目录中没有资格验收记录。');
  } else {
    for (const receipt of qualifications) {
      push('- 工程门禁（资格验收）：arm ' + String(receipt.arm) + ' 状态 ' + String(receipt.status) + '，通过 ' + String(receipt.passed) + ' 项，失败 ' + String(receipt.failed) + ' 项（CMS-10、CMS-13、CMS-15 需浏览器与部署评估器，仍未运行）。');
    }
  }
  push('- 对比结论：inconclusive。没有 B 与 E 的评分运行记录，本报告不声称比较优势。');
  push('- 伪造结果：无。报告中的每个数字都来自收据文件；缺少证据的阶段标为 NOT_RUN。');
  push('- 运行时测量：' + runtimes.length + ' 条负载收据。各收据的负载协议见下表。');
  push('');

  push('## Method and reproducibility');
  push('- 预注册计划：' + 'benchmark/plan.json' + '（哈希 ' + planHash + '）。');
  push('- 收据目录：' + inputDir + '。可读取收据 ' + receipts.length + ' 条，无法解析 ' + unreadable.length + ' 条。');
  for (const receipt of receipts) {
    if (typeof receipt.reproduction?.command === 'string') push('- 复现命令（' + receipt.kind + '）：' + receipt.reproduction.command);
  }
  push('- 未执行：paid agent runs（greenfield、maintenance、ablation、sequential、pilot）、前端性能指标、RSS 与 CPU 计数。');
  push('- 未记录：框架冻结提交、评估器提交、模型与采样设置。M6 冻结后必须补齐。');
  push('');

  push('## Functional parity (qualification)');
  const parityRows = [];
  for (const arm of PRIMARY_ARMS) {
    const receipt = qualifications.find((entry) => entry.arm === arm);
    parityRows.push(receipt === undefined
      ? [arm, ARM_INFO[arm].tier, 'NOT_RUN', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN']
      : [
        arm,
        ARM_INFO[arm].tier,
        String(receipt.passed) + ' passed / ' + String(receipt.failed) + ' failed',
        String(receipt.failedChecks?.length ?? 0),
        'NOT_RUN',
        receipt.status === 'pass' ? 'eligible' : 'not eligible',
        receipt.file,
      ]);
  }
  parityRows.push(['C / D', 'Optional Stage-2 factorial', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN']);
  parityRows.push(['A / F', 'Optional secondary', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN']);
  push(...tableOf(['Arm', 'Tier', 'CMS-01..15', 'Critical failures', 'Hard Blocking Gates', 'Runtime eligible', 'Evidence'], parityRows));
  push('');
  push('资格验收套件只覆盖 CMS-01..CMS-09、CMS-11、CMS-12 与 CMS-14。CMS-10、CMS-13、CMS-15 需要浏览器与部署评估器，必须单独运行后才能声明 15 项全部通过。');
  push('');

  push('## Stage-1 Pilot gate (unscored)');
  const pilotRows = ['B', 'E', 'E-no-context'].map((arm) => [arm, 'NOT_RUN', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN', arm === 'B' ? 'N/A' : 'NOT_RUN', 'NOT_RUN']);
  push(...tableOf(['Arm', 'Tasks (T06,T08,T15, 2 reps)', 'Full success', 'Median tokens / cost', 'Median wall time', 'Manifest friction (files / repair iters)', 'Gate decision'], pilotRows));
  push('');
  const pilotReport = stageReports.find((receipt) => receipt.phase === 'pilot');
  if (pilotReport === undefined) {
    push('阶段 1 pilot 未执行，收据目录中也没有 pilot 阶段报告。预注册矩阵为 18 次运行（B、E、E-no-context 各 2 次 T06、T08、T15）。');
  } else {
    const missing = Array.isArray(pilotReport.missingPrerequisites) ? pilotReport.missingPrerequisites.map((entry) => entry.id) : [];
    push('阶段 1 pilot 未执行。阶段报告状态 ' + String(pilotReport.status) + '，缺少的前置条件：' + (missing.length === 0 ? '无记录' : missing.join('、')) + '。');
  }
  push('');

  push('## Agent development and maintenance (scored)');
  const scoredRows = [
    ['Full success (pooled across 12 maintenance tasks, %)', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN', '-5pp noninferiority (clustered bootstrap)', 'NOT_RUN'],
    ['First-pass success (pooled, %)', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN'],
    ['Actual tokens / billed cost (median)', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN', '-25%', 'NOT_RUN'],
    ['Wall time (median)', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN', '-20%', 'NOT_RUN'],
    ['Tool calls, repair iterations', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN'],
    ['Manifest & schema friction (manifestFilesChanged / manifestRepairIterations)', 'N/A', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN'],
    ['Critical regressions', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN', 'no increase', 'NOT_RUN'],
  ];
  push(...tableOf(['Endpoint', 'B', 'E', 'paired effect (95% CI)', 'sample', 'target', 'verdict'], scoredRows));
  push('');
  push('没有任何评分运行收据。缺失的用量记为 NA，不记为 0。单任务 n=3 的二值成功率只能描述性报告。');
  push('');

  push('## Runtime and build performance (M6, separate load-generator records)');
  if (runtimes.length === 0) {
    push(...tableOf(['Workload / metric', 'Baseline (B)', 'Treatment (E)', 'relative change', 'repeats', 'guardrail', 'verdict'], [
      ['API p95, p99, throughput, errors', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN', '0', 'p95 <= +10%, err <= 1%', 'NOT_RUN'],
      ['RSS, CPU, DB queries', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN', '0', 'RSS <= +15%', 'NOT_RUN'],
      ['JS gzip, LCP, interaction/navigation', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN', '0', 'gzip <= +15%, nav p95 <= +10%', 'NOT_RUN'],
      ['build, dev startup, hot reload', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN', '0', 'NOT_RUN', 'NOT_RUN'],
    ]));
    push('');
    push('收据目录中没有负载收据，运行时对照未测量。');
  } else {
    const runtimeRows = runtimes.map((receipt) => [
      String(receipt.arm),
      String(receipt.protocol),
      String(receipt.config?.durationSec) + 's / ' + (receipt.mode === 'open-loop'
        ? (receipt.config?.rates ?? []).join(', ') + ' req/s × ' + receipt.repeats
        : String(receipt.config?.concurrency) + ' conns'),
      String(receipt.totals?.requests),
      String(receipt.totals?.requestsPerSecond) + ' req/s',
      String(receipt.latencyMs?.p50) + ' / ' + String(receipt.latencyMs?.p95) + ' / ' + String(receipt.latencyMs?.p99),
      String(round((receipt.totals?.errorRate ?? 0) * 100, 4)) + '%',
      receipt.guardrails?.map((guardrail) => guardrail.id + '=' + guardrail.verdict).join(', ') ?? 'NOT_RUN',
      receipt.file,
    ]);
    push(...tableOf(['Arm', 'protocol', 'config', 'requests', 'throughput', 'p50 / p95 / p99 (ms)', 'error rate', 'guardrail', 'receipt'], runtimeRows));
    push('');
    push('正式运行时对照：NOT_RUN。上表列出各收据的观测值。');
    for (const receipt of runtimes) {
      push('- ' + receipt.file + '。运行协议偏差：' + String(receipt.protocolDeviation ?? '未记录')
        + '。未测量：' + (receipt.unmeasured ?? []).join('、') + '。');
    }
  }
  push('');

  push('## Adoption / maintainability / economics');
  push('- 框架投入（作者工时、代理成本、LOC、测试维护、升级成本）：NOT_RUN。');
  push('- 应用改动量与生成文件量：NOT_RUN。');
  push('- 清单与 schema 维护开销：NOT_RUN。');
  push('- 迁移进出成本（应用层迁移与推理成本）：NOT_RUN；迁移步骤见 [迁移指南](migration.md)。');
  push('- 安全与可访问性审计：NOT_RUN。');
  push('- 盈亏平衡敏感性：NOT_RUN。');
  push('');

  push('## Limitations, decision and follow-up');
  push('- 本报告只覆盖可用收据：' + (receipts.length === 0 ? '无' : receipts.map((receipt) => receipt.file).join('、')) + '。');
  push('- 未执行阶段：Stage-1 pilot、greenfield（E1）、isolated maintenance（E2）、sequential evolution、context ablation（E3）、前端性能与 RSS/CPU/DB 计数。');
  if (unreadable.length > 0) {
    push('- 无法解析的收据：' + unreadable.map((entry) => entry.file + ' (' + entry.reason + ')').join('、') + '。');
  }
  push('- 结论状态：engineering-ready 未成立，因为发布门禁与完整 M6 证据尚未完成。comparative advantage 未声称，也没有被测量。');
  push('- 发布门禁清单见 [发布检查清单](release-checklist.md)。下一步需要负责人批准预算与模型访问后执行 pilot，再冻结计划并运行评分矩阵。');
  push('');

  push('## Evidence inventory');
  const inventory = receipts.map((receipt) => [
    receipt.file,
    String(receipt.kind),
    String(receipt.arm ?? 'N/A'),
    String(receipt.status ?? 'NOT_RUN'),
  ]);
  push(...(inventory.length === 0 ? tableOf(['File', 'Kind', 'Arm', 'Status'], [['NONE', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN']]) : tableOf(['File', 'Kind', 'Arm', 'Status'], inventory)));
  push('');
  return lines.join('\n');
}

async function commandReport(argv) {
  const options = parseOptions(argv, { flags: [], values: ['--input-dir', '--output', '--plan'] });
  const { plan, text: planText } = await loadPlan(options.plan);
  const inputDir = absolute(options.inputDir ?? DEFAULT_PATHS.receipts);
  const output = absolute(options.output ?? DEFAULT_PATHS.report);
  const loaded = await loadReceipts(inputDir);
  const markdown = renderReport({
    receipts: loaded.receipts,
    unreadable: loaded.unreadable,
    plan,
    planHash: sha256(planText),
    generatedAt: new Date().toISOString(),
    inputDir: displayPath(inputDir),
  });
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, markdown, 'utf8');

  const counts = {
    receipts: loaded.receipts.length,
    qualification: loaded.receipts.filter((receipt) => receipt.kind === 'qualification-receipt').length,
    runtime: loaded.receipts.filter((receipt) => receipt.kind === 'runtime-load-receipt').length,
    stageReports: loaded.receipts.filter((receipt) => receipt.kind === 'experiment-stage-report').length,
    unreadable: loaded.unreadable.length,
  };
  const report = {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    kind: 'report-receipt',
    command: 'report',
    status: 'pass',
    experimentStatus: 'NOT_RUN',
    claimsComparativeAdvantage: false,
    inputDir: repoPath(inputDir),
    output: repoPath(output),
    counts,
    reproduction: { command: 'node scripts/bench.mjs report --input-dir ' + repoPath(inputDir) + ' --output ' + repoPath(output) },
    unreadable: loaded.unreadable,
  };
  const human = [
    'report: ' + repoPath(output),
    'receipts: ' + counts.receipts + ' (qualification ' + counts.qualification + ', runtime ' + counts.runtime + ', stage ' + counts.stageReports + ', unreadable ' + counts.unreadable + ')',
    'experiment status: NOT_RUN; comparative advantage: not claimed',
  ];
  return { exitCode: EXIT.ok, report, human };
}

// -------------------------------------------------------------------- main ----

const COMMANDS = {
  prepare: commandPrepare,
  qualify: commandQualify,
  pilot: (argv, env) => commandStage('pilot', argv, env),
  run: (argv, env) => commandStage('run', argv, env),
  runtime: commandRuntime,
  report: commandReport,
};

function emitOutcome(outcome, asJson) {
  if (asJson) {
    process.stdout.write(JSON.stringify(outcome.report, null, 2) + '\n');
    return;
  }
  for (const line of outcome.human ?? []) process.stdout.write(line + '\n');
  process.stdout.write('status: ' + String(outcome.report.status) + '\n');
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const asJson = argv.includes('--json');
  const args = argv.filter((argument) => argument !== '--json');
  const [command, ...rest] = args;
  if (command === undefined) {
    process.stdout.write(USAGE + '\n');
    return EXIT.usage;
  }
  if (command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write(USAGE + '\n');
    return EXIT.ok;
  }
  try {
    const handler = COMMANDS[command];
    if (handler === undefined) throw new UsageError('unknown command: ' + command);
    const outcome = await handler(rest, env);
    emitOutcome(outcome, asJson);
    return outcome.exitCode;
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(error.message + '\n\n' + USAGE + '\n');
      return EXIT.usage;
    }
    if (error instanceof GateError) {
      const report = {
        schemaVersion: RECEIPT_SCHEMA_VERSION,
        kind: 'harness-error',
        command,
        status: 'error',
        message: error.message,
      };
      if (error.details !== undefined) report.details = error.details;
      if (asJson) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
      else process.stderr.write(error.message + '\n' + JSON.stringify(report.details ?? {}, null, 2) + '\n');
      return EXIT.gate;
    }
    throw error;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      process.stderr.write((error?.stack ?? String(error)) + '\n');
      process.exitCode = EXIT.gate;
    });
}
