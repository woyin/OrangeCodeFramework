import assert from 'node:assert/strict';
import { test } from 'node:test';
import { linkGraph } from '../src/link-graph.ts';
import type { Analysis } from '../src/protocol.ts';
import type { DiscoveredFeature } from '../src/manifests.ts';

const source = {
  view: 'frontend/src/features/articles/feature.json',
  serve: 'backend/internal/features/articles/feature.json',
};

function feature(stack: 'view' | 'serve'): DiscoveredFeature {
  return {
    id: `${stack}:articles`,
    stack,
    source: { path: source[stack] },
    manifest: {
      schemaVersion: '1.1',
      id: 'articles',
      stack,
      name: 'Articles',
      description: 'List articles',
      entrypoint: 'index.ts',
      publicSymbols: ['list'],
      dependencies: [],
      operations: [{
        id: 'articles.list',
        handler: 'index.ts#list',
        httpOperationId: 'listArticles',
        effects: ['read'],
      }],
      acceptance: [],
      rules: [],
    },
  };
}

function analysis(features: DiscoveredFeature[]): Analysis {
  return {
    nodes: features.map((entry) => {
      const path = entry.source.path.replace('feature.json', 'index.ts');
      return {
        id: `symbol:${path}#list`,
        kind: 'symbol',
        label: 'list',
        stack: entry.stack,
        source: { path, line: 1, symbol: 'list' },
      };
    }),
    edges: [],
    diagnostics: [],
  };
}

const apiOperations = ['listArticles'];
const revision = `sha256:${'a'.repeat(64)}`;

test('links the views and services to one canonical OpenAPI operation', () => {
  const features = [feature('serve'), feature('view')];
  const input = analysis(features);
  const graph = linkGraph(revision, features, input, 'api/openapi.json', apiOperations);
  assert.equal(graph.revision, revision);
  assert.equal(graph.diagnostics.length, 0);
  const api = graph.nodes.find(({ kind, label }) => kind === 'api' && label === 'listArticles');
  assert.ok(api);
  assert.deepEqual(graph.edges.filter(({ to }) => to === api.id).map(({ kind }) => kind).sort(), [
    'consumes_api', 'exposes_api',
  ]);
  assert.deepEqual(graph.nodes.filter(({ kind }) => kind === 'symbol').map(({ featureId }) => featureId), [
    'serve:articles', 'view:articles',
  ]);
  assert.deepEqual(linkGraph(
    revision,
    [...features].reverse(),
    { ...input, nodes: [...input.nodes].reverse() },
    'api/openapi.json',
    apiOperations,
  ), graph);
});

test('reports unresolved symbols and OpenAPI operations without inventing targets', () => {
  const features = [feature('view')];
  const graph = linkGraph(revision, features, { nodes: [], edges: [], diagnostics: [] }, 'api/openapi.json', []);
  assert.deepEqual(graph.diagnostics.map(({ code }) => code).sort(), [
    'OCF-GRAPH-MISSING-API',
    'OCF-GRAPH-MISSING-SYMBOL',
    'OCF-GRAPH-MISSING-SYMBOL',
  ]);
  assert.ok(graph.edges.every(({ to, from }) =>
    graph.nodes.some(({ id }) => id === to) && graph.nodes.some(({ id }) => id === from)));
});

test('links declared route symbols, dependencies, permissions, tests and invalidation with manifest provenance', () => {
  const view = feature('view');
  view.manifest.dependencies = ['serve:articles', 'shared:clock', 'view:missing'];
  view.manifest.entrypoint = 'index.ts#list';
  view.manifest.routes = [{
    id: 'articles.index', path: '/articles', component: 'index.ts#list', permission: 'articles.read',
  }];
  view.manifest.operations = [
    {
      id: 'articles.list', effects: ['read'], handler: 'index.ts',
      permission: 'articles.read',
    },
    {
      id: 'articles.create', effects: ['write'], handler: 'index.ts',
      permission: 'articles.write', invalidates: ['view:articles.list', 'articles.missing'],
    },
  ];
  view.manifest.acceptance = [{ id: 'OV-01', description: 'List articles', tests: ['index.ts#list'] }];
  view.manifest.rules = [{ id: 'ART-01', description: 'Order by ID', enforcedBy: ['frontend'] }];
  const input = analysis([view]);
  const path = view.source.path.replace('feature.json', 'index.ts');
  input.nodes.push({ id: 'external:dynamic', kind: 'external', stack: 'view', label: 'Dynamic import' });
  input.edges.push({
    from: `symbol:${path}#list`, to: 'external:dynamic', kind: 'calls', certainty: 'unknown',
    evidence: [{ source: { path, line: 4, column: 1 }, reason: 'Dynamic import' }],
  });
  const graph = linkGraph(revision, [view, feature('serve')], {
    ...input, nodes: [...input.nodes, ...analysis([feature('serve')]).nodes],
  }, 'api/openapi.json', apiOperations);

  assert.deepEqual(graph.diagnostics.map(({ code }) => code).sort(), [
    'OCF-GRAPH-INVALIDATES', 'OCF-GRAPH-MISSING-DEPENDENCY',
  ]);
  assert.ok(graph.nodes.some(({ id, kind }) => id === 'shared:clock' && kind === 'package'));
  assert.ok(graph.nodes.some(({ kind, metadata }) => kind === 'rule' && metadata?.description === 'Order by ID'));
  assert.ok(graph.nodes.some((node) => node.id === `file:${path}` && node.kind === 'test' && node.metadata?.entrypoint));
  for (const [kind, from, to] of [
    ['depends_on', 'view:articles', 'serve:articles'],
    ['renders', 'route:view:articles#articles.index', `symbol:${path}#list`],
    ['requires_permission', 'route:view:articles#articles.index', 'permission:articles.read'],
    ['requires_permission', 'operation:view:articles#articles.list', 'permission:articles.read'],
    ['implements', 'operation:view:articles#articles.list', `file:${path}`],
    ['verifies', `file:${path}`, 'acceptance:view:articles#OV-01'],
    ['invalidates', 'operation:view:articles#articles.create', 'operation:view:articles#articles.list'],
  ]) {
    const edge = graph.edges.find((entry) => entry.kind === kind && entry.from === from && entry.to === to);
    assert.ok(edge, `Missing ${kind} from ${from} to ${to}`);
    assert.equal(edge.certainty, 'declared');
    assert.deepEqual(edge.evidence[0]?.source, view.source);
  }
  assert.ok(graph.edges.some(({ kind, evidence }) => kind === 'calls' && evidence[0]?.source?.line === 4));
  assert.ok(graph.nodes.every(({ source }) => !source?.path.includes('#')));
});

test('keeps invalid reference and ambiguous invalidation diagnostics without fabricating targets', () => {
  const view = feature('view');
  view.manifest.entrypoint = '../outside.ts';
  view.manifest.routes = [
    { id: 'articles.list', path: '/articles', component: 'index.ts#missing' },
    { id: 'articles.bad', path: '/bad', component: '/absolute.vue' },
  ];
  view.manifest.operations = [{
    id: 'articles.list', effects: ['read'], handler: 'absent.ts#list', invalidates: ['articles.bad'],
  }];
  view.manifest.acceptance = [{ id: 'OV-01', description: 'List articles', tests: ['missing.test.ts'] }];
  const input = analysis([view]);
  input.diagnostics = ['../outside.ts', '/absolute.vue', 'absent.ts#list', 'missing.test.ts'].map((reference) => ({
    schemaVersion: '1.1' as const, code: 'OCF-SCHEMA-REFERENCE', message: 'Invalid reference', location: view.source,
    category: 'schema' as const, severity: 'error' as const, evidence: [reference],
  }));
  const graph = linkGraph(revision, [view], input, 'api/openapi.json', apiOperations);
  assert.ok(graph.diagnostics.some(({ code, message }) => code === 'OCF-GRAPH-INVALIDATES' && /Unresolved/i.test(message)));
  assert.ok(graph.diagnostics.some(({ code, message }) => code === 'OCF-GRAPH-MISSING-SYMBOL' && message.includes('index.ts#missing')));
  assert.ok(graph.edges.every(({ kind }) => !['implements', 'renders', 'verifies', 'invalidates'].includes(kind)));
  assert.ok(graph.nodes.every(({ kind }) => kind !== 'file' && kind !== 'test'));
});

test('links public Go symbols and routes without an entrypoint, while reporting absent dependencies', () => {
  const serve = feature('serve');
  delete serve.manifest.entrypoint;
  serve.manifest.dependencies = ['serve:missing'];
  serve.manifest.publicSymbols = ['List', 'Absent'];
  serve.manifest.operations = [];
  const view = feature('view');
  view.manifest.routes = [{ id: 'articles.index', path: '/articles', component: 'Articles.vue' }];
  const path = 'backend/internal/features/articles/list.go';
  const id = `symbol:${path}#List`;
  const input = analysis([view]);
  input.nodes.push({ id, stack: 'serve', kind: 'symbol', label: 'List', source: { path, symbol: 'List' } });

  const graph = linkGraph(revision, [serve, view], input, 'api/openapi.json', apiOperations);
  assert.deepEqual(graph.nodes.find((node) => node.id === id)?.metadata, { public: true });
  assert.deepEqual(graph.diagnostics.map(({ code, message, location }) => ({ code, message, location })), [
    { code: 'OCF-GRAPH-MISSING-DEPENDENCY', message: 'Unresolved feature dependency serve:missing', location: serve.source },
    { code: 'OCF-GRAPH-MISSING-SYMBOL', message: 'Unresolved public symbol Absent', location: serve.source },
  ]);
  assert.equal(graph.nodes.some((node) => node.id === 'serve:missing'), false);
  assert.deepEqual(graph.edges.filter(({ kind }) => kind === 'renders'), [{
    from: 'route:view:articles#articles.index', to: 'file:frontend/src/features/articles/Articles.vue',
    kind: 'renders', certainty: 'declared', evidence: [{ source: view.source, reason: 'Declared route component' }],
  }]);
});
