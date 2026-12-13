import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { workspace } from './workspace.mjs';

const cli = fileURLToPath(new URL('../ocf.mjs', import.meta.url));

function run(cwd, ...args) {
  return spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' });
}

function command(cwd, ...args) {
  const result = run(cwd, ...args);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

function project(t) {
  const parent = workspace(t, 'ocf-mcp-');
  const initialized = run(parent, 'init', '--stack', 'view', '--dir', 'starter');
  assert.equal(initialized.status, 0, initialized.stderr);
  return join(parent, 'starter');
}

/** Minimal STDIO JSON-RPC client that also proves every stdout line is a JSON-RPC message. */
function session(t, cwd, ...args) {
  const child = spawn(process.execPath, [cli, 'mcp', ...args], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  const invalid = [];
  const messages = [];
  let buffer = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        invalid.push(line);
        continue;
      }
      messages.push(message);
      const settle = pending.get(message.id);
      if (settle) {
        pending.delete(message.id);
        settle(message);
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  t.after(() => { if (child.exitCode === null) child.kill(); });

  let nextId = 1;
  const request = (method, params) => new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }) + '\n');
  });
  const notify = (method, params) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) }) + '\n');
  };
  const close = () => new Promise((resolve) => {
    child.on('close', (code) => resolve(code));
    child.stdin.end();
  });
  return { request, notify, close, invalid, messages, stderr: () => stderr };
}

function toolResult(response) {
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  return response.result;
}

function structured(response) {
  const result = toolResult(response);
  assert.equal(result.isError, undefined, result.content[0]?.text);
  return result.structuredContent;
}

test('ocf mcp performs the initialize handshake and lists nine tools', async (t) => {
  const cwd = project(t);
  const client = session(t, cwd);
  const init = await client.request('initialize', {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'ocf-test', version: '1.0.0' },
  });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } });
  assert.equal(init.result.serverInfo.name, 'ocf');

  client.notify('notifications/initialized');
  const listed = await client.request('tools/list');
  assert.deepEqual(listed.result.tools.map(({ name }) => name), [
    'get_application_map',
    'get_feature_context',
    'search_symbols',
    'get_dependencies',
    'analyze_impact',
    'get_related_tests',
    'get_diagnostics',
    'explain_rule',
    'run_verification',
  ]);
  assert.ok(listed.result.tools.every(({ inputSchema }) => inputSchema.type === 'object'));
  assert.ok(client.messages.every(({ jsonrpc }) => jsonrpc === '2.0'));

  assert.equal(await client.close(), 0);
  assert.deepEqual(client.invalid, []);
  assert.match(client.stderr(), /\[ocf mcp\] ready on stdio \(9 tools, verification read-only\)/u);
});

test('MCP tool results match the equivalent CLI queries', async (t) => {
  const cwd = project(t);
  const client = session(t, cwd);
  await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });

  const map = structured(await client.request('tools/call', { name: 'get_application_map', arguments: {} }));
  const inspected = command(cwd, 'inspect', 'app', '--json');
  assert.equal(map.revision, inspected.revision);
  assert.deepEqual(map.nodes, inspected.nodes);

  const context = structured(await client.request('tools/call', {
    name: 'get_feature_context', arguments: { target: 'view:articles', level: 2, budgetBytes: 4096 },
  }));
  assert.deepEqual(context, command(cwd, 'context', 'view:articles', '--level', '2', '--budget-bytes', '4096', '--json'));

  const dependencies = structured(await client.request('tools/call', {
    name: 'get_dependencies', arguments: { target: 'view:articles' },
  }));
  assert.deepEqual(dependencies, command(cwd, 'graph', 'view:articles', '--direction', 'dependencies', '--json'));

  const diagnostics = structured(await client.request('tools/call', { name: 'get_diagnostics', arguments: {} }));
  assert.deepEqual(diagnostics, command(cwd, 'check', '--json'));

  const explanation = structured(await client.request('tools/call', {
    name: 'explain_rule', arguments: { code: 'OCF-ARCH-UNDECLARED-DEPENDENCY' },
  }));
  assert.deepEqual(explanation, command(cwd, 'explain', 'OCF-ARCH-UNDECLARED-DEPENDENCY', '--json'));

  const tests = structured(await client.request('tools/call', { name: 'get_related_tests', arguments: { target: 'view:articles' } }));
  assert.ok(tests.tests.length > 0);
  assert.ok(tests.tests.every(({ kind }) => kind === 'test'));

  const symbols = structured(await client.request('tools/call', { name: 'search_symbols', arguments: { query: 'listArticles' } }));
  assert.ok(symbols.nodes.length > 0);
  assert.deepEqual(
    symbols.nodes.map(({ id }) => id),
    command(cwd, 'inspect', 'symbol', 'listArticles', '--json').nodes.map(({ id }) => id),
  );

  assert.equal(await client.close(), 0);
  assert.deepEqual(client.invalid, []);
});

test('run_verification stays blocked until --allow-verify is passed', async (t) => {
  const cwd = project(t);
  const blocked = session(t, cwd);
  await blocked.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
  const refused = toolResult(await blocked.request('tools/call', { name: 'run_verification', arguments: { mode: 'full' } }));
  assert.equal(refused.isError, true);
  const error = JSON.parse(refused.content[0].text).error;
  assert.equal(error.code, 'OCF-MCP-PERMISSION');
  assert.match(error.message, /--allow-verify/u);
  assert.equal(existsSync(join(cwd, '.ocf/verify')), false, 'read-only mode must not create verification reports');
  assert.equal(await blocked.close(), 0);

  const allowed = session(t, cwd, '--allow-verify');
  await allowed.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
  const report = structured(await allowed.request('tools/call', {
    name: 'run_verification', arguments: { mode: 'feature', feature: 'view:articles' },
  }));
  assert.equal(report.schemaVersion, '1.0');
  assert.notEqual(report.status, 'pass', 'missing native tools must never report a pass');
  assert.equal(report.checks[0].id, 'project.architecture');
  assert.equal(report.checks[0].status, 'pass');
  assert.ok(report.checks.slice(1).some(({ status, reason }) => status === 'not-run' && typeof reason === 'string'));
  assert.equal(existsSync(join(cwd, '.ocf/verify')), true, 'allowed verification must persist receipts');
  assert.equal(await allowed.close(), 0);
  assert.deepEqual(allowed.invalid, []);
  assert.match(allowed.stderr(), /verification allowed/u);
});

test('ocf mcp rejects unknown arguments and a missing configuration', (t) => {
  const cwd = project(t);
  const unknown = run(cwd, 'mcp', '--force');
  assert.equal(unknown.status, 2);
  assert.equal(unknown.stdout, '');
  assert.notEqual(unknown.stderr, '');

  const missing = workspace(t, 'ocf-mcp-empty-');
  const withoutConfig = run(missing, 'mcp');
  assert.equal(withoutConfig.status, 2);
  assert.equal(withoutConfig.stdout, '');
  assert.match(withoutConfig.stderr, /ocf\.config\.json/u);
});
