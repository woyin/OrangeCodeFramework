import assert from "node:assert/strict";
import { test } from "node:test";
import type { Graph, GraphEdge } from "../src/protocol.ts";
import { inspectGraph, queryGraph, relatedTests } from "../src/graph-query.ts";

const source = { path: "frontend/src/features/articles/feature.json" };
const graph: Graph = {
  schemaVersion: "1.0",
  revision: `sha256:${"a".repeat(64)}`,
  features: [{ id: "view:articles", stack: "view", source }],
  nodes: [
    { id: "view:articles", kind: "feature", stack: "view", label: "Articles", source },
    { id: "test:article", kind: "test", stack: "view", label: "Article scenarios", featureId: "view:articles" },
    { id: "file:articles.ts", kind: "file", stack: "view", label: "articles", featureId: "view:articles", source: { path: "articles.ts" } },
    { id: "symbol:articles.ts#find", kind: "symbol", stack: "view", label: "find", source: { path: "articles.ts", symbol: "find" } },
  ],
  edges: [
    edge("view:articles", "file:articles.ts", "owns"),
    edge("test:article", "file:articles.ts", "imports"),
    edge("file:articles.ts", "symbol:articles.ts#find", "calls"),
    edge("symbol:articles.ts#find", "file:articles.ts", "calls"),
  ],
  diagnostics: [],
};
function edge(from: string, to: string, kind: GraphEdge["kind"]): GraphEdge {
  return { from, to, kind, certainty: "resolved", evidence: [{ reason: "fixture" }] };
}

test("lookup prioritizes exact IDs, then exact paths and keyword matches", () => {
  assert.deepEqual(inspectGraph(graph, "view:articles").map(({ id }) => id), ["view:articles"]);
  assert.deepEqual(inspectGraph(graph, "articles.ts").map(({ id }) => id), ["file:articles.ts", "symbol:articles.ts#find"]);
  assert.deepEqual(inspectGraph(graph, "FIND").map(({ id }) => id), ["symbol:articles.ts#find"]);
  assert.deepEqual(inspectGraph(graph, "nonexistent"), []);
});

test("walks incoming cycles once, preserves evidence, and filters kinds", () => {
  const result = queryGraph(graph, "file:articles.ts", { direction: "dependents" });
  assert.deepEqual(result.nodes.map(({ id }) => id), ["file:articles.ts", "symbol:articles.ts#find", "test:article", "view:articles"]);
  assert.equal(result.edges.length, 4);
  assert.deepEqual(relatedTests(graph, "file:articles.ts").map(({ id }) => id), ["test:article"]);
  const calls = queryGraph(graph, "view:articles", { kinds: ["calls"] });
  assert.equal(calls.edges.length, 0);
});

test("app maps features, blank searches return no matches and traversal requires exact roots", () => {
  const app: Graph = {
    ...graph,
    nodes: [
      ...graph.nodes,
      { id: "view:archive", stack: "view", kind: "feature", label: "Archive" },
    ],
  };
  assert.deepEqual(inspectGraph(app, "app").map(({ id }) => id), ["view:archive", "view:articles"]);
  assert.deepEqual(inspectGraph(app, ""), []);
  assert.deepEqual(queryGraph(app, "find"), { nodes: [], edges: [] });
  assert.equal(queryGraph(app, "articles.ts").nodes.length, 2);
  assert.ok(queryGraph(app, "app").nodes.length >= 2);
});
