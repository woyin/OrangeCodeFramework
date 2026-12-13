import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { executePilot, matrix, planPath, prepare, recordRun } from './pilot-runner.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
// Offline output must never share a directory with frozen or scored evidence.
const evidenceRoots = ['.ocf/bench', 'benchmarks'].map((root) => resolve(repo, root));
const markerFile = 'offline-pilot-driver.md';
const model = 'offline-synthetic';
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const hash = (content) => createHash('sha256').update(content).digest('hex');

// Each scenario exercises one gate branch without contacting a provider.
const scenarios = new Set(['pass', 'token-ceiling', 'tool-ceiling']);

function marker(run) {
  return [
    '# Offline pilot driver',
    '',
    `- runId: ${run.runId}`,
    `- arm: ${run.arm}`,
    `- taskId: ${run.taskId}`,
    `- repetition: ${run.repetition}`,
    '- provider: none (synthetic local receipts)',
    '',
  ].join('\n');
}

/**
 * Drive one frozen run with synthetic receipts.
 *
 * Every model turn and tool call passes through the same budget gate an approved
 * external driver would receive, so a local run proves the wiring end to end
 * without spending money or sending prompts to a provider.
 */
function offlineDriver(run, { workDir, scenario, toolCallCeiling }) {
  return executePilot(run.runId, async (_frozenRun, budget) => {
    if (scenario === 'token-ceiling') {
      return budget.request({ maxInputTokens: 1_000_000, maxOutputTokens: 1 }, async () => {
        throw new Error('Offline driver sent a request the budget could not reserve');
      });
    }
    if (scenario === 'tool-ceiling') {
      for (let call = 0; call <= toolCallCeiling; call += 1) {
        await budget.tool(async () => {
          if (call === toolCallCeiling) throw new Error('Offline driver exceeded the frozen tool ceiling');
          return call;
        });
      }
      return { turns: 0 };
    }
    const turn = (inputTokens, outputTokens) => budget.request(
      { maxInputTokens: 6000, maxOutputTokens: 2000 },
      async ({ maxOutputTokens, signal }) => {
        signal.throwIfAborted();
        return { inputTokens, outputTokens, value: maxOutputTokens };
      },
    );
    const outputCeilings = [await turn(4200, 900)];
    await budget.tool(async (signal) => {
      signal.throwIfAborted();
      writeFileSync(join(workDir, markerFile), marker(run));
    });
    outputCeilings.push(await turn(4500, 800));
    await budget.tool(async (signal) => {
      signal.throwIfAborted();
      const written = readFileSync(join(workDir, markerFile), 'utf8');
      if (!written.startsWith(`# Offline pilot driver\n\n- runId: ${run.runId}`)) {
        throw new Error('Offline driver marker does not belong to this run');
      }
      appendFileSync(join(workDir, markerFile), '- verified: yes\n');
    });
    return { turns: outputCeilings.length };
  });
}

function evaluationReport(run) {
  return {
    // The experiment ID keeps synthetic traces distinguishable from scored evidence.
    experimentId: 'stage-1-pilot-offline',
    harness: 'pilot-runner/offline-driver',
    provider: model,
    status: 'not_run',
    checks: [{ id: `${run.taskId}.offline-driver`, status: 'not_run' }],
    notes: 'Synthetic offline integration run: receipts are local constants, no provider was contacted, and the result is not scored evidence.',
  };
}

function workspaceRootFor(root) {
  const target = resolve(root);
  let ancestor = target;
  while (!existsSync(ancestor)) ancestor = dirname(ancestor);
  const requested = resolve(realpathSync(ancestor), relative(ancestor, target));
  for (const forbidden of evidenceRoots) {
    if (requested === forbidden || requested.startsWith(forbidden + sep)) {
      throw new Error(`Refusing to write offline output inside frozen evidence: ${requested}`);
    }
  }
  mkdirSync(requested, { recursive: true });
  return mkdtempSync(join(requested, 'ocf-pilot-offline-'));
}

/** Exercise prepare-run, the budgeted driver, and record-run for one frozen pilot run. */
export async function runOfflinePilot(runId, { scenario = 'pass', root } = {}) {
  if (!scenarios.has(scenario)) throw new Error(`Unknown offline scenario: ${scenario}`);
  const planSource = readFileSync(planPath, 'utf8');
  const plan = JSON.parse(planSource);
  const run = matrix(plan).find((candidate) => candidate.runId === runId);
  if (!run) throw new Error(`Unknown run ID: ${runId}`);
  const workspaceRoot = root === undefined
    ? mkdtempSync(join(tmpdir(), 'ocf-pilot-offline-'))
    : workspaceRootFor(root);
  const prepared = prepare(run, plan, hash(planSource), join(workspaceRoot, 'workspace'));
  const outcome = await offlineDriver(run, {
    workDir: prepared.workDir, scenario, toolCallCeiling: plan.pilot.toolCallCeiling,
  });
  const reportPath = join(workspaceRoot, 'evaluation.json');
  writeFileSync(reportPath, json(evaluationReport(run)));
  const out = join(workspaceRoot, 'record.json');
  const { record } = recordRun(run, plan.pilot, {
    'run-id': run.runId, arm: run.arm, task: run.taskId, rep: String(run.repetition),
    'work-dir': prepared.workDir, model,
    'eval-json': reportPath, out,
  });
  return {
    runId: run.runId, scenario, experimentId: record.experimentId, model: record.model,
    status: outcome.status, workspaceRoot, workDir: prepared.workDir, promptPath: prepared.promptPath,
    reportPath, recordPath: out,
    driver: {
      status: outcome.status, inputTokens: outcome.inputTokens, outputTokens: outcome.outputTokens,
      toolCalls: outcome.toolCalls, wallMs: outcome.wallMs,
    },
    changes: {
      authoredFilesChanged: record.authoredFilesChanged,
      generatedFilesChanged: record.generatedFilesChanged,
      manifestFilesChanged: record.manifestFilesChanged,
    },
  };
}

async function main(args) {
  const { values } = parseArgs({
    args,
    options: {
      'run-id': { type: 'string' },
      scenario: { type: 'string', default: 'pass' },
      'out-dir': { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });
  if (!values['run-id']?.trim()) throw new Error('Missing --run-id');
  const summary = await runOfflinePilot(values['run-id'], { scenario: values.scenario, root: values['out-dir'] });
  return { asJson: values.json, summary };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { asJson, summary } = await main(process.argv.slice(2));
    console.log(asJson ? json(summary).trimEnd() : [
      `run:      ${summary.runId} (${summary.scenario})`,
      `driver:   ${summary.driver.status}`,
      `usage:    ${summary.driver.inputTokens + summary.driver.outputTokens} synthetic tokens, ${summary.driver.toolCalls} tool calls`,
      `changes:  ${summary.changes.authoredFilesChanged} authored files`,
      `record:   ${summary.recordPath}`,
      'synthetic: no provider was contacted; not scored evidence',
    ].join('\n'));
  } catch (error) {
    console.error(`pilot-offline: ${error.message}`);
    process.exitCode = 1;
  }
}
