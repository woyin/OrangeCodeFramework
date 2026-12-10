import { parseArgs, type ParseArgsConfig } from 'node:util';
import { buildContext } from '../core/src/context.ts';
import { generateProject } from '../core/src/generate.ts';
import { inspectGraph, queryGraph } from '../core/src/graph-query.ts';
import { analyzeImpact } from '../core/src/impact.ts';
import { discoverManifests } from '../core/src/manifests.ts';
import { checkArchitecture } from '../core/src/policy.ts';
import type { Diagnostic, Graph } from '../core/src/protocol.ts';
import { scanProject } from '../core/src/scan.ts';
import { buildBaseGraph } from './base-graph.ts';
import { readProjectConfig } from './config.ts';

const jsonOption = { json: { type: 'boolean' } } as const;

function readArgs<T extends NonNullable<ParseArgsConfig['options']>>(args: string[], options: T, count?: number) {
  const parsed = parseArgs({ args, options: { ...jsonOption, ...options }, tokens: true, allowPositionals: true });
  if (count !== undefined && parsed.positionals.length !== count) throw new RangeError(`Expected ${count} positional arguments`);
  const seen = new Set<string>();
  for (const token of parsed.tokens) {
    if (token.kind !== 'option') continue;
    if (seen.has(token.name)) throw new RangeError(`Duplicate option: --${token.name}`);
    seen.add(token.name);
  }
  return { values: parsed.values, positionals: parsed.positionals };
}

function required(text: string | boolean | undefined, label: string): string {
  if (typeof text !== 'string' || !text.trim()) throw new RangeError(`Missing ${label}`);
  return text;
}

function integer(text: unknown, label: string): number | undefined {
  if (text === undefined) return;
  if (typeof text !== 'string' || !/^\d+$/u.test(text)) throw new RangeError(`Invalid ${label}`);
  return Number(text);
}

function hasErrors(diagnostics: Diagnostic[]): boolean {
  return diagnostics.some(({ severity }) => severity === 'error');
}

function inspect(graph: Graph, args: string[]) {
  const { positionals } = readArgs(args, {});
  const [kind, target] = positionals;
  if (kind === 'app' && positionals.length === 1) return inspectGraph(graph, 'app');
  if (positionals.length !== 2 || (kind !== 'feature' && kind !== 'symbol')) {
    throw new RangeError('Expected inspect app, feature ID or symbol ID');
  }
  const requested = required(target, 'target');
  if (kind === 'feature' && !requested.includes(':')) {
    return graph.nodes.filter((node) => node.kind === kind && node.id.endsWith(`:${requested}`));
  }
  return inspectGraph(graph, requested).filter((node) => node.kind === kind);
}

function run(root: string, command: string, args: string[]): [unknown, number] {
  let config;
  try {
    config = readProjectConfig(root);
  } catch (error) {
    throw new RangeError((error as Error).message, { cause: error });
  }

  if (command === 'generate') {
    const { values } = readArgs(args, { check: { type: 'boolean' }, 'dry-run': { type: 'boolean' } }, 0);
    if (values.check && values['dry-run']) throw new RangeError('Choose --check or --dry-run');
    const { diagnostics, features } = discoverManifests(root, config);
    if (hasErrors(diagnostics)) return [{ artifacts: [], diagnostics }, 1];
    const mode = values.check ? 'check' : values['dry-run'] ? 'dry-run' : 'write';
    const generated = generateProject(root, config, features, mode);
    const drift = mode === 'check' && generated.artifacts.some(({ status }) => status === 'missing' || status === 'stale');
    return [generated, hasErrors(generated.diagnostics) || drift ? 1 : 0];
  }

  const { graph, features, stale } = scanProject(root, config);
  const info = { schemaVersion: graph.schemaVersion, revision: graph.revision };
  switch (command) {
    case 'scan':
      readArgs(args, {}, 0);
      return [graph, hasErrors(graph.diagnostics) ? 1 : 0];
    case 'check': {
      readArgs(args, {}, 0);
      const diagnostics = [...graph.diagnostics, ...checkArchitecture(graph, features)];
      const failed = stale || hasErrors(diagnostics);
      return [{ ...info, status: failed ? 'fail' : 'pass', diagnostics }, failed ? 1 : 0];
    }
    case 'inspect':
      return [{ ...info, nodes: inspect(graph, args) }, 0];
    case 'context': {
      const { values, positionals } = readArgs(args, {
        level: { type: 'string' }, 'budget-bytes': { type: 'string' }, revision: { type: 'string' },
      }, 1);
      return [buildContext(root, graph, {
        target: required(positionals[0], 'target'),
        level: integer(values.level, 'level'),
        budgetBytes: integer(values['budget-bytes'], 'byte budget'),
        revision: stale ? '' : typeof values.revision === 'string' ? values.revision : undefined,
      }), 0];
    }
    case 'graph': {
      const { values, positionals } = readArgs(args, { direction: { type: 'string' } }, 1);
      const direction = values.direction ?? 'dependencies';
      if (direction !== 'dependencies' && direction !== 'dependents') throw new RangeError('Invalid graph direction');
      return [{ ...info, ...queryGraph(graph, required(positionals[0], 'target'), { direction }) }, 0];
    }
    case 'impact': {
      const { values } = readArgs(args, { base: { type: 'string' }, head: { type: 'string' } }, 0);
      const base = required(values.base, '--base');
      const head = required(values.head, '--head');
      return [analyzeImpact(root, graph, { base, head, baseGraph: buildBaseGraph(root, base), stale }), 0];
    }
    default:
      throw new RangeError('Invalid project command');
  }
}

/** Runs project commands with a single machine-readable result on stdout. */
export function projectCommand(root: string, command: string, args: string[]): number {
  try {
    const [result, status] = run(root, command, args);
    process.stdout.write(JSON.stringify(result));
    return status;
  } catch (error) {
    const failure = error as NodeJS.ErrnoException;
    const code = error instanceof RangeError || failure.code?.startsWith('ERR_PARSE_ARGS') ? 2 : 3;
    if (args.includes('--json')) {
      process.stdout.write(JSON.stringify({ schemaVersion: '1.0', status: 'error', error: { message: failure.message } }));
    } else {
      console.error(failure.message);
    }
    return code;
  }
}
