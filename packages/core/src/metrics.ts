import { readFileSync } from 'node:fs';
import type { DiscoveredFeature } from './manifests.ts';
import { safeWorkspacePath } from './paths.ts';
import { checkArchitecture } from './policy.ts';
import type { Diagnostic, Graph, NodeKind, ProjectConfig } from './protocol.ts';
import { scanProject } from './scan.ts';

/** Canonical node kinds in stable output order. Absent kinds report zero. */
const nodeKinds = [
  'acceptance', 'api', 'component', 'composable', 'contract', 'external', 'feature', 'file',
  'operation', 'package', 'permission', 'route', 'rule', 'store', 'symbol', 'test',
] as const satisfies readonly NodeKind[];

/** Certainty values from contracts/ir.schema.json in stable output order. */
const certainties = ['declared', 'inferred', 'resolved', 'unknown'] as const;

/** Diagnostic severities from contracts/diagnostic.schema.json in stable output order. */
const severities = ['error', 'info', 'warning'] as const;

export interface MetricsReport {
  schemaVersion: '1.0';
  revision: string;
  featureCount: { total: number; serve: number; view: number };
  manifestBytesTotal: number;
  nodeCountsByKind: Record<string, number>;
  edgeCountsByCertainty: Record<string, number>;
  diagnosticCountsBySeverity: Record<string, number>;
  /** No provider or model ran, so token data is unavailable rather than estimated. */
  providerTokenUsage: null;
}

function tally(keys: readonly string[], values: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const key of keys) counts[key] = 0;
  for (const value of values) {
    if (value in counts) counts[value] = (counts[value] ?? 0) + 1;
  }
  return counts;
}

function manifestBytes(root: string, features: readonly DiscoveredFeature[]): number {
  const paths = [...new Set(features.map(({ source }) => source.path))].sort();
  let total = 0;
  for (const path of paths) total += readFileSync(safeWorkspacePath(root, path)).byteLength;
  return total;
}

/** Counts engineering evidence from an existing graph without executing project code. */
export function metricsFromGraph(
  root: string,
  graph: Graph,
  features: readonly DiscoveredFeature[],
  diagnostics: readonly Diagnostic[],
): MetricsReport {
  return {
    schemaVersion: '1.0',
    revision: graph.revision,
    featureCount: {
      total: graph.features.length,
      serve: graph.features.filter(({ stack }) => stack === 'serve').length,
      view: graph.features.filter(({ stack }) => stack === 'view').length,
    },
    manifestBytesTotal: manifestBytes(root, features),
    nodeCountsByKind: tally(nodeKinds, graph.nodes.map(({ kind }) => kind)),
    edgeCountsByCertainty: tally(certainties, graph.edges.map(({ certainty }) => certainty)),
    diagnosticCountsBySeverity: tally(severities, diagnostics.map(({ severity }) => severity)),
    providerTokenUsage: null,
  };
}

/** Scans the project once and reports the same diagnostics that the check command uses. */
export function computeMetrics(root: string, config: ProjectConfig): MetricsReport {
  const { graph, features } = scanProject(root, config);
  const diagnostics = [...graph.diagnostics, ...checkArchitecture(graph, features)];
  return metricsFromGraph(root, graph, features, diagnostics);
}
