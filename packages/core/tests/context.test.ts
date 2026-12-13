import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildContext } from "../src/context.ts";
import type { Graph } from "../src/protocol.ts";

const revision = `sha256:${"a".repeat(64)}`;
const source = { path: "frontend/feature.json", line: 1 };
const graph: Graph = {
  schemaVersion: "1.0", revision,
  features: [{ id: "view:articles", stack: "view", source }],
  nodes: [
    { id: "view:articles", kind: "feature", stack: "view", label: "文章 📚", source },
    { id: "file:frontend/articles.ts", kind: "file", stack: "view", label: "articles", featureId: "view:articles", source: { path: "frontend/articles.ts", line: 1 } },
    { id: "file:frontend/link/private.ts", kind: "file", stack: "view", label: "private", featureId: "view:articles", source: { path: "frontend/link/private.ts" } },
  ],
  edges: [],
  diagnostics: [],
};

test("counts serialized UTF-8, marks budget omissions, and never includes secret lines", (t) => {
  const root = mkdtempSync(fileURLToPath(new URL(".context-", import.meta.url)));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "frontend"));
  writeFileSync(join(root, source.path), JSON.stringify({ description: "文章".repeat(100) }));
  writeFileSync(join(root, "frontend/articles.ts"), 'export const title = "文章";\nconst apiKey = "private-value";\n');
  mkdirSync(join(root, "outside"));
  writeFileSync(join(root, "outside/private.ts"), "private-target");
  symlinkSync(join(root, "outside"), join(root, "frontend/link"), "junction");
  const packet = buildContext(root, graph, { target: "view:articles", level: 4 });
  const serialized = JSON.stringify(packet);
  assert.equal(packet.bytes, Buffer.byteLength(serialized));
  assert.match(serialized, /文章/u);
  assert.doesNotMatch(serialized, /private-value|private-target/u);
  assert.equal(packet.estimatedTokens, null);
  assert.ok(packet.omitted.some(({ id }) => id === "file:frontend/link/private.ts"));
  assert.ok(packet.items.some((item) => item.source?.path === "frontend/articles.ts" && item.endLine));
  const small = buildContext(root, graph, { target: "view:articles", level: 4, budgetBytes: 360 });
  assert.equal(small.bytes, Buffer.byteLength(JSON.stringify(small)));
  assert.ok(small.bytes <= 360);
  assert.equal(small.truncated, true);
  assert.ok(small.omitted.some(({ reason }) => reason === "budget"));
  assert.throws(() => buildContext(root, graph, { target: "view:articles", budgetBytes: 15 }), /budget/i);
});

test("a stale requested revision never includes source excerpts", () => {
  const packet = buildContext(".", graph, { target: "view:articles", revision: `sha256:${"b".repeat(64)}`, level: 4 });
  assert.equal(packet.stale, true);
  assert.ok(packet.items.every(({ endLine }) => endLine === undefined));
});

test("levels preserve manifest and contract priority, inclusion and unknown provenance", () => {
  const featureId = "view:articles";
  const targetGraph: Graph = {
    ...graph,
    nodes: [
      ...graph.nodes.map((node) => node.id === featureId
        ? { ...node, metadata: { description: "Editorial articles" } }
        : node),
      { id: "view:drafts", kind: "feature", stack: "view", label: "drafts" },
      { id: "symbol:entry", kind: "symbol", stack: "view", label: "entry", featureId, metadata: { entrypoint: true } },
      { id: "symbol:list", kind: "symbol", stack: "view", label: "list", featureId, metadata: { public: true } },
      { id: "rule:read", kind: "rule", stack: "view", label: "read", featureId },
      { id: "test:list", kind: "test", stack: "view", label: "list test", featureId },
      { id: "api:list", kind: "api", stack: "shared", label: "listArticles" },
    ],
    edges: [
      { from: featureId, to: "api:list", kind: "consumes_api", certainty: "declared", evidence: [{ reason: "contract" }] },
      { from: featureId, to: "view:drafts", kind: "imports", certainty: "unknown", evidence: [{ reason: "dynamic" }] },
    ],
    diagnostics: [
      { schemaVersion: "1.1", severity: "warning", code: "OCF-GRAPH-DYNAMIC", message: "Unresolved", category: "graph", evidence: [], location: source },
      { schemaVersion: "1.1", severity: "warning", code: "OCF-TEST-NAME", message: "Fixture", category: "test", evidence: [], location: source },
    ],
  };

  assert.deepEqual(buildContext(".", targetGraph, { target: "app" }).items.map(({ id }) => id), [featureId, "view:drafts"]);
  const purpose = buildContext(".", targetGraph, { target: featureId, level: 1 });
  assert.deepEqual(purpose.items.map(({ id }) => id), ["rule:read", featureId, "symbol:entry"]);
  assert.match(purpose.items[1]?.text ?? "", /Editorial articles/);
  assert.deepEqual(purpose.unknowns, ["OCF-GRAPH-DYNAMIC at frontend/feature.json", "Unresolved imports from view:articles"]);
  const api = buildContext(".", targetGraph, { target: featureId, level: 2, include: ["api", "symbol"] });
  assert.deepEqual(api.items.map(({ id }) => id), ["api:list", "symbol:list", "symbol:entry"]);
  const restricted = buildContext(".", targetGraph, { target: "symbol:entry", level: 1, include: ["symbol"] });
  assert.deepEqual(restricted.items.map(({ id }) => id), ["symbol:entry"]);
  assert.deepEqual(buildContext(".", targetGraph, { target: "missing" }).unknowns, ["Target not indexed"]);
  assert.throws(() => buildContext(".", targetGraph, { target: "" }), /target/i);
  assert.throws(() => buildContext(".", targetGraph, { target: featureId, level: 5 }), /level/i);
  assert.throws(() => buildContext(".", targetGraph, { target: featureId, budgetBytes: -1 }), /budget/i);
});

test("focused excerpts honor line ranges and omit unsafe source", (t) => {
  const root = mkdtempSync(fileURLToPath(new URL(".context-", import.meta.url)));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "frontend"));
  mkdirSync(join(root, "frontend/directory.ts"));
  writeFileSync(join(root, "frontend/articles.ts"), Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n"));
  writeFileSync(join(root, "frontend/key.ts"), "-----BEGIN PRIVATE KEY-----\nfixture-key");
  writeFileSync(join(root, "frontend/large.ts"), "x".repeat(130_000));
  writeFileSync(join(root, "frontend/binary.ts"), "\0binary");
  const fileNodes = [
    { path: "frontend/articles.ts", line: 2, column: 3 },
    { path: "frontend/articles.ts", line: 42 },
    { path: "frontend/.env" },
    { path: "frontend/key.ts" },
    { path: "frontend/large.ts" },
    { path: "frontend/binary.ts" },
    { path: "frontend/directory.ts" },
    { path: "frontend/missing.ts" },
  ] satisfies Array<{ path: string; line?: number; column?: number }>;
  const features = graph.nodes.filter((node) => node.kind === "feature");
  const graphWithSources: Graph = {
    ...graph,
    nodes: [
      ...features,
      ...fileNodes.map((source, index) => ({
        id: `file:${index}`, kind: "file" as const, stack: "view" as const, label: `file ${index}`,
        featureId: "view:articles", source,
      })),
    ],
  };
  const excerptPacket = buildContext(root, graphWithSources, { target: "view:articles", level: 3 });
  const snippet = excerptPacket.items.find(({ id }) => id === "file:0");
  assert.match(snippet?.text ?? "", /^line 2\n/);
  assert.equal(snippet?.source?.column, 3);
  assert.equal(snippet?.endLine, 21);
  assert.equal(excerptPacket.omitted.length, fileNodes.length);
  assert.doesNotMatch(JSON.stringify(excerptPacket), /fixture-key|\u0000binary/u);
});
