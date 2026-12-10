import { execFileSync } from "node:child_process";
import { traverseGraph } from "./graph-query.ts";
import type { Graph } from "./protocol.ts";

export interface ImpactRequest {
  base: string;
  head: string;
  baseGraph?: Graph;
  stale?: boolean;
}

interface Change {
  status: string;
  path: string;
  previousPath?: string;
}

export interface ImpactResult {
  schemaVersion: "1.0";
  revision: string;
  base: string;
  head: string;
  changes: Change[];
  affected: string[];
  tests: string[];
  fallbackReason?: string;
}

function git(root: string, args: string[]): string {
  try {
    return execFileSync("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 });
  } catch (error) {
    throw new Error(`Git ${args[0]} could not resolve impact inputs`, { cause: error });
  }
}

export function resolveImpactRef(root: string, ref: string): string {
  if (!ref || ref.startsWith("-") || /[\s\p{Cc}]/u.test(ref)) throw new RangeError("Invalid Git ref");
  const object = git(root, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).trim();
  if (!/^(?:[a-f\d]{40}|[a-f\d]{64})$/u.test(object)) throw new Error("Unexpected Git commit identifier");
  return object;
}

function changesFromDiff(diff: string): Change[] {
  if (!diff) return [];
  const records = diff.split("\0");
  records.pop();
  const changes: Change[] = [];
  let index = 0;
  while (index < records.length) {
    const status = records[index++]?.at(0);
    const path = records[index++];
    if (!status || !path) throw new Error("Invalid Git diff record");
    if (status === "R" || status === "C") {
      const destination = records[index++];
      if (!destination) throw new Error("Git diff record is missing a destination");
      changes.push({ status, path: destination, previousPath: path });
    } else {
      changes.push({ status, path });
    }
  }
  return changes.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
}

function indexedChange(graph: Graph | undefined, path: string): string[] {
  return graph?.nodes.filter((node) => node.source?.path === path).map(({ id }) => id) ?? [];
}

function isBroadChange(path: string): boolean {
  return /(^|\/)(migrations|contracts|api|\.github)\/|(^|\/)(?:ocf\.config\.json|package\.json|[^/]*lock[^/]*|go\.(?:mod|sum|work)|tsconfig[^/]*\.json|(?:vue|vite)\.config\.[^/]+|\.node-version|\.go-version|Dockerfile)$/iu.test(path);
}

function hasUnknown(graph: Graph): boolean {
  return graph.edges.some((edge) => edge.certainty === "unknown")
    || graph.diagnostics.some((diagnostic) => diagnostic.severity === "error" || diagnostic.code.startsWith("OCF-GRAPH-"));
}

function affectedBy(graph: Graph, roots: string[]): { nodes: string[]; tests: string[] } {
  const upstream = traverseGraph(graph, roots, { direction: "dependents" }).nodes;
  const impactedOperations = new Set(upstream.filter((node) => node.kind === "operation").map(({ id }) => id));
  const providedApis = graph.edges
    .filter((edge) => edge.kind === "exposes_api" && impactedOperations.has(edge.from))
    .map((edge) => edge.to);
  const consumers = traverseGraph(graph, providedApis, { direction: "dependents" }).nodes;
  const impacted = [...upstream, ...consumers];
  const featureIds = impacted.flatMap((node) => node.kind === "feature" ? [node.id] : node.featureId ? [node.featureId] : []);
  const owned = traverseGraph(graph, featureIds, { kinds: ["owns"] }).nodes;
  return {
    nodes: [...impacted, ...owned].map(({ id }) => id),
    tests: [...impacted, ...owned].filter((node) => node.kind === "test").map(({ id }) => id),
  };
}

function fallback(root: string, graph: Graph, request: ImpactRequest, head: string, changes: Change[]): string | undefined {
  if (changes.length === 0 && !request.stale) return undefined;
  if (request.stale) return "Graph snapshot is stale";
  if (!request.baseGraph) return "Base graph is unavailable";
  if (head !== resolveImpactRef(root, "HEAD") || git(root, ["status", "--porcelain", "--untracked-files=normal"])) {
    return "Head graph may not represent the requested commit";
  }
  if (changes.some(({ path, previousPath }) => isBroadChange(path) || (previousPath && isBroadChange(previousPath)))) {
    return "Contract, configuration, migration or toolchain changed";
  }
  if (hasUnknown(graph) || hasUnknown(request.baseGraph)) return "Graph contains unresolved dependencies or analysis diagnostics";
  if (changes.some((change) => !coversChange(graph, request.baseGraph, change))) return "Git diff includes unindexed paths";
  return undefined;
}

function coversChange(head: Graph, base: Graph | undefined, change: Change): boolean {
  if (change.status === "D") return indexedChange(base, change.path).length > 0;
  if (change.status === "A") return indexedChange(head, change.path).length > 0;
  return indexedChange(head, change.path).length > 0 && indexedChange(base, change.previousPath ?? change.path).length > 0;
}

/** Suggests tests from base and head and signals when a full run is required. */
export function analyzeImpact(root: string, graph: Graph, request: ImpactRequest): ImpactResult {
  const base = resolveImpactRef(root, request.base);
  const head = resolveImpactRef(root, request.head);
  const changes = changesFromDiff(git(root, ["diff", "--no-ext-diff", "--no-textconv", "--name-status", "-z", "-M", "--relative", base, head, "--", "."]));
  const headRoots = changes.flatMap((change) => change.status === "D" ? [] : indexedChange(graph, change.path));
  const baseRoots = changes.flatMap((change) => change.status === "A" ? [] : indexedChange(request.baseGraph, change.previousPath ?? change.path));
  const current = affectedBy(graph, headRoots);
  const previous = request.baseGraph ? affectedBy(request.baseGraph, baseRoots) : { nodes: [], tests: [] };
  const fallbackReason = fallback(root, graph, request, head, changes);
  return {
    schemaVersion: "1.0", revision: graph.revision, base, head, changes,
    affected: [...new Set([...current.nodes, ...previous.nodes])].sort(),
    tests: [...new Set([...current.tests, ...previous.tests])].sort(),
    ...(fallbackReason === undefined ? {} : { fallbackReason }),
  };
}
