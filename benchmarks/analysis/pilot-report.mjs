#!/usr/bin/env node
// Descriptive aggregation of Stage-1 pilot evidence.
//
// One pilot run leaves two files: `<runId>.evaluation.json` (evaluator verdict, observed limits and the
// recorded list of exceeded declared limits) and `<runId>.trace.json` (the v1.1 run record with usage,
// wall time and acceptance results). This module pairs them and reports counts, failures, cost and
// percentiles per arm and per task.
//
// The report is deliberately descriptive. The pilot has at most two repetitions per arm x task, so no
// significance test, confidence interval, effect size or cross-arm claim is computed. Missing values
// stay `null` in JSON and render as `NA` in Markdown; a missing cost or token count is never written
// as 0.
//
// "Exceeded a declared limit" is never re-derived here. It is the `evaluation.exceeds` field written by
// the frozen executor that applied the declared pilot ceilings; the report only aggregates the recorded
// metric ids verbatim, so a threshold change upstream stays visible instead of being silently re-guessed.
//
// Output is a pure function of the input bytes: files are read in sorted order, records are sorted by
// arm, task, repetition and runId, no timestamp is written, and the same input twice produces
// byte-identical `report.json` and `report.md`.
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const REPORT_SCHEMA_VERSION = '1.0';
export const REPORT_KIND = 'stage-1-pilot-descriptive-report';
export const EXIT = Object.freeze({ ok: 0, usage: 2, evidence: 3 });
export const EVALUATION_SUFFIX = '.evaluation.json';
export const TRACE_SUFFIX = '.trace.json';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const USAGE = 'usage: node benchmarks/analysis/pilot-report.mjs --evidence-dir <dir> --out <dir>';

export class PilotReportError extends Error {
  constructor(message, exitCode = EXIT.evidence) {
    super(message);
    this.name = 'PilotReportError';
    this.exitCode = exitCode;
  }
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const finite = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const text = (value) => (typeof value === 'string' && value.trim() !== '' ? value : null);
const isString = (value) => typeof value === 'string' && value.trim() !== '';
const roundInt = (value) => Math.round(value);
const roundUsd = (value) => Math.round(value * 1e6) / 1e6;
const runIdOf = (name, suffix) => name.slice(0, -suffix.length);

/** Repository-relative POSIX path when the path is inside the repository, else the given path. */
function displayPath(path) {
  const rest = relative(repo, path);
  if (rest !== '' && !rest.startsWith('..') && !isAbsolute(rest)) return rest.split(sep).join('/');
  return path.split(sep).join('/');
}

function readJSON(path, label) {
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    throw new PilotReportError(label + ' cannot be read: ' + error.message);
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new PilotReportError(label + ' is not valid JSON: ' + error.message);
  }
}

function listRecords(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    throw new PilotReportError('cannot read evidence directory ' + dir + ': ' + error.message);
  }
  const files = entries.filter((entry) => entry.isFile()).map((entry) => entry.name).sort();
  return {
    evaluation: files.filter((name) => name.endsWith(EVALUATION_SUFFIX)),
    trace: files.filter((name) => name.endsWith(TRACE_SUFFIX)),
  };
}

function buildRun({ runId, evaluation, trace }) {
  const evaluationValue = isPlainObject(evaluation?.value) ? evaluation.value : null;
  const traceValue = isPlainObject(trace?.value) ? trace.value : null;
  const run = isPlainObject(evaluationValue?.run) ? evaluationValue.run : {};

  const evaluationRunId = text(run.runId);
  const traceRunId = text(traceValue?.runId);
  if (evaluationRunId !== null && evaluationRunId !== runId) {
    throw new PilotReportError('record ' + runId + ' declares runId ' + evaluationRunId + '; the file name must match');
  }
  if (traceRunId !== null && traceRunId !== runId) {
    throw new PilotReportError('trace ' + runId + ' declares runId ' + traceRunId + '; the file name must match');
  }

  const arm = text(run.arm) ?? text(traceValue?.arm);
  const evaluationArm = text(run.arm);
  const traceArm = text(traceValue?.arm);
  if (arm === null) throw new PilotReportError('record ' + runId + ' has no arm');
  if (evaluationArm !== null && traceArm !== null && evaluationArm !== traceArm) {
    throw new PilotReportError('record ' + runId + ' disagrees on arm: evaluation ' + evaluationArm + ', trace ' + traceArm);
  }

  const taskId = text(run.taskId) ?? text(traceValue?.taskId);
  const evaluationTask = text(run.taskId);
  const traceTask = text(traceValue?.taskId);
  if (taskId === null) throw new PilotReportError('record ' + runId + ' has no taskId');
  if (evaluationTask !== null && traceTask !== null && evaluationTask !== traceTask) {
    throw new PilotReportError('record ' + runId + ' disagrees on taskId: evaluation ' + evaluationTask + ', trace ' + traceTask);
  }

  const status = text(evaluationValue?.evalStatus);
  const pass = status === 'pass' ? true : status === 'fail' ? false : null;

  const evaluationFailures = Array.isArray(evaluationValue?.failedChecks)
    ? evaluationValue.failedChecks.filter(isString)
    : null;
  const acceptanceFailures = Array.isArray(traceValue?.acceptance)
    ? traceValue.acceptance
      .filter((check) => isPlainObject(check) && check.status === 'fail' && isString(check.id))
      .map((check) => check.id)
    : null;
  const failedChecks = evaluationFailures === null && acceptanceFailures === null
    ? null
    : [...new Set([...(evaluationFailures ?? []), ...(acceptanceFailures ?? [])])].sort();

  const usage = isPlainObject(traceValue?.usage) ? traceValue.usage : null;
  const tokens = {
    input: finite(usage?.inputTokens),
    output: finite(usage?.outputTokens),
    cachedInput: finite(usage?.cachedInputTokens),
    total: finite(usage?.totalTokens),
  };
  const wallMs = finite(traceValue?.wallMs) ?? finite(evaluationValue?.limits?.elapsedMs);
  const toolCalls = finite(traceValue?.toolCalls) ?? finite(evaluationValue?.limits?.toolCalls);
  const costUsd = finite(usage?.billedCost) ?? finite(evaluationValue?.cost);
  const exceededLimits = Array.isArray(evaluationValue?.exceeds)
    ? evaluationValue.exceeds.filter(isString).sort()
    : null;

  const missing = [];
  if (evaluation === null) missing.push('evaluation');
  if (trace === null) missing.push('trace');
  else {
    if (!isPlainObject(traceValue?.usage)) missing.push('trace.usage');
    for (const key of ['input', 'output', 'cachedInput', 'total']) {
      if (tokens[key] === null) missing.push('tokens.' + key);
    }
  }
  if (costUsd === null) missing.push('costUsd');
  if (wallMs === null) missing.push('wallMs');
  if (toolCalls === null) missing.push('toolCalls');
  if (pass === null) missing.push('status');
  if (failedChecks === null) missing.push('failedChecks');
  if (exceededLimits === null) missing.push('exceededLimits');

  return {
    runId,
    arm,
    taskId,
    repetition: finite(run.repetition) ?? finite(traceValue?.repetition),
    status,
    pass,
    traceStatus: text(traceValue?.status),
    failedChecks,
    costUsd,
    tokens,
    wallMs,
    toolCalls,
    exceededLimits,
    missing,
    evidence: {
      evaluation: evaluation === null ? null : evaluation.name,
      trace: trace === null ? null : trace.name,
    },
  };
}

function compareRuns(left, right) {
  const a = [left.arm, left.taskId, left.repetition ?? -1, left.runId];
  const b = [right.arm, right.taskId, right.repetition ?? -1, right.runId];
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] < b[index]) return -1;
    if (a[index] > b[index]) return 1;
  }
  return 0;
}

/** Linear interpolation (R-7). With one value, p50 and p95 are that value. */
function percentile(values, fraction) {
  const sorted = [...values].sort((left, right) => left - right);
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0];
  const index = (sorted.length - 1) * fraction;
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  const weight = index - lower;
  return sorted[lower] + (sorted[upper] - sorted[lower]) * weight;
}

function distribution(runs, pick) {
  const values = runs.map(pick).filter((value) => value !== null);
  if (values.length === 0) return { p50: null, p95: null, knownRuns: 0 };
  return { p50: roundInt(percentile(values, 0.5)), p95: roundInt(percentile(values, 0.95)), knownRuns: values.length };
}

function costSummary(runs) {
  const values = runs.map((run) => run.costUsd).filter((value) => value !== null);
  if (values.length === 0) return { totalUsd: null, meanUsd: null, knownRuns: 0 };
  const total = values.reduce((sum, value) => sum + value, 0);
  return { totalUsd: roundUsd(total), meanUsd: roundUsd(total / values.length), knownRuns: values.length };
}

/**
 * Aggregate the recorded overflow list. Metric ids are kept verbatim because the frozen executor owns
 * their vocabulary; translating them here could hide a threshold or naming change.
 */
function excessSummary(runs) {
  const known = runs.filter((run) => run.exceededLimits !== null);
  if (known.length === 0) return { known: false, runs: null, runIds: [], metrics: null };
  const exceeded = known.filter((run) => run.exceededLimits.length > 0);
  const counts = {};
  for (const run of exceeded) {
    for (const metric of run.exceededLimits) counts[metric] = (counts[metric] ?? 0) + 1;
  }
  const metrics = {};
  for (const metric of Object.keys(counts).sort()) metrics[metric] = counts[metric];
  return { known: true, runs: exceeded.length, runIds: exceeded.map((run) => run.runId).sort(), metrics };
}

function countByStatus(runs) {
  const counts = {};
  for (const run of runs) {
    const key = run.status ?? 'missing';
    counts[key] = (counts[key] ?? 0) + 1;
  }
  const sorted = {};
  for (const key of Object.keys(counts).sort()) sorted[key] = counts[key];
  return sorted;
}

function summarize(runs) {
  const failures = runs
    .filter((run) => run.pass === false)
    .map((run) => ({ runId: run.runId, taskId: run.taskId, failedChecks: run.failedChecks }));
  return {
    runs: runs.length,
    passed: runs.filter((run) => run.pass === true).length,
    failed: failures.length,
    unknownStatus: runs.filter((run) => run.pass === null).length,
    statuses: countByStatus(runs),
    failures,
    cost: costSummary(runs),
    tokens: {
      input: distribution(runs, (run) => run.tokens.input),
      output: distribution(runs, (run) => run.tokens.output),
      cachedInput: distribution(runs, (run) => run.tokens.cachedInput),
      total: distribution(runs, (run) => run.tokens.total),
    },
    wallMs: distribution(runs, (run) => run.wallMs),
    exceedsDeclaredLimits: excessSummary(runs),
  };
}

export function buildReport({ evidenceDir } = {}) {
  if (typeof evidenceDir !== 'string' || evidenceDir.trim() === '') {
    throw new PilotReportError('--evidence-dir <dir> is required', EXIT.usage);
  }
  const dir = resolve(evidenceDir);
  let stats;
  try {
    stats = statSync(dir);
  } catch {
    throw new PilotReportError('--evidence-dir does not exist: ' + evidenceDir, EXIT.usage);
  }
  if (!stats.isDirectory()) {
    throw new PilotReportError('--evidence-dir is not a directory: ' + evidenceDir, EXIT.usage);
  }

  const listed = listRecords(dir);
  if (listed.evaluation.length === 0 && listed.trace.length === 0) {
    throw new PilotReportError('no ' + EVALUATION_SUFFIX + ' or ' + TRACE_SUFFIX + ' records in ' + evidenceDir);
  }

  const evaluations = new Map();
  for (const name of listed.evaluation) {
    evaluations.set(runIdOf(name, EVALUATION_SUFFIX), {
      name,
      value: readJSON(join(dir, name), 'evaluation record ' + name),
    });
  }
  const traces = new Map();
  for (const name of listed.trace) {
    traces.set(runIdOf(name, TRACE_SUFFIX), {
      name,
      value: readJSON(join(dir, name), 'trace record ' + name),
    });
  }

  const runIds = [...new Set([...evaluations.keys(), ...traces.keys()])].sort();
  const runs = runIds
    .map((runId) => buildRun({
      runId,
      evaluation: evaluations.get(runId) ?? null,
      trace: traces.get(runId) ?? null,
    }))
    .sort(compareRuns);

  const arms = [...new Set(runs.map((run) => run.arm))].sort().map((arm) => {
    const armRuns = runs.filter((run) => run.arm === arm);
    const tasks = [...new Set(armRuns.map((run) => run.taskId))].sort().map((taskId) => ({
      taskId,
      ...summarize(armRuns.filter((run) => run.taskId === taskId)),
    }));
    return { arm, ...summarize(armRuns), tasks };
  });

  const cells = new Map();
  for (const run of runs) {
    const key = run.arm + '\u0000' + run.taskId;
    cells.set(key, (cells.get(key) ?? 0) + 1);
  }

  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    kind: REPORT_KIND,
    note: '描述性汇总：样本很小，只做计数与分位，不计算显著性，不做跨 arm 推断。',
    inputs: {
      evidenceDir: displayPath(dir),
      evaluationFiles: listed.evaluation.length,
      traceFiles: listed.trace.length,
      records: runIds.length,
      runIds,
      maxRunsPerCell: runs.length === 0 ? 0 : Math.max(...cells.values()),
    },
    method: {
      descriptiveOnly: true,
      significanceTested: false,
      inference: 'none',
      percentile: 'linear interpolation (R-7); n=1 yields p50=p95',
      rounding: { tokens: 'integer', wallMs: 'integer', usd: 6 },
      nullPolicy: 'a missing field is null in JSON and NA in Markdown; never 0',
      limitExceededSource: 'evaluation.exceeds recorded by the frozen executor; metric ids kept verbatim',
      ordering: 'arm, taskId, repetition, runId ascending; no locale-dependent sort',
      timestamps: 'none',
    },
    totals: {
      ...summarize(runs),
      arms: arms.length,
      tasks: [...new Set(runs.map((run) => run.taskId))].sort(),
    },
    arms,
    runs,
  };
}

const na = (value, format = String) => (value === null || value === undefined ? 'NA' : format(value));
const usd = (value) => (value === null ? 'NA' : value.toFixed(6));

function table(headers, rows) {
  return [
    '| ' + headers.join(' | ') + ' |',
    '| ' + headers.map(() => '---').join(' | ') + ' |',
    ...rows.map((row) => '| ' + row.join(' | ') + ' |'),
  ];
}

const SUMMARY_HEADERS = Object.freeze([
  '范围', '运行', '通过', '失败', '状态缺失', '费用合计 USD', '费用均值 USD', '费用已知',
  'token p50', 'token p95', '墙钟 p50 ms', '墙钟 p95 ms', '超限运行',
]);

function summaryRow(label, summary) {
  return [
    label,
    String(summary.runs),
    String(summary.passed),
    String(summary.failed),
    String(summary.unknownStatus),
    usd(summary.cost.totalUsd),
    usd(summary.cost.meanUsd),
    String(summary.cost.knownRuns),
    na(summary.tokens.total.p50),
    na(summary.tokens.total.p95),
    na(summary.wallMs.p50),
    na(summary.wallMs.p95),
    na(summary.exceedsDeclaredLimits.runs),
  ];
}

function metricText(summary) {
  if (summary.exceedsDeclaredLimits.metrics === null) return 'NA';
  const entries = Object.entries(summary.exceedsDeclaredLimits.metrics);
  return entries.length === 0 ? '无' : entries.map(([metric, count]) => metric + ': ' + count).join('、');
}

export function renderMarkdown(report) {
  const lines = [];
  lines.push('# Stage-1 Pilot 逐次评测汇总（描述性）', '');
  lines.push('本次输入最多 ' + report.inputs.maxRunsPerCell + ' 次运行 / arm×task。样本很小，'
    + '本报告只做描述性统计，不计算显著性，不做推断，也不比较 arm 之间优劣。', '');

  lines.push('## 输入', '');
  lines.push(...table(['项', '值'], [
    ['证据目录', '`' + report.inputs.evidenceDir + '`'],
    ['evaluation 记录', String(report.inputs.evaluationFiles)],
    ['trace 记录', String(report.inputs.traceFiles)],
    ['可汇总运行数', String(report.inputs.records)],
    ['超限判定来源', '`evaluation.exceeds`（冻结执行器按声明上限记录）'],
  ]));
  lines.push('');

  lines.push('## 总体', '');
  lines.push(...table(SUMMARY_HEADERS, [summaryRow('全部', report.totals)]));
  lines.push('');

  lines.push('## 按 arm', '');
  lines.push(...table(SUMMARY_HEADERS, report.arms.map((arm) => summaryRow(arm.arm, arm))));
  lines.push('');
  lines.push('### 记录的超限指标（按 arm）', '');
  lines.push(...table(['arm', '超限运行', '超限指标（记录）'], report.arms.map((arm) => [
    arm.arm,
    na(arm.exceedsDeclaredLimits.runs),
    metricText(arm),
  ])));
  lines.push('');

  lines.push('### token 分项分位（按 arm）', '');
  lines.push(...table(
    ['arm', '输入 p50', '输入 p95', '输出 p50', '输出 p95', '缓存输入 p50', '缓存输入 p95', '合计 p50', '合计 p95'],
    report.arms.map((arm) => [
      arm.arm,
      na(arm.tokens.input.p50), na(arm.tokens.input.p95),
      na(arm.tokens.output.p50), na(arm.tokens.output.p95),
      na(arm.tokens.cachedInput.p50), na(arm.tokens.cachedInput.p95),
      na(arm.tokens.total.p50), na(arm.tokens.total.p95),
    ]),
  ));
  lines.push('');

  lines.push('## 按 arm × task', '');
  for (const arm of report.arms) {
    lines.push('### ' + arm.arm, '');
    lines.push(...table(
      ['task', '运行', '通过', '失败', '费用合计 USD', '费用均值 USD', 'token p50', 'token p95',
        '墙钟 p50 ms', '墙钟 p95 ms', '超限运行'],
      arm.tasks.map((task) => [
        task.taskId,
        String(task.runs),
        String(task.passed),
        String(task.failed),
        usd(task.cost.totalUsd),
        usd(task.cost.meanUsd),
        na(task.tokens.total.p50),
        na(task.tokens.total.p95),
        na(task.wallMs.p50),
        na(task.wallMs.p95),
        na(task.exceedsDeclaredLimits.runs),
      ]),
    ));
    lines.push('');
  }

  lines.push('## 失败清单', '');
  const failedRuns = report.runs.filter((run) => run.pass === false);
  if (failedRuns.length === 0) {
    lines.push('本次输入没有 `fail` 运行。');
  } else {
    lines.push(...table(['runId', 'arm', 'task', '重复', '失败检查', 'trace 状态'], failedRuns.map((run) => [
      run.runId,
      run.arm,
      run.taskId,
      na(run.repetition),
      run.failedChecks === null
        ? 'NA（未记录）'
        : (run.failedChecks.length === 0 ? 'NA（记录为空）' : run.failedChecks.join(', ')),
      na(run.traceStatus),
    ])));
  }
  lines.push('');

  lines.push('## 超声明上限明细', '');
  const overRuns = report.runs.filter((run) => (run.exceededLimits?.length ?? 0) > 0);
  if (overRuns.length === 0) {
    lines.push('本次输入没有超限运行。');
  } else {
    lines.push(...table(['runId', 'arm', 'task', '记录的超限指标', 'trace 状态'], overRuns.map((run) => [
      run.runId,
      run.arm,
      run.taskId,
      run.exceededLimits.join(', '),
      na(run.traceStatus),
    ])));
  }
  lines.push('');

  lines.push('## 缺失字段', '');
  const incomplete = report.runs.filter((run) => run.missing.length > 0);
  if (incomplete.length === 0) {
    lines.push('- 所有运行字段完整。');
  } else {
    for (const run of incomplete) {
      lines.push('- `' + run.runId + '`：' + run.missing.join('、'));
    }
  }
  lines.push('');

  lines.push('## 方法与限制', '');
  lines.push('- 只读取证据目录中的 `*' + EVALUATION_SUFFIX + '` 与 `*' + TRACE_SUFFIX
    + '`，不修改评测、阈值或任何冻结产物。');
  lines.push('- 通过/失败取 `evaluation.evalStatus`；`trace.status`（如 `budget_exhausted`）单列，不并入通过判定。');
  lines.push('- 是否超声明上限取证据中记录的 `evaluation.exceeds`；指标标识按原文保留，不在本报告中重算阈值。');
  lines.push('- 分位用线性插值（R-7），n=1 时 p50=p95=该值；token 与毫秒取整，USD 保留 6 位小数。');
  lines.push('- 均值只对已知值求平均；缺失字段在 JSON 中为 `null`，在 Markdown 中为 `NA`，不以 0 代替。');
  lines.push('- 排序固定为 arm、task、repetition、runId 升序；输出不含时间戳，同一输入两次运行字节一致。');
  lines.push('- 不计算显著性、置信区间或效应量；当前样本量不支持任何推断性结论。');
  return lines.join('\n') + '\n';
}

export function writeReport(report, outDir) {
  const dir = resolve(outDir);
  mkdirSync(dir, { recursive: true });
  const jsonPath = join(dir, 'report.json');
  const markdownPath = join(dir, 'report.md');
  writeFileSync(jsonPath, JSON.stringify(report, null, 2) + '\n');
  writeFileSync(markdownPath, renderMarkdown(report));
  return { jsonPath, markdownPath };
}

export function main(argv) {
  let values;
  try {
    values = parseArgs({
      args: argv,
      allowPositionals: false,
      strict: true,
      options: {
        'evidence-dir': { type: 'string' },
        out: { type: 'string' },
      },
    }).values;
    if (values['evidence-dir'] === undefined) throw new PilotReportError('--evidence-dir <dir> is required', EXIT.usage);
    if (values.out === undefined) throw new PilotReportError('--out <dir> is required', EXIT.usage);
  } catch (error) {
    return { exitCode: error?.exitCode ?? EXIT.usage, lines: ['usage error: ' + error.message, USAGE] };
  }

  let report;
  let written;
  try {
    report = buildReport({ evidenceDir: values['evidence-dir'] });
    written = writeReport(report, values.out);
  } catch (error) {
    const exitCode = error?.exitCode ?? EXIT.evidence;
    return {
      exitCode,
      lines: [(exitCode === EXIT.usage ? 'usage error: ' : 'refused: ') + error.message],
      report: report ?? null,
    };
  }

  const totals = report.totals;
  return {
    exitCode: EXIT.ok,
    lines: [
      'runs: ' + totals.runs + ' (pass ' + totals.passed + ', fail ' + totals.failed
        + ', status unknown ' + totals.unknownStatus + '), arms ' + report.arms.length
        + ', tasks ' + totals.tasks.length,
      'report: ' + displayPath(written.jsonPath),
      'markdown: ' + displayPath(written.markdownPath),
    ],
    report,
    files: written,
  };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const outcome = main(process.argv.slice(2));
  process.stdout.write(outcome.lines.join('\n') + '\n');
  process.exitCode = outcome.exitCode;
}
