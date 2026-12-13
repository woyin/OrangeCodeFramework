import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { workspace } from './workspace.mjs';

const cli = fileURLToPath(new URL('../ocf.mjs', import.meta.url));

function run(cwd, args, options = {}) {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', timeout: 20_000, ...options });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

function project(t, prefix = 'cli-edges-project-') {
  const parent = workspace(t, prefix);
  const initialized = run(parent, ['init', '--stack', 'view', '--dir', 'starter']);
  assert.equal(initialized.status, 0, initialized.stderr);
  return join(parent, 'starter');
}

function errorReport(result, status) {
  assert.equal(result.status, status, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(result.stderr, '');
  assert.equal(report.schemaVersion, '1.0');
  assert.equal(report.status, 'error');
  assert.match(report.error.message, /\S/u);
  return report.error.message;
}

test('explain prints human output and rejects malformed invocations', () => {
  const human = run(process.cwd(), ['explain', 'OCF-ARCH-UNDECLARED-DEPENDENCY']);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /^OCF-ARCH-UNDECLARED-DEPENDENCY\nA feature has a source dependency missing from its manifest\.\nDeclare the dependency or remove the cross-feature reference\.\n$/u);
  assert.equal(human.stderr, '');

  const unknown = run(process.cwd(), ['explain', 'OCF-NOT-A-CODE']);
  assert.equal(unknown.status, 1, unknown.stdout);
  assert.equal(unknown.stdout, '');
  assert.equal(unknown.stderr.trim(), 'Unknown diagnostic code: OCF-NOT-A-CODE');

  const ambiguous = run(process.cwd(), ['explain', 'OCF-SCHEMA-JSON', 'OCF-SCHEMA-STACK']);
  assert.equal(ambiguous.status, 2, ambiguous.stdout);
  assert.equal(ambiguous.stdout, '');
  assert.equal(ambiguous.stderr.trim(), 'Expected one diagnostic code');

  const malformed = run(process.cwd(), ['explain', 'OCF-SCHEMA-JSON', '--json=maybe']);
  assert.equal(malformed.status, 2, malformed.stdout);
  assert.equal(malformed.stdout, '');
  assert.match(malformed.stderr, /--json/u);
});

test('verify rejects duplicate and dependent options before reading the project', (t) => {
  const cwd = workspace(t, 'cli-edges-verify-options-');
  assert.match(errorReport(run(cwd, ['verify', '--full', '--full', '--json']), 2), /Duplicate verify option/u);
  assert.match(errorReport(run(cwd, ['verify', '--full', '--base', 'HEAD', '--json']), 2), /--base and --head require --changed/u);
  assert.match(errorReport(run(cwd, ['verify', '--feature', 'view:articles', '--head', 'HEAD', '--json']), 2), /--base and --head require --changed/u);
});

test('verify reports an unknown feature and a missing configuration without JSON mode', (t) => {
  const cwd = project(t, 'cli-edges-verify-feature-');
  assert.match(errorReport(run(cwd, ['verify', '--feature', 'view:absent', '--json']), 2), /Unknown qualified feature ID/u);

  const empty = workspace(t, 'cli-edges-verify-empty-');
  const human = run(empty, ['verify', '--full']);
  assert.equal(human.status, 2, human.stdout);
  assert.equal(human.stdout, '');
  assert.match(human.stderr, /ocf\.config\.json/u);
});

test('verify exits with an incomplete status when native evidence is unavailable', (t) => {
  const cwd = project(t, 'cli-edges-verify-incomplete-');
  const result = run(cwd, ['verify', '--feature', 'view:articles', '--json'], { env: { ...process.env, PATH: '' } });
  assert.equal(result.status, 3, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.status, 'not-run');
  assert.equal(report.checks[0].status, 'pass');
  assert.ok(report.checks.slice(1).every(({ status }) => status === 'not-run'));
});

test('verify --changed falls back to full checks when Git evidence is unavailable', (t) => {
  const cwd = project(t, 'cli-edges-verify-changed-');
  const options = { env: { ...process.env, PATH: '' } };
  const invalid = run(cwd, ['verify', '--changed', '--base=--all', '--json'], options);
  assert.equal(errorReport(invalid, 2), 'Invalid Git ref');
  assert.equal(existsSync(join(cwd, '.ocf/verify')), false);

  const result = run(cwd, ['verify', '--changed'], options);
  assert.equal(result.status, 3, result.stderr || result.stdout);
  assert.equal(result.stderr, '');
  const report = JSON.parse(result.stdout);
  assert.equal(report.status, 'not-run');
  assert.equal(report.fallbackReason, 'Git impact evidence is unavailable');
  const architecture = report.checks.find(({ id }) => id === 'project.architecture');
  const coverage = report.checks.find(({ id }) => id === 'view.coverage');
  assert.equal(architecture?.status, 'pass');
  assert.equal(coverage?.status, 'not-run');
  assert.match(coverage.reason, /\S/u);
  assert.match(coverage.reportPath, /^\.ocf\/verify\/session-[^/]+\/view\.coverage\.json$/u);
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, coverage.reportPath), 'utf8')), coverage);
});

test('verify fails explicitly when a regular file blocks its receipt directory', (t) => {
  const cwd = project(t, 'cli-edges-verify-receipts-');
  const blocker = join(cwd, '.ocf');
  writeFileSync(blocker, 'keep me');
  const result = run(cwd, ['verify', '--full', '--json']);
  assert.equal(errorReport(result, 3), 'Expected a directory: .ocf/verify/session');
  assert.equal(readFileSync(blocker, 'utf8'), 'keep me');
});

test('mcp rejects positional arguments and values on the verification switch', (t) => {
  const cwd = workspace(t, 'cli-edges-mcp-');
  for (const [argument, message] of [
    ['extra', /Unexpected argument 'extra'/u],
    ['--allow-verify=false', /Option '--allow-verify' does not take an argument/u],
  ]) {
    const result = run(cwd, ['mcp', argument], { input: '' });
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, message);
  }
});

test('metrics report an error status when project evidence cannot be read', (t) => {
  if (process.platform === 'win32') {
    t.skip('Requires POSIX file permissions');
    return;
  }
  const cwd = project(t, 'cli-edges-metrics-');
  const openapi = join(cwd, 'api/openapi.json');
  chmodSync(openapi, 0o000);
  try {
    accessSync(openapi, constants.R_OK);
    t.skip('The current user can read a mode-000 file');
    return;
  } catch (error) {
    assert.equal(error.code, 'EACCES');
  }

  assert.match(errorReport(run(cwd, ['metrics', '--json']), 3), /openapi\.json/u);
  const human = run(cwd, ['metrics']);
  assert.equal(human.status, 3, human.stdout);
  assert.equal(human.stdout, '');
  assert.match(human.stderr, /openapi\.json/u);
});

test('native commands require an explicit supported stack before touching project files', (t) => {
  const cwd = workspace(t, 'cli-edges-native-stack-');
  for (const args of [['build'], ['dev'], ['build', '--stack', 'other']]) {
    const result = run(cwd, args);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Select --stack view, serve or full/u);
  }

  const duplicate = run(cwd, ['build', '--stack', 'view', '--stack', 'serve']);
  assert.equal(duplicate.status, 2, duplicate.stderr);
  assert.equal(duplicate.stdout, '');
  assert.equal(duplicate.stderr.trim(), 'Duplicate option: --stack');
});

test('full dev validates OCF_ADDR before compiling the backend', (t) => {
  const root = workspace(t, 'cli-edges-native-address-');
  const put = (relative, content) => {
    const path = join(root, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };
  put('api/openapi.json', '{}');
  put('frontend/node_modules/vite/bin/vite.js', 'process.exit(0);');
  mkdirSync(join(root, 'backend'), { recursive: true });
  put('ocf.config.json', JSON.stringify({ schemaVersion: '1.0', stack: 'full', openapi: 'api/openapi.json', frontend: 'frontend', backend: 'backend' }));

  for (const [address, message] of [
    ['127.0.0.1', /fixed port from 1 to 65535/u],
    ['127.0.0.1:0', /fixed port from 1 to 65535/u],
    ['127.0.0.1:70000', /fixed port from 1 to 65535/u],
    ['not-local.test:8080', /local OCF_ADDR host/u],
  ]) {
    const result = run(root, ['dev', '--stack', 'full'], {
      env: { ...process.env, PATH: '', OCF_ADDR: address },
    });
    assert.equal(result.status, 2, `${address}: ${result.stderr}`);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, message);
  }
  assert.equal(existsSync(join(root, '.ocf')), false);
});
