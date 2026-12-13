import { parseArgs } from 'node:util';
import { analyzeImpact, type ImpactResult } from '../core/src/impact.ts';
import { discoverManifests } from '../core/src/manifests.ts';
import type { ProjectConfig } from '../core/src/protocol.ts';
import { scanProject } from '../core/src/scan.ts';
import { verifyProject, type VerificationRequest } from '../core/src/verify.ts';
import { buildBaseGraph } from './base-graph.ts';
import { readProjectConfig } from './config.ts';

function requestFor(args: string[]): { request: VerificationRequest; base: string; head: string } {
  const { values, tokens } = parseArgs({
    args, tokens: true, options: {
      full: { type: 'boolean' }, changed: { type: 'boolean' }, feature: { type: 'string' },
      base: { type: 'string' }, head: { type: 'string' }, json: { type: 'boolean' },
    },
  });
  const options = tokens.flatMap((token) => token.kind === 'option' ? [token.name] : []);
  if (new Set(options).size !== options.length) throw new RangeError('Duplicate verify option');
  const scopes = [values.full, values.changed, values.feature !== undefined].filter(Boolean);
  if (scopes.length !== 1 || values.feature === '') throw new RangeError('Select one of --full, --changed or --feature ID');
  if (!values.changed && (values.base !== undefined || values.head !== undefined)) {
    throw new RangeError('--base and --head require --changed');
  }
  const mode = values.full ? 'full' : values.changed ? 'changed' : 'feature';
  return { request: { mode, feature: values.feature }, base: values.base ?? 'HEAD~1', head: values.head ?? 'HEAD' };
}

function resolveConfig(root: string): ProjectConfig {
  try {
    return readProjectConfig(root);
  } catch (error) {
    throw new RangeError((error as Error).message, { cause: error });
  }
}

function changeEvidence(root: string, config: ProjectConfig, base: string, head: string): ImpactResult {
  const { graph, stale } = scanProject(root, config);
  try {
    return analyzeImpact(root, graph, { base, head, stale, baseGraph: buildBaseGraph(root, base) });
  } catch (error) {
    if (error instanceof RangeError) throw error;
    return {
      schemaVersion: '1.0', revision: graph.revision, base, head, changes: [],
      affected: [], tests: [], fallbackReason: 'Git impact evidence is unavailable',
    };
  }
}

export function verifyCommand(root: string, args: string[]): number {
  try {
    const { request, base, head } = requestFor(args);
    const config = resolveConfig(root);
    if (request.mode === 'changed') request.impact = changeEvidence(root, config, base, head);
    if (request.feature !== undefined) {
      const { features } = discoverManifests(root, config);
      if (!features.some(({ id }) => id === request.feature)) throw new RangeError('Unknown qualified feature ID');
    }
    const report = verifyProject(root, config, request);
    console.log(JSON.stringify(report));
    if (report.status === 'pass') return 0;
    return report.status === 'fail' ? 1 : 3;
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: '1.0', status: 'error', error: { message } }));
    else console.error(message);
    return error instanceof RangeError || code?.startsWith('ERR_PARSE_ARGS') ? 2 : 3;
  }
}
