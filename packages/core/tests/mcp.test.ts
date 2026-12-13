import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildContext } from '../src/context.ts';
import { explainDiagnostic } from '../src/explain.ts';
import { inspectGraph, queryGraph, relatedTests } from '../src/graph-query.ts';
import { createMcpServer, mcpToolNames, serveStdio, type McpServer, type McpToolResult } from '../src/mcp.ts';
import { checkArchitecture } from '../src/policy.ts';
import type { ProjectConfig } from '../src/protocol.ts';
import { scanProject } from '../src/scan.ts';
import type { VerificationReport, VerificationRequest } from '../src/verify.ts';

const templates = new URL('../../create-ocf/templates/', import.meta.url);
const temporary = fileURLToPath(new URL('../../../.ocf/', import.meta.url));
const config: ProjectConfig = { schemaVersion: '1.0', stack: 'view', openapi: 'api/openapi.json', frontend: 'frontend' };
const manifest = 'frontend/src/features/articles/feature.json';

function workspace(t: { after: (cleanup: () => void) => void }): string {
  mkdirSync(temporary, { recursive: true });
  const root = mkdtempSync(resolve(temporary, 'm5-mcp-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(new URL('common/api/', templates), resolve(root, 'api'), { recursive: true });
  cpSync(new URL('view/', templates), resolve(root, 'frontend'), {
    recursive: true, filter: (path) => !/(?:node_modules|coverage|dist)$/u.test(path),
  });
  return root;
}

function call(server: McpServer, id: number, name: string, args: Record<string, unknown> = {}): McpToolResult {
  const response = server.handleMessage({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  assert.ok(response);
  assert.equal(response.error, undefined);
  return response.result as McpToolResult;
}

function payload(result: McpToolResult): Record<string, unknown> {
  assert.equal(result.isError, undefined, result.content[0]?.text);
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
}

function failure(result: McpToolResult): { code: string; message: string } {
  assert.equal(result.isError, true);
  const parsed = JSON.parse(result.content[0]!.text) as { error: { code: string; message: string } };
  return parsed.error;
}

test('initialize and tools/list describe the nine read-only tools in a stable order', (t) => {
  const server = createMcpServer({ root: workspace(t), config });
  assert.deepEqual(
    server.handleMessage({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    }),
    {
      jsonrpc: '2.0', id: 1,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'ocf', version: '0.1.0' },
      },
    },
  );
  assert.equal(server.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), undefined);
  assert.deepEqual(server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'ping' }), { jsonrpc: '2.0', id: 2, result: {} });

  const listed = server.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  const tools = (listed?.result as { tools: Array<Record<string, unknown>> }).tools;
  assert.deepEqual(tools.map(({ name }) => name), [...mcpToolNames]);
  assert.equal(tools.length, 9);
  assert.ok(tools.every((tool) => (tool.inputSchema as { type: string }).type === 'object'));
  assert.match(JSON.stringify(tools), /run_verification requires --allow-verify|--allow-verify/u);

  const fallback = server.handleMessage({ jsonrpc: '2.0', id: 4, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
  assert.equal((fallback?.result as { protocolVersion: string }).protocolVersion, '2025-06-18');
});

test('MCP tools return the same semantic results as the CLI services', (t) => {
  const root = workspace(t);
  const server = createMcpServer({ root, config });
  const { graph, features } = scanProject(root, config);

  const map = payload(call(server, 1, 'get_application_map'));
  assert.equal(map.revision, graph.revision);
  assert.deepEqual(map.nodes, inspectGraph(graph, 'app'));
  assert.deepEqual(map.features, features.map(({ id, stack, source }) => ({ id, stack, source })));

  const context = payload(call(server, 2, 'get_feature_context', { target: 'view:articles', level: 2, budgetBytes: 4096 }));
  assert.deepEqual(context, { ...buildContext(root, graph, { target: 'view:articles', level: 2, budgetBytes: 4096 }) });

  const dependencies = payload(call(server, 3, 'get_dependencies', { target: 'view:articles' }));
  assert.deepEqual(dependencies, {
    schemaVersion: '1.0',
    revision: graph.revision,
    ...queryGraph(graph, 'view:articles', { direction: 'dependencies' }),
  });

  const tests = payload(call(server, 4, 'get_related_tests', { target: 'view:articles' }));
  assert.deepEqual(tests.tests, relatedTests(graph, 'view:articles'));
  assert.ok((tests.tests as Array<{ kind: string }>).every(({ kind }) => kind === 'test'));

  const diagnostics = payload(call(server, 5, 'get_diagnostics'));
  assert.deepEqual(diagnostics.diagnostics, [...graph.diagnostics, ...checkArchitecture(graph, features)]);
  assert.equal(diagnostics.status, 'pass');
  assert.deepEqual(payload(call(server, 6, 'get_diagnostics', { severity: 'error' })).diagnostics, []);

  const symbols = payload(call(server, 7, 'search_symbols', { query: 'listArticles' }));
  assert.ok((symbols.nodes as Array<{ source?: { symbol?: string } }>).some((node) => node.source?.symbol === 'listArticles'));

  assert.deepEqual(
    payload(call(server, 8, 'explain_rule', { code: 'OCF-ARCH-UNDECLARED-DEPENDENCY' })),
    { ...explainDiagnostic('OCF-ARCH-UNDECLARED-DEPENDENCY') },
  );
});

test('run_verification refuses by default without invoking the verification adapter', (t) => {
  const root = workspace(t);
  const requests: VerificationRequest[] = [];
  const server = createMcpServer({
    root, config,
    verify: () => {
      requests.push({ mode: 'full' });
      throw new Error('Verification must not run without permission');
    },
  });
  const error = failure(call(server, 1, 'run_verification', { mode: 'full' }));
  assert.equal(error.code, 'OCF-MCP-PERMISSION');
  assert.match(error.message, /--allow-verify/u);
  assert.deepEqual(requests, []);
});

test('run_verification accepts only pinned modes when permission is granted', (t) => {
  const root = workspace(t);
  const requests: VerificationRequest[] = [];
  const report: VerificationReport = {
    schemaVersion: '1.0', revision: 'sha256:' + 'd'.repeat(64), status: 'not-run', checks: [], diagnostics: [],
  };
  const server = createMcpServer({
    root, config, allowVerify: true,
    verify: (request) => {
      requests.push(request);
      return report;
    },
  });

  assert.deepEqual(payload(call(server, 1, 'run_verification', { mode: 'feature', feature: 'view:articles' })), { ...report });
  assert.deepEqual(requests[0], { mode: 'feature', feature: 'view:articles' });

  const changed = payload(call(server, 2, 'run_verification', { mode: 'changed', base: 'HEAD~1', head: 'HEAD' }));
  assert.deepEqual(changed, { ...report });
  assert.equal(requests[1]?.mode, 'changed');
  assert.equal((requests[1]?.impact as { schemaVersion: string }).schemaVersion, '1.0');

  const invalidMode = failure(call(server, 3, 'run_verification', { mode: 'shell' }));
  assert.equal(invalidMode.code, 'OCF-MCP-INVALID-PARAMS');
  assert.equal(failure(call(server, 4, 'run_verification', { mode: 'feature' })).code, 'OCF-MCP-INVALID-PARAMS');
  assert.equal(requests.length, 2);
});

test('run_verification reports the real pinned verification result for a failing project', (t) => {
  const root = workspace(t);
  writeFileSync(resolve(root, manifest), '{}');
  const server = createMcpServer({ root, config, allowVerify: true });
  const report = payload(call(server, 1, 'run_verification', { mode: 'full' })) as unknown as VerificationReport;
  assert.equal(report.schemaVersion, '1.0');
  assert.equal(report.status, 'fail');
  assert.equal(report.checks[0]?.id, 'project.architecture');
  assert.equal(report.checks[0]?.status, 'fail');
  assert.ok(report.checks.slice(1).every(({ status, reason }) => status === 'not-run' && reason !== undefined));
  assert.ok(report.diagnostics.some(({ severity }) => severity === 'error'));
});

test('the server reports protocol errors without breaking the request stream', (t) => {
  const server = createMcpServer({ root: workspace(t), config });
  assert.deepEqual(JSON.parse(server.handleLine('not json')!), {
    jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Malformed JSON-RPC message' },
  });
  assert.deepEqual(server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'unknown' }), {
    jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'Unknown method: unknown' },
  });
  assert.deepEqual(server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'shell' } }), {
    jsonrpc: '2.0', id: 2, error: { code: -32602, message: 'Unknown tool: shell' },
  });
  assert.deepEqual(server.handleMessage([]), {
    jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC request' },
  });
  assert.equal(server.handleMessage({ jsonrpc: '2.0' }), undefined);
  assert.equal(server.handleMessage({ id: 3, method: 'tools/list' })?.error?.code, -32600);
  assert.equal(server.handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled' }), undefined);

  const missingTarget = failure(call(server, 4, 'get_feature_context', {}));
  assert.equal(missingTarget.code, 'OCF-MCP-INVALID-PARAMS');
  assert.match(missingTarget.message, /target/u);
  assert.equal(failure(call(server, 5, 'get_feature_context', { target: 'view:articles', budgetBytes: 1 })).code, 'OCF-MCP-INVALID-PARAMS');
  assert.equal(failure(call(server, 6, 'get_dependencies', { target: 'view:articles', direction: 'outgoing' })).code, 'OCF-MCP-INVALID-PARAMS');
  assert.equal(failure(call(server, 7, 'explain_rule', { code: 'OCF-UNKNOWN-CODE' })).code, 'OCF-MCP-UNKNOWN-CODE');
});

test('the STDIO adapter writes one JSON-RPC response per request and nothing else', async (t) => {
  const server = createMcpServer({ root: workspace(t), config });
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks: string[] = [];
  output.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));
  const serving = serveStdio(server, { input, output });
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
  input.write('\n');
  input.write('{broken\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\r\n');
  input.end();
  await serving;

  const lines = chunks.join('').split('\n').filter(Boolean);
  assert.equal(lines.length, 3);
  const messages = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.ok(messages.every((message) => message.jsonrpc === '2.0'));
  assert.deepEqual(messages.map((message) => message.id), [1, null, 2]);
});
