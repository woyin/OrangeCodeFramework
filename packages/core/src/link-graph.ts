import { posix } from 'node:path';
import type { DiscoveredFeature } from './manifests.ts';
import type { Analysis, Diagnostic, EdgeKind, Graph, GraphEdge, GraphNode, Source } from './protocol.ts';

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function manifestPath(feature: DiscoveredFeature, reference: string): string {
  return posix.join(posix.dirname(feature.source.path), reference);
}

function diagnostic(code: string, message: string, source: Source): Diagnostic {
  return { schemaVersion: '1.1', code, message, location: source, severity: 'error', category: 'graph', evidence: [] };
}

/** Links validated declarations and static analysis into a reproducible workspace graph. */
export function linkGraph(
  revision: string,
  features: DiscoveredFeature[],
  analyzed: Analysis,
  contractPath: string,
  operations: readonly string[],
): Graph {
  const owners = [...features].sort((left, right) => right.source.path.length - left.source.path.length);
  const nodes = new Map<string, GraphNode>();
  const edges = new Map<string, GraphEdge>();
  const diagnostics = [...analyzed.diagnostics];
  const invalidReferences = new Set(diagnostics
    .filter(({ code }) => code === 'OCF-SCHEMA-REFERENCE')
    .flatMap(({ location, evidence }) => evidence.map((reference) => `${location?.path}#${reference}`)));
  const validReference = (feature: DiscoveredFeature, reference: string) =>
    !invalidReferences.has(`${feature.source.path}#${reference}`);

  for (const node of analyzed.nodes) {
    const path = node.source?.path;
    const owner = path && owners.find((entry) => path.startsWith(posix.dirname(entry.source.path) + '/'));
    nodes.set(node.id, owner ? { ...node, featureId: owner.id } : node);
  }
  for (const edge of analyzed.edges) edges.set(JSON.stringify(edge), edge);

  function addEdge(from: string, to: string, kind: EdgeKind, source: Source, reason: string) {
    const edge: GraphEdge = { from, to, kind, certainty: 'declared', evidence: [{ source, reason }] };
    edges.set(JSON.stringify(edge), edge);
  }

  function owned(
    feature: DiscoveredFeature, kind: GraphNode['kind'], id: string, label: string,
    source = feature.source, metadata?: GraphNode['metadata'],
  ) {
    nodes.set(id, {
      id, kind, stack: feature.stack, label, featureId: feature.id, source,
      ...(metadata && { metadata }),
    });
    return id;
  }

  function fileReference(feature: DiscoveredFeature, relative: string, kind: 'file' | 'component' | 'test') {
    const path = manifestPath(feature, relative);
    const id = `file:${path}`;
    if (!nodes.has(id)) {
      owned(feature, kind, id, posix.basename(path), { path });
    } else if (kind === 'test') {
      const node = nodes.get(id);
      if (node) nodes.set(id, { ...node, kind: 'test' });
    }
    return id;
  }

  function referencedNode(
    feature: DiscoveredFeature, reference: string, kind: 'file' | 'component' | 'test', label: string,
  ): string | undefined {
    if (!validReference(feature, reference)) return;
    const [relative = '', symbol] = reference.split('#', 2);
    if (!symbol) return fileReference(feature, relative, kind);
    const id = `symbol:${manifestPath(feature, relative)}#${symbol}`;
    if (nodes.has(id)) return kind === 'test' ? fileReference(feature, relative, 'test') : id;
    diagnostics.push(diagnostic('OCF-GRAPH-MISSING-SYMBOL', `Unresolved ${label} ${reference}`, feature.source));
  }

  const contractId = `contract:${contractPath}`;
  const contractSource = { path: contractPath };
  nodes.set(contractId, { id: contractId, kind: 'contract', stack: 'shared', label: 'OpenAPI', source: contractSource });
  for (const operation of operations) {
    const id = `api:${operation}`;
    nodes.set(id, { id, kind: 'api', stack: 'shared', label: operation, source: contractSource });
    addEdge(id, contractId, 'uses_contract', contractSource, 'Canonical OpenAPI operation');
  }

  for (const feature of features) {
    nodes.set(feature.id, {
      id: feature.id, kind: 'feature', stack: feature.stack, label: feature.manifest.name, source: feature.source,
      metadata: { description: feature.manifest.description },
    });
  }

  function dependency(feature: DiscoveredFeature, target: string) {
    if (!nodes.has(target) && /^(platform|shared):/.test(target)) {
      nodes.set(target, { id: target, kind: 'package', stack: 'shared', label: target });
    }
    if (nodes.has(target)) {
      addEdge(feature.id, target, 'depends_on', feature.source, 'Declared feature dependency');
    } else {
      diagnostics.push(diagnostic('OCF-GRAPH-MISSING-DEPENDENCY', `Unresolved feature dependency ${target}`, feature.source));
    }
  }

  function permission(feature: DiscoveredFeature, id: string, key?: string) {
    if (!key) return;
    const target = `permission:${key}`;
    if (!nodes.has(target)) nodes.set(target, { id: target, kind: 'permission', stack: 'shared', label: key });
    addEdge(id, target, 'requires_permission', feature.source, 'Declared permission');
  }

  for (const feature of features) {
    const manifest = feature.manifest;
    const entryRef = manifest.entrypoint;
    const [entryPath = '', entrySymbol] = entryRef ? entryRef.split('#', 2) : [];
    if (entryRef && validReference(feature, entryRef)) {
      const entrypoint = nodes.get(fileReference(feature, entryPath, 'file'));
      if (entrypoint) entrypoint.metadata = { ...entrypoint.metadata, entrypoint: true };
    }
    if (!entryRef || validReference(feature, entryRef)) {
      for (const symbol of new Set([...(manifest.publicSymbols ?? []), ...(entrySymbol ? [entrySymbol] : [])])) {
        const direct = entryPath ? `symbol:${manifestPath(feature, entryPath)}#${symbol}` : undefined;
        const declared = (direct ? nodes.get(direct) : undefined) ?? [...nodes.values()].find((node) =>
          feature.stack === 'serve' && node.kind === 'symbol' && node.featureId === feature.id && node.source?.symbol === symbol);
        if (declared) declared.metadata = { ...declared.metadata, public: true };
        else diagnostics.push(diagnostic('OCF-GRAPH-MISSING-SYMBOL', `Unresolved public symbol ${symbol}`, feature.source));
      }
    }
    for (const target of manifest.dependencies) dependency(feature, target);
    for (const route of manifest.routes ?? []) {
      const id = owned(feature, 'route', `route:${feature.id}#${route.id}`, route.id, feature.source, { path: route.path });
      const component = referencedNode(feature, route.component, 'component', 'route component');
      if (component) addEdge(id, component, 'renders', feature.source, 'Declared route component');
      permission(feature, id, route.permission);
    }
    for (const operation of manifest.operations ?? []) {
      const id = owned(feature, 'operation', `operation:${feature.id}#${operation.id}`, operation.id);
      const handler = referencedNode(feature, operation.handler, 'file', 'operation handler');
      if (handler) addEdge(id, handler, 'implements', feature.source, 'Declared operation handler');
      permission(feature, id, operation.permission);
      if (!operation.httpOperationId) continue;
      const target = `api:${operation.httpOperationId}`;
      if (nodes.has(target)) {
        addEdge(id, target, feature.stack === 'view' ? 'consumes_api' : 'exposes_api', feature.source, 'Declared HTTP mapping');
      } else {
        diagnostics.push(diagnostic('OCF-GRAPH-MISSING-API', `Unresolved OpenAPI operation ${operation.httpOperationId}`, feature.source));
      }
    }
    for (const rule of manifest.rules ?? []) {
      owned(feature, 'rule', `rule:${feature.id}#${rule.id}`, rule.id, feature.source, {
        description: rule.description, enforcedBy: rule.enforcedBy,
      });
    }
    for (const acceptance of manifest.acceptance ?? []) {
      const id = owned(feature, 'acceptance', `acceptance:${feature.id}#${acceptance.id}`, acceptance.id, feature.source, { description: acceptance.description });
      for (const ref of acceptance.tests) {
        const test = referencedNode(feature, ref, 'test', 'acceptance test');
        if (test) addEdge(test, id, 'verifies', feature.source, 'Declared acceptance test');
      }
    }
  }

  const invalidationTargets = new Map<string, string[]>();
  for (const node of nodes.values()) {
    if (node.featureId) addEdge(node.featureId, node.id, 'owns', node.source ?? { path: contractPath }, 'Feature source ownership');
    if (node.kind === 'operation') {
      const key = `${node.stack}:${node.label}`;
      const targets = invalidationTargets.get(key) ?? [];
      targets.push(node.id);
      invalidationTargets.set(key, targets);
    }
  }

  for (const feature of features) {
    for (const operation of feature.manifest.operations ?? []) {
      const id = `operation:${feature.id}#${operation.id}`;
      for (const target of operation.invalidates ?? []) {
        const qualified = /^(?:view|serve):/.test(target) ? target : `${feature.stack}:${target}`;
        const matches = invalidationTargets.get(qualified) ?? [];
        const [resolved] = matches;
        if (matches.length === 1 && resolved) {
          addEdge(id, resolved, 'invalidates', feature.source, 'Declared operation invalidation');
        } else {
          const reason = matches.length > 1 ? 'Ambiguous' : 'Unresolved';
          diagnostics.push(diagnostic('OCF-GRAPH-INVALIDATES', `${reason} invalidation target ${target}`, feature.source));
        }
      }
    }
  }

  return {
    schemaVersion: '1.0',
    revision,
    features: features.map(({ id, stack, source }) => ({ id, stack, source }))
      .sort((left, right) => compare(left.id, right.id)),
    nodes: [...nodes.values()].sort((left, right) => compare(left.id, right.id)),
    edges: [...edges.values()].sort((left, right) => compare(JSON.stringify(left), JSON.stringify(right))),
    diagnostics: diagnostics.sort((left, right) => compare(JSON.stringify(left), JSON.stringify(right))),
  };
}
