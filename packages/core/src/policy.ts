import { posix } from 'node:path';
import type { DiscoveredFeature } from './manifests.ts';
import type { Diagnostic, Graph, GraphEdge, GraphNode, Source } from './protocol.ts';

type Dependency = { from: string; to: string; source?: Source };
type Layer = 'feature' | 'platform' | 'shared';

function issue(code: string, message: string, evidence: string[], location?: Source): Diagnostic {
  return {
    schemaVersion: '1.1', code: `OCF-ARCH-${code}`, severity: 'error', message, category: 'architecture', evidence,
    location: location ?? { path: 'ocf.config.json' },
  };
}

function resolved(edge: GraphEdge): boolean {
  return edge.certainty === 'declared' || edge.certainty === 'resolved';
}

function layer(node: GraphNode, owner?: string): Layer | undefined {
  if (owner) return 'feature';
  const scopedPath = node.source?.path.match(/(?:^|\/)(?:src|internal)\/(platform|shared)(?:\/|$)/);
  return scopedPath?.[1] as 'platform' | 'shared' | undefined;
}

function forbidden(from: Layer | undefined, to: Layer | undefined): boolean {
  return (from === 'platform' && to === 'feature')
    || (from === 'shared' && (to === 'platform' || to === 'feature'));
}

function packageOwners(edges: GraphEdge[], nodes: Map<string, GraphNode>): Map<string, string> {
  const owners = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const edge of edges) {
    if (edge.kind !== 'owns' || nodes.get(edge.from)?.kind !== 'package' || !resolved(edge)) continue;
    const owner = nodes.get(edge.to)?.featureId;
    if (!owner) continue;
    const old = owners.get(edge.from);
    if (old && old !== owner) ambiguous.add(edge.from);
    owners.set(edge.from, owner);
  }
  for (const id of ambiguous) owners.delete(id);
  return owners;
}

function isPublic(target: GraphNode, feature: DiscoveredFeature): boolean {
  // The Go package is the import boundary. Its individual references are checked on symbol edges.
  if (target.kind === 'package' && target.stack === 'serve') return true;
  const location = target.source;
  if (!location) return false;
  const entry = feature.manifest.entrypoint;
  if (entry) {
    const [entrypoint = '', entrySymbol] = entry.split('#', 2);
    if (location.path !== posix.join(posix.dirname(feature.source.path), entrypoint)) {
      return false;
    }
    if (target.kind !== 'symbol') return true;
    const symbol = location.symbol;
    return symbol !== undefined && (symbol === entrySymbol || (feature.manifest.publicSymbols ?? []).includes(symbol));
  }
  // Go serve features without an explicit entrypoint expose symbols listed in publicSymbols across their package.
  if (feature.stack === 'serve' && target.kind === 'symbol') {
    const symbol = location.symbol;
    return symbol !== undefined && (feature.manifest.publicSymbols ?? []).includes(symbol);
  }
  return false;
}

function cycleDiagnostics(dependencies: Dependency[], code: string): Diagnostic[] {
  const outgoing = new Map<string, Dependency[]>();
  for (const dependency of dependencies) {
    const edges = outgoing.get(dependency.from) ?? [];
    if (edges.length === 0) outgoing.set(dependency.from, edges);
    edges.push(dependency);
  }
  for (const edges of outgoing.values()) edges.sort((a, b) => compare(a.to, b.to));

  const visited = new Set<string>();
  const active = new Map<string, number>();
  const stack: Array<{ id: string; edges: Iterator<Dependency> }> = [];
  const result: Diagnostic[] = [];
  for (const start of [...outgoing.keys()].sort()) {
    if (visited.has(start)) continue;
    enter(start);
    while (stack.length > 0) {
      const frame = stack.at(-1)!;
      const next = frame.edges.next();
      if (next.done) {
        active.delete(frame.id);
        stack.pop();
        continue;
      }
      const edge = next.value;
      const at = active.get(edge.to);
      if (at !== undefined) {
        const cycle = [...stack.slice(at).map(({ id }) => id), edge.to];
        result.push(issue(code, `Cycle: ${cycle.join(' -> ')}`, cycle, edge.source));
      } else if (!visited.has(edge.to)) {
        enter(edge.to);
      }
    }
  }
  return result;

  function enter(id: string): void {
    visited.add(id);
    active.set(id, stack.length);
    stack.push({ id, edges: (outgoing.get(id) ?? []).values() });
  }
}

function compare(a: string, b: string): number {
  return a < b ? -1 : Number(a > b);
}

function isReference(edge: GraphEdge, from: GraphNode): boolean {
  // View import edges carry entrypoint and export evidence. View call edges point
  // to implementations, including implementations behind allowed re-exports.
  return edge.kind === 'imports' || edge.kind === 'renders'
    || (edge.kind === 'calls' && from.stack === 'serve');
}

type PolicyReference = {
  from: GraphNode;
  to: GraphNode;
  fromFeature?: string;
  toFeature?: string;
  location?: Source;
};

function endpoints(
  edge: GraphEdge, nodes: Map<string, GraphNode>, owners: Map<string, string>,
): PolicyReference | undefined {
  if (!resolved(edge)) return undefined;
  const from = nodes.get(edge.from);
  const to = nodes.get(edge.to);
  if (!from || !to) return undefined;
  return {
    from,
    to,
    fromFeature: from.featureId ?? owners.get(from.id),
    toFeature: to.featureId ?? owners.get(to.id),
    location: edge.evidence.find(({ source }) => source)?.source ?? from.source,
  };
}

function checkReference(
  reference: PolicyReference,
  features: Map<string, DiscoveredFeature>,
  dependencies: Map<string, Dependency>,
): Diagnostic[] {
  const { from, to, fromFeature, toFeature, location } = reference;
  const evidence = [from.id, to.id];
  const origin = layer(from, fromFeature);
  const destination = layer(to, toFeature);
  if (forbidden(origin, destination)) {
    return [issue('LAYER-DIRECTION', `${origin} cannot depend on ${destination}`, evidence, location)];
  }
  if (!fromFeature || !toFeature || fromFeature === toFeature) return [];
  const consumer = features.get(fromFeature);
  const provider = features.get(toFeature);
  if (!consumer || !provider) return [];
  if (consumer.stack !== provider.stack) {
    return [issue('CROSS-STACK-REFERENCE', 'Cross-stack dependencies must use the API contract', evidence, location)];
  }

  const diagnostics: Diagnostic[] = [];
  const key = `${fromFeature}:${toFeature}`;
  if (!dependencies.has(key)) {
    diagnostics.push(issue('UNDECLARED-DEPENDENCY', `${fromFeature} does not declare ${toFeature}`, evidence, location));
    dependencies.set(key, { from: fromFeature, to: toFeature, source: location });
  }
  if (!isPublic(to, provider)) {
    diagnostics.push(issue('PRIVATE-REFERENCE', `${fromFeature} references a private part of ${toFeature}`, evidence, location));
  }
  return diagnostics;
}

function declaredDependencies(features: Map<string, DiscoveredFeature>): Map<string, Dependency> {
  const dependencies = new Map<string, Dependency>();
  for (const feature of features.values()) {
    for (const id of feature.manifest.dependencies) {
      if (features.has(id)) {
        dependencies.set(`${feature.id}:${id}`, { from: feature.id, to: id, source: feature.source });
      }
    }
  }
  return dependencies;
}

/**
 * Checks proved dependencies against the workspace architecture and reports source evidence.
 * Dynamic and inferred edges keep their uncertainty in the graph.
 */
export function checkArchitecture(graph: Graph, features: DiscoveredFeature[]): Diagnostic[] {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const declared = new Map(features.map((feature) => [feature.id, feature]));
  const owners = packageOwners(graph.edges, nodes);
  const dependencies = declaredDependencies(declared);
  const ownership: Dependency[] = [];
  const diagnostics: Diagnostic[] = [];

  const edges = [...graph.edges].sort((a, b) => compare(JSON.stringify(a), JSON.stringify(b)));
  for (const edge of edges) {
    const reference = endpoints(edge, nodes, owners);
    if (!reference) continue;
    if (edge.kind === 'owns') {
      ownership.push({ from: edge.from, to: edge.to, source: reference.location });
    } else if (isReference(edge, reference.from)) {
      diagnostics.push(...checkReference(reference, declared, dependencies));
    }
  }

  return [
    ...diagnostics,
    ...cycleDiagnostics([...dependencies.values()], 'FEATURE-CYCLE'),
    ...cycleDiagnostics(ownership, 'OWNERSHIP-CYCLE'),
  ].sort((a, b) => compare(a.code, b.code) || compare(JSON.stringify(a), JSON.stringify(b)));
}
