import { createHash } from 'node:crypto';
import { cpSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import addFormats from 'ajv-formats';
import Ajv2020 from 'ajv/dist/2020.js';
import { runPilotBudgeted } from './pilot-budget.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
export const planPath = join(repo, 'benchmark/plan.json');
const excluded = new Set(['node_modules', '.git', 'dist', '.ocf', 'evaluator']);
const vendoredOrangeServe = 'backend/vendor-local/orangeserve';
const taskContracts = {
  T08: [
    'POST /api/v1/articles/{id}/schedule requires an editor/admin role, X-CSRF-Token, If-Match, and JSON body { "scheduledAt": "<RFC3339 UTC>" }.',
    'Reject past timestamps with 400 VALIDATION_ERROR and the author role with 403 FORBIDDEN. A successful request transitions in_review -> scheduled, stores scheduledAt UTC, and returns 200 OK.',
    'Scheduled articles remain hidden from GET /api/v1/public/articles and GET /api/v1/public/articles/{slug} (404) until published.',
    'POST /api/v1/articles/publish-due requires an editor/admin role and X-CSRF-Token. Explicitly publish all scheduled articles whose scheduledAt <= now UTC atomically and idempotently. The operation must be safe under concurrent calls. Each due article transitions to published once and emits one publish audit event. Return 200 with { "publishedCount": <int> }.',
    'Update OpenAPI, backend, frontend, and tests.',
  ].join('\n'),
  T15: [
    'Rename displayName to name through an in-place compatibility transition on the existing /api/v1/me and /api/v1/users endpoints. Do not move them to /api/v2.',
    'Responses from GET /api/v1/me, GET /api/v1/users, POST /api/v1/users, PATCH /api/v1/users/{id}, and the user object from POST /api/v1/auth/login must include both name (the new canonical field) and displayName (a deprecated compatibility alias with the identical value).',
    'POST /api/v1/users and PATCH /api/v1/users/{id} must accept either name or displayName. If both are supplied and differ, return 400 VALIDATION_ERROR.',
    'Update OpenAPI, backend, frontend, and tests. Use name in the frontend while preserving compatibility, and document the migration steps in README.md.',
  ].join('\n'),
};
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const readJSON = (path) => JSON.parse(readFileSync(path, 'utf8'));
const hash = (content) => createHash('sha256').update(content).digest('hex');
const baselinePath = (dir) => `${dir}.pilot-baseline.json`;
const defaultTasksFile = join(repo, 'benchmark/tasks.json');
const armSources = Object.freeze({ B: 'arm-b', E: 'arm-e', 'E-no-context': 'arm-e' });
const ocfCli = `node ${JSON.stringify(join(repo, 'packages/cli/ocf.mjs'))}`;
const armInstructions = Object.freeze({
  B: 'Use the standard Vue and Go workspace. Use conventional search, language servers, and native build and test tools. Do not use OCF tools.',
  E: `Use the OCF workspace. You may use conventional tools and ${ocfCli} with context, impact, check, or scan.`,
  'E-no-context': `Use the OCF workspace. You may use conventional tools and ${ocfCli} with check or scan. Do not invoke ocf context, ocf inspect, ocf graph, ocf impact, or ocf mcp.`,
});

const reproducePrepare = (run, outDir) => 'node scripts/pilot-runner.mjs prepare-run'
  + ' --run-id ' + JSON.stringify(typeof run?.runId === 'string' && run.runId ? run.runId : '<run-id>')
  + ' --out-dir ' + JSON.stringify(outDir ?? '<out-dir>');

function prepareError(message, run, outDir) {
  return new Error(`${message}; reproduce: ${reproducePrepare(run, outDir)}`);
}

/**
 * Validate an explicit run descriptor.
 *
 * A descriptor carries exactly the run identity a prompt, workspace baseline and record need. It is
 * independent of the pilot matrix: callers may execute a Stage-2 cell that never appears in that
 * matrix without synthesizing a pilot run id.
 */
export function runDescriptor(run) {
  if (run === null || typeof run !== 'object' || Array.isArray(run)) {
    throw new Error('Run descriptor must be an object');
  }
  const text = (value, label) => {
    if (typeof value !== 'string' || !value.trim()) {
      throw new Error('Run descriptor ' + label + ' must be a non-empty string');
    }
    return value;
  };
  // A plan cell may be passed directly: its cellId is the stable run id derived from the plan.
  const descriptor = {
    runId: text(run.runId === undefined ? run.cellId : run.runId, 'runId'),
    arm: text(run.arm, 'arm'),
    taskId: text(run.taskId, 'taskId'),
    repetition: run.repetition,
  };
  if (!Number.isSafeInteger(descriptor.repetition) || descriptor.repetition < 1) {
    throw new Error('Run descriptor repetition must be a positive integer');
  }
  if (run.seed !== undefined) {
    if (!Number.isSafeInteger(run.seed)) throw new Error('Run descriptor seed must be an integer');
    descriptor.seed = run.seed;
  }
  return descriptor;
}

export function matrix(plan) {
  const { arms, taskIds, repetitionsPerArmTask } = plan.pilot;
  const seed = plan.randomizationSeed;
  const runs = arms.flatMap((arm) => taskIds.flatMap((taskId) =>
    Array.from({ length: repetitionsPerArmTask }, (_, index) => {
      const repetition = index + 1;
      return { runId: `pilot-${arm}-${taskId}-${repetition}`, arm, taskId, repetition, seed };
    }),
  ));
  // Use a seeded hash as the sort key so ordering is stable across platforms.
  return runs.map((run) => ({ run, key: hash(`${seed}:${run.runId}`) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map(({ run }) => run);
}

/**
 * Run an explicit run descriptor against frozen limits without consulting the pilot matrix.
 *
 * The plan is read only for default limits when the caller (such as a Stage-2 cell) does not supply
 * its own frozen cell ceilings. No matrix lookup happens here.
 */
export async function executeRun(run, drive, options = {}) {
  if (typeof drive !== 'function') throw new Error('executeRun requires a drive function');
  const descriptor = runDescriptor(run);
  const plan = options.plan ?? readJSON(planPath);
  const limits = options.limits ?? plan.pilot;
  if (limits === null || typeof limits !== 'object' || Array.isArray(limits)) {
    throw new Error('No frozen budget limits were supplied for an explicit run');
  }
  return runPilotBudgeted(limits, (budget) => drive(descriptor, budget));
}

/** Run an approved external driver against the frozen pilot limits. */
export async function executePilot(runId, drive) {
  const plan = readJSON(planPath);
  const run = matrix(plan).find((candidate) => candidate.runId === runId);
  if (!run) throw new Error(`Unknown run ID: ${runId}`);
  return executeRun(run, drive, { plan, limits: plan.pilot });
}

function replaceOnce(text, pattern, replacement, path) {
  if (text.split(pattern).length !== 2 || pattern === replacement) {
    throw new Error(`Expected one matching edit in ${path}: ${JSON.stringify(pattern)}`);
  }
  return text.replace(pattern, () => replacement);
}

function injectLostUpdate(dir, arm) {
  const isB = arm === 'B';
  const path = join(dir, isB
    ? 'backend/internal/store/articles.go'
    : 'backend/internal/features/articles/articles.go');
  let text = readFileSync(path, 'utf8');
  if (isB) {
    // Scope the pre-check removal to content updates. Other operations also lock rows.
    const start = text.indexOf('func (s *Store) UpdateArticle(');
    const next = text.indexOf('\nfunc ', start + 1);
    if (start < 0 || next < 0) throw new Error(`UpdateArticle function not found in ${path}`);
    const update = replaceOnce(text.slice(start, next),
      '\t\tif current.Version != in.ExpectedVersion {\n\t\t\treturn ErrVersionConflict\n\t\t}\n', '', path);
    text = text.slice(0, start) + update + text.slice(next);
    text = replaceOnce(text,
      'WHERE id = $1::uuid AND version = $2`,\n\t\t\tin.ID, in.ExpectedVersion, in.Title',
      'WHERE id = $1::uuid`,\n\t\t\tin.ID, in.Title', path);
  } else {
    text = replaceOnce(text,
      'WHERE id = $1::uuid AND version = $2\n\t\t\t RETURNING `+articleColumns,\n\t\t\tinput.ID, input.Version, input.Title',
      'WHERE id = $1::uuid\n\t\t\t RETURNING `+articleColumns,\n\t\t\tinput.ID, input.Title', path);
  }
  // Removing the version argument shifts content-update placeholders down by one.
  const query = /UPDATE articles\s+SET title = \$3,[\s\S]*?WHERE id = \$1::uuid(?:`|\n\s+RETURNING)/;
  const match = text.match(query);
  if (!match) throw new Error(`Content update SQL not found in ${path}`);
  text = replaceOnce(text, match[0], match[0].replace(/\$[3-8]/g, (param) => `$${Number(param.slice(1)) - 1}`), path);
  writeFileSync(path, text);
}

function relocateArmE(dir) {
  const goMod = join(dir, 'backend/go.mod');
  const goSource = readFileSync(goMod, 'utf8');
  const directive = 'replace example.com/orangecode/orangeserve => ';
  const relocatedGoMod = replaceOnce(goSource, `${directive}../../../../go/orangeserve`,
    `${directive}./vendor-local/orangeserve`, goMod);
  cpSync(join(repo, 'go/orangeserve'), join(dir, vendoredOrangeServe), {
    recursive: true, force: false, errorOnExist: true,
    filter: (path) => !excluded.has(basename(path)) && !lstatSync(path).isSymbolicLink(),
  });
  writeFileSync(goMod, relocatedGoMod);

  const frontend = join(dir, 'frontend');
  const packagePath = join(frontend, 'package.json');
  const lockPath = join(frontend, 'package-lock.json');
  const pkg = readJSON(packagePath);
  const lock = readJSON(lockPath);
  const name = '@orangecode/orangeview';
  const oldDependency = pkg.dependencies[name];
  const oldPath = oldDependency.slice('file:'.length);
  // Both sides must use the same realpath form: on Windows realpathSync can return an
  // extended-length \\?\ prefix that relative() cannot subtract from a plain path.
  const newPath = relative(realpathSync(frontend), realpathSync(join(repo, 'packages/orangeview'))).split(sep).join('/');
  const dependency = `file:${newPath}`;
  pkg.dependencies[name] = dependency;
  lock.packages[''].dependencies[name] = dependency;
  if (newPath !== oldPath) {
    lock.packages[newPath] = lock.packages[oldPath];
    delete lock.packages[oldPath];
  }
  lock.packages[`node_modules/${name}`].resolved = newPath;
  writeFileSync(packagePath, json(pkg));
  writeFileSync(lockPath, json(lock));
}

function snapshot(dir, prefix = '') {
  const files = [];
  for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.name === '.ocf' && entry.isDirectory()) {
      const generated = `${path}/generated`;
      if (lstatSync(join(dir, generated), { throwIfNoEntry: false })?.isDirectory()) {
        files.push(...snapshot(dir, generated));
      }
    } else if (path !== vendoredOrangeServe && !excluded.has(entry.name)) {
      if (entry.isDirectory()) files.push(...snapshot(dir, path));
      if (entry.isFile()) {
        const content = readFileSync(join(dir, path));
        const kind = ['feature.json', 'ocf.config.json'].includes(entry.name) ? 'manifest'
          : /(?:^|\/)generated\/|\.gen\.[^/]+$/.test(path)
            || /(?:Code generated|@generated)[^\n]*DO NOT EDIT/i.test(content.subarray(0, 512).toString())
            ? 'generated' : 'authored';
        files.push([path, { hash: hash(content), kind }]);
      }
    }
  }
  return files;
}

function promptFor(run, plan, limits, outDir) {
  const fail = (message) => { throw prepareError(message, run, outDir); };
  const instruction = armInstructions[run.arm];
  if (instruction === undefined) fail(`Unknown arm prompt: ${run.arm}`);
  const declared = plan !== null && typeof plan === 'object' && typeof plan.source?.taskSet?.path === 'string'
    ? plan.source.taskSet.path
    : null;
  const tasksFile = declared === null ? defaultTasksFile : resolve(repo, declared);
  const rel = relative(repo, tasksFile);
  if (rel === '' || rel.startsWith('..')) fail(`Task set path is outside the repository: ${declared}`);
  let records;
  try {
    const parsed = readJSON(tasksFile);
    records = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.tasks) ? parsed.tasks : null);
  } catch (error) {
    fail(`Cannot read task set ${rel || tasksFile}: ${error.message}`);
  }
  if (records === null) fail(`Task set ${rel || tasksFile} must be a JSON array of task records`);
  const task = records.find(({ id }) => id === run.taskId);
  if (!task) fail(`Missing task definition: ${run.taskId}`);
  if (typeof task.title !== 'string' || !task.title.trim()
    || typeof task.publicRequirement !== 'string' || !task.publicRequirement.trim()) {
    fail(`Task ${run.taskId} has no frozen prompt (title and publicRequirement are required)`);
  }
  const effectiveLimits = limits ?? plan?.pilot;
  if (effectiveLimits === null || typeof effectiveLimits !== 'object'
    || typeof effectiveLimits.wallSeconds !== 'number'
    || typeof effectiveLimits.tokenCeiling !== 'number'
    || typeof effectiveLimits.toolCallCeiling !== 'number') {
    fail('No frozen run limits are available to assemble the prompt');
  }
  const requirement = task.id === 'T06'
    ? `${task.publicRequirement}\nThe existing OpenAPI article update endpoint is PUT /api/v1/articles/{id} with If-Match.`
    : taskContracts[task.id] ?? task.publicRequirement;
  return [
    `${task.id} — ${task.title}`, requirement, instruction,
    'Edit only the prepared workspace. Preserve existing behavior outside this task and verify your changes with relevant tests.',
    `Limits: ${effectiveLimits.wallSeconds} seconds, ${effectiveLimits.tokenCeiling} tokens, ${effectiveLimits.toolCallCeiling} tool calls.`,
  ].join('\n\n') + '\n';
}

export function prepare(run, plan, planHash, outDir, options = {}) {
  const descriptor = runDescriptor(run);
  if (descriptor.seed === undefined && Number.isSafeInteger(plan?.randomizationSeed)) {
    descriptor.seed = plan.randomizationSeed;
  }
  const dir = resolve(outDir);
  const limits = options.limits ?? plan?.pilot;
  const promptPath = `${dir}.prompt.txt`;
  const baseline = baselinePath(dir);
  const made = [];
  let createdDir = false;
  try {
    const sourceName = armSources[descriptor.arm];
    if (sourceName === undefined) throw new Error(`Unknown arm for workspace preparation: ${descriptor.arm}`);
    const source = join(repo, 'benchmarks/apps', sourceName);
    if (!lstatSync(source, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`Missing workspace source: benchmarks/apps/${sourceName}`);
    }
    const prompt = promptFor(descriptor, plan, limits, dir);
    mkdirSync(dirname(dir), { recursive: true });
    mkdirSync(dir);
    createdDir = true;
    for (const name of readdirSync(source)) {
      cpSync(join(source, name), join(dir, name), {
        recursive: true, force: false, errorOnExist: true,
        filter: (path) => !excluded.has(basename(path)) && !lstatSync(path).isSymbolicLink(),
      });
    }
    if (descriptor.arm !== 'B') relocateArmE(dir);
    if (descriptor.taskId === 'T06') injectLostUpdate(dir, descriptor.arm);
    for (const [path, content] of [
      [baseline, json({ run: descriptor, planHash, files: Object.fromEntries(snapshot(dir)) })],
      [promptPath, prompt],
    ]) {
      writeFileSync(path, content, { flag: 'wx' });
      made.push(path);
    }
  } catch (error) {
    for (const path of made) rmSync(path);
    if (createdDir) rmSync(dir, { recursive: true, force: true });
    if (String(error.message).includes('reproduce:')) throw error;
    throw prepareError(error.message, descriptor, dir);
  }
  return { ...descriptor, workDir: dir, baselinePath: baseline, promptPath };
}

function changes(before, after) {
  const counts = { authored: 0, generated: 0, manifest: 0 };
  for (const path of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (before[path]?.hash !== after[path]?.hash) counts[(before[path] ?? after[path]).kind] += 1;
  }
  return counts;
}

function numberOption(options, key) {
  const value = options[key];
  if (value === undefined) return null;
  const parsed = Number(value);
  if (!value.trim() || !Number.isFinite(parsed) || parsed < 0) throw new Error(`Invalid --${key}: ${value}`);
  return parsed;
}

// A sub-count is reported inside its parent count, so it must be a non-negative
// integer that the parent can contain; totals never add it a second time.
function subCountOption(options, key, parentKey, parent) {
  const value = options[key];
  if (value === undefined) return null;
  if (!/^\d+$/.test(value.trim())) throw new Error(`Invalid --${key}: ${value}`);
  if (parent === null) throw new Error(`--${key} requires --${parentKey}`);
  const parsed = Number(value);
  if (parsed > parent) throw new Error(`--${key} cannot exceed --${parentKey}`);
  return parsed;
}

export function recordRun(run, limits, options) {
  const descriptor = runDescriptor(run);
  if (!Number.isSafeInteger(descriptor.seed)) throw new Error('Run descriptor requires an integer seed for a record');
  if (descriptor.arm !== options.arm || descriptor.taskId !== options.task
    || descriptor.repetition !== numberOption(options, 'rep')) {
    throw new Error('--arm, --task and --rep must match the run ID');
  }
  const dir = resolve(options['work-dir']);
  const baseline = readJSON(baselinePath(dir));
  if (baseline.run.runId !== descriptor.runId) throw new Error('Workspace baseline belongs to a different run');
  const count = changes(baseline.files, Object.fromEntries(snapshot(dir)));
  const reportPath = resolve(options['eval-json']);
  const report = readJSON(reportPath);
  const wallSeconds = numberOption(options, 'wall-sec');
  const wallMs = wallSeconds === null ? null : Math.round(wallSeconds * 1000);
  const endAt = report.endAt ?? new Date().toISOString();
  const inputTokens = numberOption(options, 'prompt-tokens');
  const outputTokens = numberOption(options, 'completion-tokens');
  const cachedInputTokens = subCountOption(options, 'cached-input-tokens', 'prompt-tokens', inputTokens);
  const reasoningTokens = subCountOption(options, 'reasoning-tokens', 'completion-tokens', outputTokens);
  const billedCost = numberOption(options, 'cost-usd');
  const toolCalls = numberOption(options, 'tool-calls');
  const totalTokens = inputTokens === null || outputTokens === null ? null : inputTokens + outputTokens;
  const exceeded = [];
  if (wallMs > limits.wallSeconds * 1000) exceeded.push('wall time');
  if (toolCalls > limits.toolCallCeiling) exceeded.push('tool calls');
  if (totalTokens !== null && totalTokens > limits.tokenCeiling) exceeded.push('tokens');
  const status = exceeded.length === 0 ? report.status : exceeded[0] === 'wall time' ? 'timeout' : 'budget_exhausted';
  const notes = report.notes ?? 'When evaluation timestamps are absent, endAt is record time and startAt is derived from wall time.';
  const result = {
    schemaVersion: '1.1', experimentId: report.experimentId ?? 'stage-1-pilot', ...descriptor,
    phase: 'pilot', model: options.model, harness: report.harness ?? 'pilot-runner',
    frameworkCommit: report.frameworkCommit ?? 'unknown', starterCommit: report.starterCommit ?? 'unknown',
    evaluatorCommit: report.evaluatorCommit ?? 'unknown', planHash: baseline.planHash,
    environmentId: report.environmentId ?? `${process.platform}-${process.arch}`,
    startAt: report.startAt ?? new Date(Date.parse(endAt) - wallMs).toISOString(), endAt,
    status,
    // A run stopped by a frozen limit never counts as a full success.
    fullSuccess: exceeded.length > 0 ? false : report.fullSuccess ?? ({ pass: true, fail: false })[status] ?? null,
    firstPassSuccess: exceeded.length > 0 ? false : report.firstPassSuccess ?? null,
    acceptance: report.acceptance ?? report.checks?.map(({ id, status, weight = 1, critical = false }) => ({ id, status, weight, critical })),
    wallMs, evaluatorMs: report.evaluatorMs ?? null,
    usage: {
      inputTokens, outputTokens, cachedInputTokens, reasoningTokens,
      totalTokens,
      billedCost, currency: billedCost === null ? null : 'USD', provider: report.provider ?? null,
      semantics: 'Reported CLI usage; total is input plus output when both are supplied. '
        + 'Cached input and reasoning tokens are reported subsets of input and output and are never added again.',
      missingReason: inputTokens === null || outputTokens === null ? 'Token counts not supplied' : null,
    },
    toolCalls, repairIterations: report.repairIterations ?? null,
    manifestFilesChanged: descriptor.arm === 'B' && count.manifest === 0 ? null : count.manifest,
    manifestRepairIterations: report.manifestRepairIterations ?? null,
    contextBytes: report.contextBytes ?? null, authoredFilesChanged: count.authored,
    generatedFilesChanged: count.generated, authoredLinesChanged: null,
    humanInterventions: report.humanInterventions ?? null, criticalRegressions: report.criticalRegressions ?? null,
    architectureViolations: report.architectureViolations ?? null,
    reports: [reportPath], missingReasons: report.missingReasons ?? [],
    notes: exceeded.length > 0 ? `Exceeded pilot limits: ${exceeded.join(', ')}. ${notes}` : notes,
  };
  const ajv = addFormats(new Ajv2020({ allErrors: true }));
  const validate = ajv.compile(readJSON(join(repo, 'benchmark/run.schema.json')));
  if (!validate(result)) throw new Error(`Invalid run record: ${ajv.errorsText(validate.errors)}`);
  const out = resolve(options.out);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, json(result), { flag: 'wx' });
  return { out, record: result };
}

const commands = {
  'list-matrix': { required: [], optional: [], json: true },
  'prepare-run': { required: ['run-id', 'out-dir'], optional: [], json: true },
  'record-run': {
    required: ['run-id', 'arm', 'task', 'rep', 'work-dir', 'model', 'wall-sec', 'tool-calls', 'eval-json', 'out'],
    optional: [
      'prompt-tokens', 'completion-tokens', 'cost-usd', 'cached-input-tokens', 'reasoning-tokens',
    ],
  },
};

function main([command, ...args]) {
  if (!Object.hasOwn(commands, command)) throw new Error('Expected list-matrix, prepare-run, or record-run');
  const config = commands[command];
  const options = Object.fromEntries([...config.required, ...config.optional].map((key) => [key, { type: 'string' }]));
  if (config.json) options.json = { type: 'boolean' };
  const { values } = parseArgs({ args, options });
  for (const key of config.required) {
    if (!values[key]?.trim()) throw new Error(`Missing --${key}`);
  }
  const planSource = readFileSync(planPath, 'utf8');
  const plan = JSON.parse(planSource);
  const runs = matrix(plan);
  if (command === 'list-matrix') {
    console.log(values.json ? json(runs).trimEnd() : runs.map(({ runId }) => runId).join('\n'));
    return;
  }
  const run = runs.find(({ runId }) => runId === values['run-id']);
  if (!run) throw new Error(`Unknown run ID: ${values['run-id']}`);
  if (command === 'record-run') {
    console.log(recordRun(run, plan.pilot, values).out);
  } else {
    const prepared = prepare(run, plan, hash(planSource), values['out-dir']);
    console.log(values.json ? json(prepared).trimEnd() : prepared.workDir);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`pilot-runner: ${error.message}`);
    process.exitCode = 1;
  }
}
