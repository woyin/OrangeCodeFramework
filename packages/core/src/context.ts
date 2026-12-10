import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { inspectGraph, queryGraph, relatedTests } from "./graph-query.ts";
import type { Graph, GraphNode, Source } from "./protocol.ts";

export interface ContextRequest {
  target: string;
  level?: number;
  budgetBytes?: number;
  include?: readonly string[];
  revision?: string;
}

interface ContextItem {
  kind: string;
  id: string;
  text: string;
  source?: Source;
  endLine?: number;
}

export interface ContextPacket {
  schemaVersion: "1.0";
  revision: string;
  target: string;
  stale: boolean;
  items: ContextItem[];
  unknowns: string[];
  omitted: Array<{ id: string; reason: string }>;
  truncated: boolean;
  bytes: number;
  estimatedTokens: null;
  tokenizer: null;
}

const defaultBudget = 32_000;
const maximumBudget = 256_000;
const maximumSourceBytes = 128_000;
const sensitiveName = /^(?:\.|secrets?(?:[._-]|$)|credentials?(?:[._-]|$)|id_(?:rsa|ed25519))/iu;
const allowedSource = /\.(?:cts|mts|ts|tsx|js|jsx|mjs|cjs|vue|go|sql|json|md|ya?ml)$/iu;
const secretPatterns = [
  /(?:api[_-]?key|access[_-]?token|client[_-]?token|secret[_-]?key|password|passwd|client[_-]?secret|authorization|database_url)\s*["']?\s*[:=]/iu,
  /\bBearer\s+[a-z\d+_.=/-]+/iu,
  /\b(?:postgres(?:ql)?|mysql|redis):\/\/[^\s/@]+:[^\s/@]+@/iu,
  /\b(?:gh[pousr]_[a-z\d]{20,}|AKIA[A-Z0-9]{16}|sk-[A-Za-z0-9_-]{20,})\b/iu,
];
const privateKey = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/u;

function redact(text: string): string {
  if (privateKey.test(text)) return "[redacted private key]";
  return text.split("\n").map((line) => secretPatterns.some((pattern) => pattern.test(line)) ? "[redacted sensitive line]" : line).join("\n");
}

function validateBudget(budget: number, level: number): void {
  if (!Number.isInteger(budget) || budget < 1 || budget > maximumBudget) throw new RangeError("Invalid context byte budget");
  if (!Number.isInteger(level) || level < 0 || level > 4) throw new RangeError("Invalid context level");
}

function measure(packet: ContextPacket): number {
  let bytes = 0;
  for (;;) {
    packet.bytes = bytes;
    const actual = Buffer.byteLength(JSON.stringify(packet));
    if (actual === bytes) return actual;
    bytes = actual;
  }
}

function selectNodes(graph: Graph, target: string, level: number): GraphNode[] {
  const map = graph.nodes.filter((node) => node.kind === "feature");
  if (level === 0 || target === "app") return map;
  const matches = inspectGraph(graph, target);
  const features = new Set(matches.flatMap((node) => node.kind === "feature" ? [node.id] : node.featureId ? [node.featureId] : []));
  const owned = graph.nodes.filter((node) => node.featureId && features.has(node.featureId));
  const linked = level >= 2 ? queryGraph(graph, target).nodes : [];
  const tests = level >= 3 ? relatedTests(graph, target) : [];
  const candidates = new Map([...matches, ...linked, ...tests, ...owned].map((node) => [node.id, node]));
  return [...candidates.values()].filter((node) => matches.includes(node) || allowedAtLevel(node, level));
}

function allowedAtLevel(node: GraphNode, level: number): boolean {
  if (node.kind === "feature" || node.kind === "rule" || node.metadata?.entrypoint === true) return true;
  if (level >= 2 && (["api", "contract", "operation", "route", "permission"].includes(node.kind) || node.metadata?.public === true)) return true;
  return level >= 3;
}

function nodeRank(node: GraphNode): number {
  if (node.kind === "feature" || node.kind === "rule") return 0;
  if (["api", "contract", "operation", "route"].includes(node.kind) || node.metadata?.public === true) return 1;
  if (node.kind === "test" || node.kind === "acceptance") return 2;
  return 3;
}

function readSource(root: string, path: string): string | undefined {
  const segments = path.split("/");
  if (!allowedSource.test(path) || segments.some((segment) => !segment || sensitiveName.test(segment) || /[\\:\p{Cc}]/u.test(segment))) return undefined;

  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    if (lstatSync(current).isSymbolicLink()) return undefined;
  }
  if (!lstatSync(current).isFile()) return undefined;
  const descriptor = openSync(current, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || stat.size > maximumSourceBytes) return undefined;
    const bytes = Buffer.alloc(stat.size + 1);
    const count = readSync(descriptor, bytes, 0, bytes.length, 0);
    if (count > stat.size) return undefined;
    const contents = bytes.subarray(0, count).toString("utf8");
    return contents.includes("\0") ? undefined : contents;
  } finally {
    closeSync(descriptor);
  }
}

function summarize(node: GraphNode): ContextItem {
  const description = node.metadata?.description;
  const text = typeof description === "string" ? `${node.label}\n${description}` : node.label;
  return { kind: node.kind, id: node.id, text: redact(text), ...(node.source ? { source: node.source } : {}) };
}

function excerpt(root: string, node: GraphNode, level: number): ContextItem | undefined {
  if (!node.source) return undefined;
  try {
    const contents = readSource(root, node.source.path);
    if (contents === undefined || privateKey.test(contents)) return undefined;
    const lines = contents.split(/\r?\n/u);
    const line = level === 4 ? 1 : node.source.line ?? 1;
    if (line > lines.length) return undefined;
    const endLine = level === 4 ? lines.length : Math.min(line + 19, lines.length);
    const source = { ...node.source, line };
    if (line !== node.source.line) delete source.column;
    return { ...summarize(node), text: redact(lines.slice(line - 1, endLine).join("\n")), source, endLine };
  } catch (error) {
    if (error instanceof Error && "code" in error && ["ENOENT", "ENOTDIR", "EACCES", "ELOOP"].includes(String(error.code))) return undefined;
    throw error;
  }
}

function appendOmission(packet: ContextPacket, budget: number, id: string, reason: string): void {
  packet.truncated ||= reason === "budget";
  packet.omitted.push({ id, reason });
  if (measure(packet) <= budget) return;
  packet.omitted.pop();
  packet.truncated = true;
}

function appendNode(packet: ContextPacket, budget: number, root: string, node: GraphNode, level: number): void {
  const snippet = level >= 3 && !packet.stale && node.source ? excerpt(root, node, level) : undefined;
  if (level >= 3 && node.source && !snippet) {
    appendOmission(packet, budget, node.id, packet.stale ? "stale revision" : "source unavailable or sensitive");
  }
  if (snippet && appendItem(packet, budget, snippet)) return;
  if (!appendItem(packet, budget, summarize(node)) || snippet) {
    appendOmission(packet, budget, node.id, "budget");
  }
}

function appendItem(packet: ContextPacket, budget: number, item: ContextItem): boolean {
  packet.items.push(item);
  if (measure(packet) <= budget) return true;
  packet.items.pop();
  return false;
}

/** Builds the context packet while enforcing the full serialized UTF-8 budget. */
export function buildContext(root: string, graph: Graph, request: ContextRequest): ContextPacket {
  const level = request.level ?? 2;
  const budget = request.budgetBytes ?? defaultBudget;
  validateBudget(budget, level);
  if (!request.target.trim()) throw new RangeError("Context target is required");
  const targets = selectNodes(graph, request.target, level);
  const filters = new Set(request.include);
  const nodes = targets.filter((node) => filters.size === 0 || filters.has(node.kind));
  const packet: ContextPacket = {
    schemaVersion: "1.0", revision: graph.revision, target: request.target,
    stale: request.revision !== undefined && request.revision !== graph.revision,
    items: [], unknowns: [], omitted: [], truncated: false, bytes: 0, estimatedTokens: null, tokenizer: null,
  };
  if (measure(packet) > budget) throw new RangeError("Context budget cannot include the essential envelope");
  const reached = new Set(targets.map(({ id }) => id));
  const workspace = realpathSync(root);
  nodes.sort((a, b) => nodeRank(a) - nodeRank(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const node of nodes) appendNode(packet, budget, workspace, node, level);
  appendUnknowns(graph, packet, budget, reached, targets);
  measure(packet);
  return packet;
}

function appendUnknowns(graph: Graph, packet: ContextPacket, budget: number, reached: Set<string>, targets: readonly GraphNode[]): void {
  const unknowns = new Set<string>();
  if (targets.length === 0) unknowns.add("Target not indexed");
  const paths = new Set(targets.flatMap((node) => node.source ? [node.source.path] : []));
  for (const diagnostic of graph.diagnostics) {
    if (diagnostic.location && paths.has(diagnostic.location.path) && diagnostic.code.startsWith("OCF-GRAPH-")) {
      unknowns.add(`${diagnostic.code} at ${diagnostic.location.path}`);
    }
  }
  for (const edge of graph.edges) {
    if (edge.certainty === "unknown" && reached.has(edge.from)) unknowns.add(`Unresolved ${edge.kind} from ${edge.from}`);
  }
  for (const message of [...unknowns].sort()) {
    packet.unknowns.push(message);
    if (measure(packet) <= budget) continue;
    packet.unknowns.pop();
    appendOmission(packet, budget, "unknowns", "budget");
    break;
  }
}
