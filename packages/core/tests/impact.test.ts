import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { analyzeImpact } from "../src/impact.ts";
import type { Graph } from "../src/protocol.ts";

test("combines deleted paths, renamed paths and tests across base and head", (t) => {
  const root = mkdtempSync(fileURLToPath(new URL(".impact-", import.meta.url)));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "core.hooksPath", ".isolated-hooks");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.test");
  writeFileSync(join(root, "old.ts"), "export const old = 1;\n");
  writeFileSync(join(root, "delete.ts"), "export const other = 2;\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  renameSync(join(root, "old.ts"), join(root, "new.ts"));
  rmSync(join(root, "delete.ts"));
  git("add", "-A");
  git("commit", "-qm", "head");
  const head = git("rev-parse", "HEAD");
  const baseGraph = snapshot("old.ts");
  const current = snapshot("new.ts");
  const impact = analyzeImpact(root, current, { base, head, baseGraph });
  assert.deepEqual(impact.changes, [{ status: "D", path: "delete.ts" }, { status: "R", path: "new.ts", previousPath: "old.ts" }]);
  assert.ok(impact.tests.includes("test:articles"));
  assert.match(impact.fallbackReason ?? "", /unindexed/i);
  const absentBase = analyzeImpact(root, current, { base, head });
  assert.match(absentBase.fallbackReason ?? "", /base graph/i);
  assert.throws(() => analyzeImpact(root, current, { base: "--help", head }), /ref/i);
});
function snapshot(path: string): Graph {
  return {
    schemaVersion: "1.0", revision: `sha256:${"0".repeat(64)}`, features: [], diagnostics: [],
    nodes: [
      { id: `file:${path}`, kind: "file", stack: "view", label: path, source: { path } },
      { id: "test:articles", kind: "test", stack: "view", label: "articles" },
    ],
    edges: [{ from: "test:articles", to: `file:${path}`, kind: "imports", certainty: "resolved", evidence: [{ reason: "fixture" }] }],
  };
}

test("provider changes reach consumers, while dirty state and unknown edges require full verification", (t) => {
  const root = mkdtempSync(fileURLToPath(new URL(".impact-", import.meta.url)));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "core.hooksPath", ".isolated-hooks");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.test");
  writeFileSync(join(root, "list.go"), "package fixture\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(root, "list.go"), "package fixture\n\nfunc List() {}\n");
  writeFileSync(join(root, "new.ts"), "export const enabled = true;\n");
  git("add", ".");
  git("commit", "-qm", "head");
  const head = git("rev-parse", "HEAD");
  const edge = (from: string, to: string, kind: Graph["edges"][number]["kind"]): Graph["edges"][number] =>
    ({ from, to, kind, certainty: "resolved", evidence: [{ reason: "fixture" }] });
  const before: Graph = {
    ...snapshot("list.go"),
    nodes: [
      { id: "file:list.go", kind: "file", stack: "serve", label: "handler", source: { path: "list.go" } },
      { id: "operation:serve:list", kind: "operation", stack: "serve", label: "provider" },
      { id: "api:list", kind: "api", stack: "shared", label: "contract" },
      { id: "operation:view:list", kind: "operation", stack: "view", label: "consumer", featureId: "view:articles" },
      { id: "view:articles", kind: "feature", stack: "view", label: "articles" },
      { id: "test:consumer", kind: "test", stack: "view", label: "consumer test" },
    ],
    edges: [
      edge("operation:serve:list", "file:list.go", "implements"),
      edge("operation:serve:list", "api:list", "exposes_api"),
      edge("operation:view:list", "api:list", "consumes_api"),
      edge("view:articles", "operation:view:list", "owns"),
      edge("view:articles", "test:consumer", "owns"),
    ],
  };
  const graph: Graph = {
    ...before,
    nodes: [...before.nodes, { id: "file:new.ts", kind: "file", stack: "view", label: "new.ts", source: { path: "new.ts" } }],
  };
  const request = { base, head, baseGraph: before };
  const report = analyzeImpact(root, graph, request);
  assert.deepEqual(report.changes, [{ status: "M", path: "list.go" }, { status: "A", path: "new.ts" }]);
  assert.deepEqual(report.tests, ["test:consumer"]);
  assert.equal(report.fallbackReason, undefined);
  assert.strictEqual(analyzeImpact(root, graph, { base: head, head }).fallbackReason, undefined);
  assert.match(analyzeImpact(root, graph, { ...request, stale: true }).fallbackReason ?? "", /stale/i);
  assert.throws(() => analyzeImpact(root, graph, { ...request, base: "missing-ref" }), /git rev-parse/i);

  const unknown: Graph = {
    ...graph,
    edges: [...graph.edges, { ...edge("operation:serve:list", "api:list", "calls"), certainty: "unknown" }],
  };
  assert.match(analyzeImpact(root, unknown, request).fallbackReason ?? "", /unresolved/i);
  writeFileSync(join(root, "list.go"), "package changed\n");
  assert.match(analyzeImpact(root, graph, request).fallbackReason ?? "", /commit/i);
  writeFileSync(join(root, "package.json"), "{}\n");
  git("add", ".");
  git("commit", "-qm", "new config");
  assert.match(analyzeImpact(root, graph, { ...request, base: head, head: "HEAD" }).fallbackReason ?? "", /configuration/i);
});
