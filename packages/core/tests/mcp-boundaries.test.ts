import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createMcpServer, type McpServer, type McpToolResult } from '../src/mcp.ts';
import type { ProjectConfig } from '../src/protocol.ts';
import type { VerificationReport, VerificationRequest } from '../src/verify.ts';

const templates = new URL('../../create-ocf/templates/', import.meta.url);
const temporary = fileURLToPath(new URL('../../../.ocf/core-boundaries-check/', import.meta.url));
const config: ProjectConfig = { schemaVersion: '1.0', stack: 'view', openapi: 'api/openapi.json', frontend: 'frontend' };
const manifest = 'frontend/src/features/articles/feature.json';
const report: VerificationReport = {
  schemaVersion: '1.0', revision: 'sha256:' + 'e'.repeat(64), status: 'not-run', checks: [], diagnostics: [],
};

function workspace(t: TestContext): string {
  mkdirSync(temporary, { recursive: true });
  const root = mkdtempSync(resolve(temporary, 'mcp-edge-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(new URL('common/api/', templates), resolve(root, 'api'), { recursive: true });
  cpSync(new URL('view/', templates), resolve(root, 'frontend'), {
    recursive: true, filter: (path) => !/(?:node_modules|coverage|dist)$/u.test(path),
  });
  return root;
}

function call(server: McpServer, name: string, args: Record<string, unknown> = {}): McpToolResult {
  const response = server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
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
  return (JSON.parse(result.content[0]!.text) as { error: { code: string; message: string } }).error;
}

test('blank and non-integer arguments are refused before any tool work starts', (t) => {
  const requests: VerificationRequest[] = [];
  const server = createMcpServer({
    root: workspace(t), config, allowVerify: true,
    verify: (request) => { requests.push(request); return report; },
  });

  const blankMode = failure(call(server, 'run_verification', { mode: '   ' }));
  assert.equal(blankMode.code, 'OCF-MCP-INVALID-PARAMS');
  assert.match(blankMode.message, /^mode must be a non-empty string$/u);
  const blankBase = failure(call(server, 'run_verification', { mode: 'changed', base: '  ' }));
  assert.equal(blankBase.code, 'OCF-MCP-INVALID-PARAMS');
  assert.match(blankBase.message, /^base must be a non-empty string$/u);
  const fractionalLevel = failure(call(server, 'get_feature_context', { target: 'view:articles', level: 1.5 }));
  assert.equal(fractionalLevel.code, 'OCF-MCP-INVALID-PARAMS');
  assert.match(fractionalLevel.message, /^level must be an integer$/u);
  assert.equal(failure(call(server, 'get_feature_context', { target: 'view:articles', budgetBytes: '5' })).code, 'OCF-MCP-INVALID-PARAMS');
  assert.deepEqual(requests, []);
});

test('search limits stay inside the documented window and honour an explicit kind', (t) => {
  const server = createMcpServer({ root: workspace(t), config });

  for (const limit of [0, 201]) {
    const error = failure(call(server, 'search_symbols', { query: 'articles', limit }));
    assert.equal(error.code, 'OCF-MCP-INVALID-PARAMS');
    assert.equal(error.message, 'limit must be between 1 and 200');
  }
  const defaults = payload(call(server, 'search_symbols', { query: 'articles' }));
  const symbols = defaults.nodes as Array<{ kind: string }>;
  assert.ok(symbols.length > 0);
  assert.ok(symbols.every(({ kind }) => kind === 'symbol'));
  const routes = payload(call(server, 'search_symbols', { query: 'articles', kind: 'route', limit: 1 }));
  assert.deepEqual((routes.nodes as Array<{ kind: string }>).map(({ kind }) => kind), ['route']);
});

test('impact analysis degrades to an explicit fallback when Git cannot resolve the range', (t) => {
  const server = createMcpServer({ root: workspace(t), config });
  const impact = payload(call(server, 'analyze_impact', { base: 'nope', head: 'also-nope' }));
  assert.equal(impact.schemaVersion, '1.0');
  assert.equal(impact.base, 'nope');
  assert.equal(impact.head, 'also-nope');
  assert.deepEqual(impact.changes, []);
  assert.deepEqual(impact.affected, []);
  assert.deepEqual(impact.tests, []);
  assert.equal(impact.fallbackReason, 'Git impact evidence is unavailable');
  assert.match(String(impact.revision), /^sha256:[a-f0-9]{64}$/u);
  assert.deepEqual(failure(call(server, 'analyze_impact', { base: 'invalid ref', head: 'HEAD' })), {
    code: 'OCF-MCP-INVALID-PARAMS', message: 'Invalid Git ref',
  });
});

test('diagnostics reports a failing project and keeps severity filters exact', (t) => {
  const root = workspace(t);
  const server = createMcpServer({ root, config });
  const healthy = payload(call(server, 'get_diagnostics'));
  assert.ok((healthy.diagnostics as Array<{ severity: string }>).every(({ severity }) => severity !== 'error'));
  assert.equal(healthy.status, 'pass');
  writeFileSync(resolve(root, manifest), '{}');
  const failing = payload(call(server, 'get_diagnostics'));
  assert.equal(failing.status, 'fail');
  assert.ok((failing.diagnostics as Array<{ severity: string }>).some(({ severity }) => severity === 'error'));
  const warnings = payload(call(server, 'get_diagnostics', { severity: 'warning' }));
  assert.equal(warnings.status, 'fail');
  assert.deepEqual(warnings.diagnostics, (failing.diagnostics as Array<{ severity: string }>)
    .filter(({ severity }) => severity === 'warning'));
});

test('changed verification defaults to the previous commit and maps adapter failures', (t) => {
  const root = workspace(t);
  // Keep Git from discovering the enclosing checkout and its unrelated history.
  const ceiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = dirname(root);
  t.after(() => {
    if (ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = ceiling;
  });
  const requests: VerificationRequest[] = [];
  const server = createMcpServer({
    root, config, allowVerify: true,
    verify: (request) => { requests.push(request); return report; },
  });
  assert.deepEqual(payload(call(server, 'run_verification', { mode: 'changed' })), report);
  const impact = requests[0]?.impact;
  assert.equal(impact?.base, 'HEAD~1');
  assert.equal(impact?.head, 'HEAD');
  assert.equal(impact?.fallbackReason, 'Git impact evidence is unavailable');
  assert.equal(requests.length, 1);

  const invalid = createMcpServer({
    root: workspace(t), config, allowVerify: true,
    verify: () => { throw new RangeError('Unknown qualified feature ID'); },
  });
  assert.equal(failure(call(invalid, 'run_verification', { mode: 'full' })).code, 'OCF-MCP-INVALID-PARAMS');

  const broken = createMcpServer({
    root: workspace(t), config, allowVerify: true,
    verify: () => { throw new TypeError('adapter exploded'); },
  });
  const execution = failure(call(broken, 'run_verification', { mode: 'full' }));
  assert.equal(execution.code, 'OCF-MCP-EXECUTION');
  assert.equal(execution.message, 'adapter exploded');
});

test('JSON-RPC notifications are handled without producing a response', (t) => {
  const server = createMcpServer({ root: workspace(t), config });
  assert.equal(server.handleMessage({ jsonrpc: '2.0', method: 'initialize', params: {} }), undefined);
  assert.equal(server.handleMessage({ jsonrpc: '2.0', method: 'ping' }), undefined);
  assert.equal(server.handleMessage({ jsonrpc: '2.0', method: 'tools/list' }), undefined);
  assert.equal(server.handleMessage({
    jsonrpc: '2.0', method: 'tools/call', params: { name: 'get_application_map', arguments: {} },
  }), undefined);
  assert.deepEqual(
    server.handleMessage({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'get_application_map' } })?.result
      ? { responded: true } : { responded: false },
    { responded: true },
  );
});
