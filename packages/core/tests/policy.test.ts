import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DiscoveredFeature } from '../src/manifests.ts';
import { checkArchitecture } from '../src/policy.ts';
import type { Graph, GraphEdge, GraphNode } from '../src/protocol.ts';

function feature(name: string, dependencies: string[] = [], stack: 'view' | 'serve' = 'view'): DiscoveredFeature {
  const directory = stack === 'view' ? 'client/src/features' : 'service/internal/features';
  return {
    id: `${stack}:${name}`, stack, source: { path: `${directory}/${name}/feature.json` },
    manifest: {
      schemaVersion: '1.1', id: name, stack, name, description: name,
      entrypoint: stack === 'view' ? 'index.ts' : 'public.go',
      publicSymbols: ['Public'], dependencies, routes: [], operations: [], rules: [], acceptance: [],
    },
  };
}

function graph(nodes: GraphNode[], edges: GraphEdge[]): Graph {
  return { schemaVersion: '1.0', revision: `sha256:${'a'.repeat(64)}`, features: [], diagnostics: [], nodes, edges };
}

function node(id: string, path: string, extra: Partial<GraphNode> = {}): GraphNode {
  return { id, kind: 'file', stack: 'view', label: id, source: { path }, ...extra };
}

function edge(from: string, to: string, kind: GraphEdge['kind'] = 'imports', certainty: GraphEdge['certainty'] = 'resolved'): GraphEdge {
  return { from, to, kind, certainty, evidence: [{ reason: 'Reference', source: { path: 'client/src/features/a/index.ts', line: 4, column: 7 } }] };
}

test('permits the public entrypoint and declared, allowlisted exports', () => {
  const author = feature('a', ['view:b']);
  const published = feature('b');
  const source = node('a', 'client/src/features/a/index.ts', { featureId: author.id });
  const file = node('b', 'client/src/features/b/index.ts', { featureId: published.id });
  const symbol = node('b#Public', file.source!.path, {
    kind: 'symbol', featureId: published.id, source: { path: file.source!.path, symbol: 'Public' },
  });
  const reference = graph([source, file, symbol], [edge('a', 'b'), edge('a', 'b#Public')]);
  assert.deepEqual(checkArchitecture(reference, [author, published]), []);
  assert.deepEqual(checkArchitecture(reference, [feature('a'), published]).map((issue) => issue.code), [
    'OCF-ARCH-UNDECLARED-DEPENDENCY',
  ]);
});

test('rejects private files and non-allowlisted symbols with the source location of the use', () => {
  const author = feature('a', ['view:b']);
  const published = feature('b');
  const source = node('a', 'client/src/features/a/index.ts', { featureId: author.id });
  const implementation = node('private', 'client/src/features/b/impl.ts', { featureId: published.id });
  const secret = node('secret', 'client/src/features/b/index.ts', {
    kind: 'symbol', featureId: published.id, source: { path: 'client/src/features/b/index.ts', symbol: 'secret' },
  });
  const references = [edge('a', 'private'), edge('a', 'secret'), edge('a', 'secret', 'imports', 'inferred')];
  const issues = checkArchitecture(graph([source, implementation, secret], references), [author, published]);
  assert.deepEqual(issues.map((issue) => issue.code), ['OCF-ARCH-PRIVATE-REFERENCE', 'OCF-ARCH-PRIVATE-REFERENCE']);
  assert.deepEqual(issues[1]?.location, references[0]?.evidence[0]?.source);
  assert.deepEqual(issues, checkArchitecture(graph([secret, implementation, source], [...references].reverse()), [published, author]));
});

test('rejects layer violations and ignores unresolved references and same-feature calls', () => {
  const published = feature('b');
  const shared = node('shared', 'client/src/shared/helpers.ts');
  const platform = node('platform', 'client/src/platform/http.ts');
  const featureNode = node('b', 'client/src/features/b/index.ts', { featureId: published.id });
  const references = [
    edge('shared', 'platform'), edge('platform', 'b'), edge('shared', 'b'),
    edge('b', 'platform'), edge('b', 'b', 'calls'), edge('platform', 'b', 'calls', 'unknown'),
  ];
  const issues = checkArchitecture(graph([shared, platform, featureNode], references), [published]);
  assert.equal(issues.length, 3);
  assert.ok(issues.every(({ code }) => code === 'OCF-ARCH-LAYER-DIRECTION'));
});

test('permits public Go calls and rejects private Go calls through the imported package', () => {
  const author = feature('a', ['serve:b'], 'serve');
  const published = feature('b', [], 'serve');
  const source = node('a', 'service/internal/features/a/public.go', { stack: 'serve', featureId: author.id });
  const path = 'service/internal/features/b/public.go';
  const pkg = node('b', 'service/internal/features/b', { stack: 'serve', kind: 'package' });
  const publicCall = node('b#Public', path, {
    stack: 'serve', kind: 'symbol', featureId: published.id, source: { path, symbol: 'Public' },
  });
  const privateCall = node('b#Private', path, {
    stack: 'serve', kind: 'symbol', featureId: published.id, source: { path, symbol: 'Private' },
  });
  const issues = checkArchitecture(graph([source, pkg, publicCall, privateCall], [
    edge('b', 'b#Public', 'owns'), edge('a', 'b'), edge('a', 'b#Public', 'calls'), edge('a', 'b#Private', 'calls'),
  ]), [author, published]);
  assert.deepEqual(issues.map((issue) => issue.code), ['OCF-ARCH-PRIVATE-REFERENCE']);
});

test('exposes declared feature, resolved feature, and ownership cycles', () => {
  const author = feature('a', ['view:b']);
  const published = feature('b', ['view:a']);
  const a = node('a', 'client/src/features/a/index.ts', { featureId: author.id });
  const b = node('b', 'client/src/features/b/index.ts', { featureId: published.id });
  assert.deepEqual(checkArchitecture(graph([a, b], []), [published, author]).map((issue) => issue.code), [
    'OCF-ARCH-FEATURE-CYCLE',
  ]);
  const resolved = checkArchitecture(graph([a, b], [edge('a', 'b'), edge('b', 'a')]), [feature('a'), feature('b')]);
  assert.ok(resolved.some(({ code }) => code === 'OCF-ARCH-FEATURE-CYCLE'));
  const ownership = checkArchitecture(graph([a, b], [edge('a', 'b', 'owns'), edge('b', 'a', 'owns')]), [
    feature('a'), feature('b'),
  ]);
  assert.deepEqual(ownership.map((issue) => issue.code), ['OCF-ARCH-OWNERSHIP-CYCLE']);
});

test('direct cross-stack references must use the shared API contract', () => {
  const view = feature('a', ['serve:b']);
  const serve = feature('b', [], 'serve');
  const a = node('a', 'client/src/features/a/index.ts', { featureId: view.id });
  const b = node('b', 'service/internal/features/b/public.go', { stack: 'serve', featureId: serve.id });
  const issues = checkArchitecture(graph([a, b], [edge('a', 'b')]), [view, serve]);
  assert.deepEqual(issues.map(({ code }) => code), ['OCF-ARCH-CROSS-STACK-REFERENCE']);
});

test('accepts an explicit entrypoint symbol without exposing other exports', () => {
  const view = feature('a', ['view:b']);
  const provider = feature('b');
  provider.manifest.entrypoint = 'index.ts#Main';
  delete provider.manifest.publicSymbols;
  const a = node('a', 'client/src/features/a/index.ts', { featureId: view.id });
  const path = 'client/src/features/b/index.ts';
  const b = node('b', path, { featureId: provider.id });
  const main = node('main', path, {
    featureId: provider.id, kind: 'symbol', source: { path, symbol: 'Main' },
  });
  const other = node('other', path, {
    featureId: provider.id, kind: 'symbol', source: { path, symbol: 'Other' },
  });
  const issues = checkArchitecture(graph([a, b, main, other], [
    edge('a', 'b'), edge('a', 'main'), edge('a', 'other'),
  ]), [view, provider]);
  assert.deepEqual(issues.map(({ evidence }) => evidence), [['a', 'other']]);
});

test('serve features without an entrypoint expose only explicitly listed package symbols', () => {
  const consumer = feature('a', ['serve:b'], 'serve');
  const provider = feature('b', [], 'serve');
  delete provider.manifest.entrypoint;
  const caller = node('caller', 'service/internal/features/a/public.go', { stack: 'serve', featureId: consumer.id });
  const path = 'service/internal/features/b/handlers.go';
  const publicSymbol = node('public', path, {
    stack: 'serve', kind: 'symbol', featureId: provider.id, source: { path, symbol: 'Public' },
  });
  const privateSymbol = node('private', path, {
    stack: 'serve', kind: 'symbol', featureId: provider.id, source: { path, symbol: 'Private' },
  });
  const references = graph([caller, publicSymbol, privateSymbol], [
    { from: 'caller', to: 'private', kind: 'calls', certainty: 'resolved', evidence: [] },
    edge('caller', 'public', 'calls'),
  ]);
  assert.deepEqual(checkArchitecture(references, [consumer, provider]), [{
    schemaVersion: '1.1', code: 'OCF-ARCH-PRIVATE-REFERENCE', severity: 'error', category: 'architecture',
    message: 'serve:a references a private part of serve:b', evidence: ['caller', 'private'], location: caller.source,
  }]);
});
