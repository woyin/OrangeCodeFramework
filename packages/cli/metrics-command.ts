import { parseArgs } from 'node:util';
import { computeMetrics } from '../core/src/metrics.ts';
import { readProjectConfig } from './config.ts';

function fail(message: string, status: 1 | 2 | 3, json: boolean): number {
  if (json) console.log(JSON.stringify({ schemaVersion: '1.0', status: 'error', error: { message } }));
  else console.error(message);
  return status;
}

function summary(metrics: ReturnType<typeof computeMetrics>): string {
  const nodes = Object.values(metrics.nodeCountsByKind).reduce((total, count) => total + count, 0);
  const edges = Object.values(metrics.edgeCountsByCertainty).reduce((total, count) => total + count, 0);
  const { error, warning, info } = metrics.diagnosticCountsBySeverity as Record<'error' | 'warning' | 'info', number>;
  return [
    'ocf metrics: ' + metrics.revision,
    '  features: ' + metrics.featureCount.total + ' (view ' + metrics.featureCount.view + ', serve ' + metrics.featureCount.serve + ')',
    '  manifests: ' + metrics.manifestBytesTotal + ' bytes',
    '  nodes: ' + nodes + ', edges: ' + edges,
    '  diagnostics: ' + error + ' error, ' + warning + ' warning, ' + info + ' info',
    '  provider token usage: unavailable',
  ].join('\n');
}

/** Reports deterministic engineering evidence; no provider or model data is fabricated. */
export function metricsCommand(root: string, args: string[]): number {
  const json = args.includes('--json');
  try {
    parseArgs({ args, options: { json: { type: 'boolean' } }, allowPositionals: false, strict: true });
  } catch (error) {
    return fail((error as Error).message, 2, json);
  }

  let config;
  try {
    config = readProjectConfig(root);
  } catch (error) {
    return fail((error as Error).message, 2, json);
  }

  try {
    const metrics = computeMetrics(root, config);
    if (json) console.log(JSON.stringify(metrics));
    else console.log(summary(metrics));
    return 0;
  } catch (error) {
    return fail((error as Error).message, 3, json);
  }
}
