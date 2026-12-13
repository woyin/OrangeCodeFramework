import type { Readable, Writable } from 'node:stream';
import { buildContext } from './context.ts';
import { explainDiagnostic } from './explain.ts';
import { inspectGraph, queryGraph, relatedTests } from './graph-query.ts';
import { analyzeImpact, type ImpactResult } from './impact.ts';
import type { DiscoveredFeature } from './manifests.ts';
import { checkArchitecture } from './policy.ts';
import type { Graph, NodeKind, ProjectConfig } from './protocol.ts';
import { scanProject } from './scan.ts';
import { verifyProject, type VerificationReport, type VerificationRequest } from './verify.ts';

const latestProtocolVersion = '2025-06-18';
const supportedProtocolVersions = new Set(['2024-11-05', '2025-03-26', latestProtocolVersion]);
/** Default search kind mirrors the CLI inspect symbol query for identical semantics. */
const defaultSearchKinds: readonly NodeKind[] = ['symbol'];
const allNodeKinds = [
  'acceptance', 'api', 'component', 'composable', 'contract', 'external', 'feature', 'file',
  'operation', 'package', 'permission', 'route', 'rule', 'store', 'symbol', 'test',
] as const satisfies readonly NodeKind[];

export const mcpToolNames = [
  'get_application_map',
  'get_feature_context',
  'search_symbols',
  'get_dependencies',
  'analyze_impact',
  'get_related_tests',
  'get_diagnostics',
  'explain_rule',
  'run_verification',
] as const;

export type McpToolName = (typeof mcpToolNames)[number];

export interface McpToolDefinition {
  name: McpToolName;
  title: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties: false;
  };
}

export interface McpToolResult {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface JsonRpcError {
  code: number;
  message: string;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: JsonRpcError;
}

export interface McpServer {
  readonly tools: readonly McpToolDefinition[];
  /** Handles one JSON-RPC message and returns a response for requests, undefined for notifications. */
  handleMessage(message: unknown): JsonRpcResponse | undefined;
  /** Handles one newline-delimited JSON-RPC message; parse failures return a protocol error. */
  handleLine(line: string): string | undefined;
}

export interface McpServerOptions {
  root: string;
  config: ProjectConfig;
  /** Native verification stays disabled until the owner opts in on the command line. */
  allowVerify?: boolean;
  serverVersion?: string;
  /** Test seam that replaces the pinned verification adapter. */
  verify?: (request: VerificationRequest) => VerificationReport;
  /** Receives diagnostics and progress; the adapter never writes logs to stdout. */
  log?: (message: string) => void;
}

export interface McpStreams {
  input: Readable;
  output: Writable;
}

const parseError = -32700;
const invalidRequest = -32600;
const methodNotFound = -32601;
const invalidParams = -32602;

/** A tool-level failure that becomes an isError result instead of a protocol error. */
export class ToolError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
  }
}

const toolDefinitions: readonly McpToolDefinition[] = [
  {
    name: 'get_application_map',
    title: 'Application map',
    description: 'Lists indexed feature boundaries with their stack and manifest provenance. Equivalent to ocf inspect app.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_feature_context',
    title: 'Feature context',
    description: 'Returns a budget-bounded context packet for a feature, path or symbol. Equivalent to ocf context.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Feature ID, workspace path or symbol' },
        level: { type: 'integer', minimum: 0, maximum: 4, description: 'Context level; defaults to 2' },
        budgetBytes: { type: 'integer', minimum: 1, maximum: 256000, description: 'Serialized byte budget' },
      },
      required: ['target'],
      additionalProperties: false,
    },
  },
  {
    name: 'search_symbols',
    title: 'Search symbols',
    description: 'Finds indexed nodes by exact ID, exact path, then label or symbol keyword. Equivalent to ocf inspect symbol.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Symbol name, node ID or workspace path' },
        kind: { type: 'string', enum: [...allNodeKinds], description: 'Restricts results to one node kind' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum result count; defaults to 50' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_dependencies',
    title: 'Graph dependencies',
    description: 'Traverses indexed edges in one direction and reports their certainty and evidence. Equivalent to ocf graph.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Feature ID, workspace path or node ID' },
        direction: { type: 'string', enum: ['dependencies', 'dependents'], description: 'Traversal direction; defaults to dependencies' },
      },
      required: ['target'],
      additionalProperties: false,
    },
  },
  {
    name: 'analyze_impact',
    title: 'Analyze impact',
    description: 'Compares two Git revisions and reports affected nodes and tests with a fallback reason. Equivalent to ocf impact.',
    inputSchema: {
      type: 'object',
      properties: {
        base: { type: 'string', description: 'Base Git revision' },
        head: { type: 'string', description: 'Head Git revision' },
      },
      required: ['base', 'head'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_related_tests',
    title: 'Related tests',
    description: 'Lists indexed tests that verify the target feature, file or symbol.',
    inputSchema: {
      type: 'object',
      properties: { target: { type: 'string', description: 'Feature ID, workspace path or node ID' } },
      required: ['target'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_diagnostics',
    title: 'Diagnostics',
    description: 'Reports schema, graph and architecture diagnostics with the same result as ocf check.',
    inputSchema: {
      type: 'object',
      properties: {
        severity: { type: 'string', enum: ['error', 'warning', 'info'], description: 'Filters by severity' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'explain_rule',
    title: 'Explain diagnostic code',
    description: 'Explains a stable diagnostic code without loading project source. Equivalent to ocf explain.',
    inputSchema: {
      type: 'object',
      properties: { code: { type: 'string', description: 'Stable OCF diagnostic code' } },
      required: ['code'],
      additionalProperties: false,
    },
  },
  {
    name: 'run_verification',
    title: 'Run verification',
    description: 'Runs the pinned verification adapter for one scope. Disabled until the server starts with --allow-verify.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['full', 'changed', 'feature'], description: 'Verification scope' },
        feature: { type: 'string', description: 'Qualified feature ID for feature scope' },
        base: { type: 'string', description: 'Base Git revision for changed scope; defaults to HEAD~1' },
        head: { type: 'string', description: 'Head Git revision for changed scope; defaults to HEAD' },
      },
      required: ['mode'],
      additionalProperties: false,
    },
  },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isToolName(value: string): value is McpToolName {
  return (mcpToolNames as readonly string[]).includes(value);
}

function messageId(message: Record<string, unknown>): string | number | null | undefined {
  if (!('id' in message)) return undefined;
  const { id } = message;
  return typeof id === 'string' || typeof id === 'number' ? id : null;
}

function requiredText(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || !value.trim()) {
    throw new ToolError('OCF-MCP-INVALID-PARAMS', key + ' must be a non-empty string');
  }
  return value;
}

function optionalText(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) {
    throw new ToolError('OCF-MCP-INVALID-PARAMS', key + ' must be a non-empty string');
  }
  return value;
}

function optionalInteger(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new ToolError('OCF-MCP-INVALID-PARAMS', key + ' must be an integer');
  }
  return value;
}

function oneOf<T extends string>(args: Record<string, unknown>, key: string, values: readonly T[]): T | undefined {
  const value = optionalText(args, key);
  if (value === undefined) return undefined;
  if (!(values as readonly string[]).includes(value)) {
    throw new ToolError('OCF-MCP-INVALID-PARAMS', key + ' must be one of ' + values.join(', '));
  }
  return value as T;
}

/** Builds a read-only MCP server over the same typed services the CLI uses. */
export function createMcpServer(options: McpServerOptions): McpServer {
  const { root, config } = options;
  const allowVerify = options.allowVerify === true;
  const serverVersion = options.serverVersion ?? '0.1.0';
  const log = options.log ?? (() => {});
  const verify = options.verify ?? ((request: VerificationRequest) => verifyProject(root, config, request));

  function scan(): { graph: Graph; features: DiscoveredFeature[]; stale: boolean } {
    return scanProject(root, config);
  }

  function applicationMap(): Record<string, unknown> {
    const { graph, features } = scan();
    return {
      schemaVersion: graph.schemaVersion,
      revision: graph.revision,
      nodes: inspectGraph(graph, 'app'),
      features: features.map(({ id, stack, source }) => ({ id, stack, source })),
    };
  }

  function featureContext(args: Record<string, unknown>): Record<string, unknown> {
    const target = requiredText(args, 'target');
    const { graph, stale } = scan();
    const packet = buildContext(root, graph, {
      target,
      level: optionalInteger(args, 'level'),
      budgetBytes: optionalInteger(args, 'budgetBytes'),
      revision: stale ? '' : undefined,
    });
    return { ...packet };
  }

  function searchSymbols(args: Record<string, unknown>): Record<string, unknown> {
    const query = requiredText(args, 'query');
    const kind = oneOf(args, 'kind', allNodeKinds);
    const limit = optionalInteger(args, 'limit') ?? 50;
    if (limit < 1 || limit > 200) throw new ToolError('OCF-MCP-INVALID-PARAMS', 'limit must be between 1 and 200');
    const { graph } = scan();
    const kinds: readonly string[] = kind === undefined ? defaultSearchKinds : [kind];
    return {
      schemaVersion: graph.schemaVersion,
      revision: graph.revision,
      query,
      nodes: inspectGraph(graph, query).filter((node) => kinds.includes(node.kind)).slice(0, limit),
    };
  }

  function dependencies(args: Record<string, unknown>): Record<string, unknown> {
    const target = requiredText(args, 'target');
    const direction = oneOf(args, 'direction', ['dependencies', 'dependents'] as const) ?? 'dependencies';
    const { graph } = scan();
    return { schemaVersion: graph.schemaVersion, revision: graph.revision, ...queryGraph(graph, target, { direction }) };
  }

  function impact(args: Record<string, unknown>): Record<string, unknown> {
    const base = requiredText(args, 'base');
    const head = requiredText(args, 'head');
    return { ...impactEvidence(base, head) };
  }

  function impactEvidence(base: string, head: string): ImpactResult {
    const { graph, stale } = scan();
    try {
      return { ...analyzeImpact(root, graph, { base, head, stale }) };
    } catch (error) {
      if (error instanceof RangeError) throw error;
      // Git history may be unavailable; verification must then widen its scope.
      return {
        schemaVersion: '1.0', revision: graph.revision, base, head, changes: [], affected: [], tests: [],
        fallbackReason: 'Git impact evidence is unavailable',
      };
    }
  }

  function relatedTestNodes(args: Record<string, unknown>): Record<string, unknown> {
    const target = requiredText(args, 'target');
    const { graph } = scan();
    return { schemaVersion: graph.schemaVersion, revision: graph.revision, target, tests: relatedTests(graph, target) };
  }

  function diagnostics(args: Record<string, unknown>): Record<string, unknown> {
    const severity = oneOf(args, 'severity', ['error', 'warning', 'info'] as const);
    const { graph, features, stale } = scan();
    const all = [...graph.diagnostics, ...checkArchitecture(graph, features)];
    const selected = severity === undefined ? all : all.filter((diagnostic) => diagnostic.severity === severity);
    const failed = stale || all.some((diagnostic) => diagnostic.severity === 'error');
    return {
      schemaVersion: graph.schemaVersion,
      revision: graph.revision,
      status: failed ? 'fail' : 'pass',
      diagnostics: selected,
    };
  }

  function explainRule(args: Record<string, unknown>): Record<string, unknown> {
    const code = requiredText(args, 'code');
    const explanation = explainDiagnostic(code);
    if (!explanation) throw new ToolError('OCF-MCP-UNKNOWN-CODE', 'Unknown diagnostic code: ' + code);
    return { ...explanation };
  }

  function runVerification(args: Record<string, unknown>): Record<string, unknown> {
    if (!allowVerify) {
      throw new ToolError(
        'OCF-MCP-PERMISSION',
        'run_verification is disabled by default. Restart ocf mcp with --allow-verify to permit pinned native verification.',
      );
    }
    const mode = oneOf(args, 'mode', ['full', 'changed', 'feature'] as const);
    if (mode === undefined) throw new ToolError('OCF-MCP-INVALID-PARAMS', 'mode must be one of full, changed, feature');
    const request: VerificationRequest = { mode };
    if (mode === 'feature') request.feature = requiredText(args, 'feature');
    if (mode === 'changed') {
      const base = optionalText(args, 'base') ?? 'HEAD~1';
      const head = optionalText(args, 'head') ?? 'HEAD';
      request.impact = impactEvidence(base, head);
    }
    log('run_verification ' + mode);
    return { ...verify(request) };
  }

  function execute(name: McpToolName, args: Record<string, unknown>): Record<string, unknown> {
    switch (name) {
      case 'get_application_map': return applicationMap();
      case 'get_feature_context': return featureContext(args);
      case 'search_symbols': return searchSymbols(args);
      case 'get_dependencies': return dependencies(args);
      case 'analyze_impact': return impact(args);
      case 'get_related_tests': return relatedTestNodes(args);
      case 'get_diagnostics': return diagnostics(args);
      case 'explain_rule': return explainRule(args);
      case 'run_verification': return runVerification(args);
      default: throw new ToolError('OCF-MCP-INVALID-PARAMS', 'Unknown tool: ' + String(name));
    }
  }

  function callTool(name: McpToolName, args: Record<string, unknown>): McpToolResult {
    try {
      const value = execute(name, args);
      return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
    } catch (error) {
      const failure = error instanceof ToolError
        ? error
        : new ToolError(error instanceof RangeError ? 'OCF-MCP-INVALID-PARAMS' : 'OCF-MCP-EXECUTION', (error as Error).message);
      const payload = { schemaVersion: '1.0', status: 'error', error: { code: failure.code, message: failure.message } };
      return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload, isError: true };
    }
  }

  function initialize(params: Record<string, unknown>): unknown {
    const requested = params.protocolVersion;
    const protocolVersion = typeof requested === 'string' && supportedProtocolVersions.has(requested)
      ? requested
      : latestProtocolVersion;
    return {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'ocf', version: serverVersion },
    };
  }

  function handleMessage(message: unknown): JsonRpcResponse | undefined {
    if (!isRecord(message)) {
      return { jsonrpc: '2.0', id: null, error: { code: invalidRequest, message: 'Invalid JSON-RPC request' } };
    }
    const id = messageId(message);
    const { method } = message;
    if (message.jsonrpc !== '2.0' || typeof method !== 'string' || !method) {
      return id === undefined ? undefined : { jsonrpc: '2.0', id, error: { code: invalidRequest, message: 'Invalid JSON-RPC request' } };
    }
    const notification = id === undefined;
    const params = isRecord(message.params) ? message.params : {};
    switch (method) {
      case 'initialize':
        return notification ? undefined : { jsonrpc: '2.0', id, result: initialize(params) };
      case 'ping':
        return notification ? undefined : { jsonrpc: '2.0', id, result: {} };
      case 'tools/list':
        return notification ? undefined : { jsonrpc: '2.0', id, result: { tools: toolDefinitions } };
      case 'tools/call': {
        if (notification) return undefined;
        if (typeof params.name !== 'string' || !isToolName(params.name)) {
          return { jsonrpc: '2.0', id, error: { code: invalidParams, message: 'Unknown tool: ' + String(params.name) } };
        }
        const args = isRecord(params.arguments) ? params.arguments : {};
        log('tools/call ' + params.name);
        return { jsonrpc: '2.0', id, result: callTool(params.name, args) };
      }
      default:
        if (notification || method.startsWith('notifications/')) return undefined;
        return { jsonrpc: '2.0', id, error: { code: methodNotFound, message: 'Unknown method: ' + method } };
    }
  }

  function handleLine(line: string): string | undefined {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: parseError, message: 'Malformed JSON-RPC message' } });
    }
    const response = handleMessage(message);
    return response === undefined ? undefined : JSON.stringify(response);
  }

  return { tools: toolDefinitions, handleMessage, handleLine };
}

/** Reads newline-delimited JSON-RPC requests from stdin and writes only responses to stdout. */
export async function serveStdio(server: McpServer, streams: McpStreams): Promise<void> {
  streams.input.setEncoding('utf8');
  let buffer = '';
  const dispatch = (line: string): void => {
    if (!line.trim()) return;
    const response = server.handleLine(line);
    if (response !== undefined) streams.output.write(response + '\n');
  };
  for await (const chunk of streams.input) {
    buffer += String(chunk);
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      dispatch(buffer.slice(0, newline).replace(/\r$/u, ''));
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');
    }
  }
  dispatch(buffer.replace(/\r$/u, ''));
}
