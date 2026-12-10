import type { Graph, GraphEdge, GraphNode } from "./protocol.ts";

export interface GraphQuery {
  direction?: "dependencies" | "dependents";
  kinds?: readonly GraphEdge["kind"][];
}

export interface GraphQueryResult {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Finds an exact ID, then an exact source path, then keyword or symbol matches. */
export function inspectGraph(graph: Graph, target: string): GraphNode[] {
  if (target === "app") return graph.nodes.filter((node) => node.kind === "feature").sort((a, b) => compare(a.id, b.id));
  const exact = graph.nodes.find((node) => node.id === target);
  if (exact) return [exact];

  const matches = graph.nodes.filter((node) => node.source?.path === target);
  if (matches.length > 0) return matches.sort((a, b) => compare(a.id, b.id));

  const keyword = target.trim().toLowerCase();
  if (!keyword) return [];
  return graph.nodes
    .filter((node) => node.label.toLowerCase().includes(keyword) || node.source?.symbol?.toLowerCase().includes(keyword))
    .sort((a, b) => compare(a.id, b.id));
}

/** Traverses endpoints in one direction, retaining edge evidence and certainty. */
export function queryGraph(graph: Graph, target: string, query: GraphQuery = {}): GraphQueryResult {
  const path = target === "app" || graph.nodes.some((node) => node.id === target || node.source?.path === target);
  const roots = path ? inspectGraph(graph, target).map(({ id }) => id) : [];
  return traverseGraph(graph, roots, query);
}

/** Traverses multiple exact roots in one pass. */
export function traverseGraph(graph: Graph, roots: readonly string[], query: GraphQuery = {}): GraphQueryResult {
  const reversing = query.direction === "dependents";
  const start = reversing ? "to" : "from";
  const end = reversing ? "from" : "to";
  const filtered = query.kinds ? new Set(query.kinds) : undefined;
  const adjacency = new Map<string, GraphEdge[]>();
  for (const edge of graph.edges) {
    if (filtered && !filtered.has(edge.kind)) continue;
    const outgoing = adjacency.get(edge[start]) ?? [];
    outgoing.push(edge);
    adjacency.set(edge[start], outgoing);
  }

  const visited = new Set(roots);
  const queue = [...visited];
  const traversed: GraphEdge[] = [];
  for (const id of queue) {
    for (const edge of adjacency.get(id) ?? []) {
      traversed.push(edge);
      const next = edge[end];
      if (visited.has(next)) continue;
      visited.add(next);
      queue.push(next);
    }
  }
  return {
    nodes: graph.nodes.filter((node) => visited.has(node.id)).sort((a, b) => compare(a.id, b.id)),
    edges: traversed.sort((a, b) => compare(edgeKey(a), edgeKey(b))),
  };
}

function edgeKey(edge: GraphEdge): string {
  return `${edge.from}\0${edge.to}\0${edge.kind}\0${edge.certainty}\0${JSON.stringify(edge.evidence)}`;
}

/** Finds upstream verification tests and tests owned by the target feature. */
export function relatedTests(graph: Graph, target: string): GraphNode[] {
  const backward = queryGraph(graph, target, { direction: "dependents", kinds: ["imports", "calls", "verifies", "owns"] });
  const owners = backward.nodes.filter((node) => node.kind === "feature").map(({ id }) => id);
  const owned = traverseGraph(graph, owners, { kinds: ["owns"] }).nodes;
  const tests = new Map([...backward.nodes, ...owned].filter((node) => node.kind === "test").map((test) => [test.id, test]));
  return [...tests.values()].sort((left, right) => compare(left.id, right.id));
}
