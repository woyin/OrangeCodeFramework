import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { scanProject } from '../src/scan.ts';
import { verifyProject } from '../src/verify.ts';

const config = { schemaVersion: '1.0', stack: 'view', openapi: 'api/openapi.json', frontend: 'frontend' } as const;

function workspace(t: { after(cleanup: () => void): void }) {
  const parent = fileURLToPath(new URL('../../../.ocf/', import.meta.url));
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, 'verify-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'api'));
  mkdirSync(join(root, 'frontend'));
  writeFileSync(join(root, 'api/openapi.json'), JSON.stringify({ openapi: '3.1.0', info: { title: 'Fixture', version: '1' }, paths: {} }));
  return root;
}

function nativeTools(root: string, status = 0): string {
  const bin = join(root, 'tools');
  mkdirSync(bin);
  writeFileSync(join(bin, 'corepack'), `#!/bin/sh
printf '%s\\n' "$*" >> ./native-argv
printf '%s\\n' 'verify-test-secret'
exit ${status}
`, { mode: 0o755 });
  mkdirSync(join(root, 'frontend/node_modules/.bin'), { recursive: true });
  for (const name of ['prettier', 'eslint', 'vue-tsc', 'openapi-typescript', 'vitest', 'vite', 'playwright']) {
    writeFileSync(join(root, 'frontend/node_modules/.bin', name), '');
  }
  writeFileSync(join(root, 'frontend/pnpm-lock.yaml'), 'lockfileVersion: "9.0"\n');
  writeFileSync(join(root, 'frontend/package.json'), JSON.stringify({ scripts: { test: 'touch unsafe-script' } }));
  return bin;
}

function withPath(t: { after(cleanup: () => void): void }, path: string) {
  const previous = process.env.PATH;
  process.env.PATH = path;
  t.after(() => {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  });
}

test('full verification records prerequisite failures and emits a valid evidence envelope', (t) => {
  const root = workspace(t);
  const report = verifyProject(root, config, { mode: 'full' });
  assert.equal(report.status, 'not-run');
  assert.ok(report.checks.some(({ id, status, reason }) =>
    id === 'view.coverage' && status === 'not-run' && reason?.includes('pnpm')));
  const schema = (name: string) => JSON.parse(readFileSync(new URL(`../../../contracts/${name}.schema.json`, import.meta.url), 'utf8'));
  const ajv = new Ajv2020();
  ajv.addSchema(schema('diagnostic'), 'diagnostic.schema.json');
  const validate = ajv.compile(schema('verification'));
  assert.equal(validate(report), true, JSON.stringify(validate.errors));
});

test('runs fixed argv, records exit receipts, and never executes package scripts or includes subprocess output', (t) => {
  const root = workspace(t);
  withPath(t, nativeTools(root));
  const report = verifyProject(root, config, { mode: 'full' });
  const argv = readFileSync(join(root, 'frontend/native-argv'), 'utf8');
  assert.match(argv, /pnpm@10\.32\.1 exec vue-tsc --noEmit/);
  assert.doesNotMatch(argv, /pnpm.*run test/);
  assert.equal(existsSync(join(root, 'frontend/unsafe-script')), false);
  const passed = report.checks.find(({ id }) => id === 'view.typecheck');
  assert.equal(passed?.status, 'pass');
  assert.equal(passed.exitCode, 0);
  assert.ok(passed.reportPath);
  const receipt = readFileSync(join(root, passed.reportPath), 'utf8');
  assert.doesNotMatch(receipt + JSON.stringify(report), /verify-test-secret/);
});

test('records a native test failure and blocks dependent build checks', (t) => {
  const root = workspace(t);
  withPath(t, nativeTools(root, 23));
  const report = verifyProject(root, config, { mode: 'full' });
  assert.equal(report.status, 'fail');
  assert.ok(report.checks.some(({ status, exitCode }) => status === 'fail' && exitCode === 23));
  assert.ok(report.checks.some(({ id, status, reason }) =>
    id === 'view.build' && status === 'not-run' && reason?.includes('dependency')));
});

test('changed verification preserves the conservative fallback reason', (t) => {
  const root = workspace(t);
  const report = verifyProject(root, config, {
    mode: 'changed',
    impact: { schemaVersion: '1.0', revision: 'sha256:base', base: 'a', head: 'b',
      changes: [], affected: [], tests: [], fallbackReason: 'Graph snapshot is stale' },
  });
  assert.equal(report.fallbackReason, 'Graph snapshot is stale');
  assert.ok(report.checks.some(({ id }) => id === 'view.e2e'));
});

test('configuration path escape fails before any native tool is run', (t) => {
  const root = workspace(t);
  symlinkSync(join(root, 'frontend'), join(root, 'outside'), 'junction');
  assert.throws(() => verifyProject(root, { ...config, frontend: 'outside' }, { mode: 'full' }), /symlink/);
  assert.equal(existsSync(join(root, 'frontend/native-argv')), false);
});

test('feature scope runs only indexed verification tests and rejects unknown features', (t) => {
  const root = workspace(t);
  withPath(t, nativeTools(root));
  const directory = join(root, 'frontend/src/features/articles');
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'index.ts'), 'export const value = true;\n');
  writeFileSync(join(directory, 'read.test.ts'), 'export const testValue = true;\n');
  writeFileSync(join(directory, 'feature.json'), JSON.stringify({
    schemaVersion: '1.1', id: 'articles', name: 'Articles', stack: 'view', description: 'List articles.',
    entrypoint: 'index.ts', dependencies: [], operations: [], rules: [],
    acceptance: [{ id: 'OV-01', description: 'Read articles', tests: ['read.test.ts'] }],
  }));
  const result = verifyProject(root, config, { mode: 'feature', feature: 'view:articles' });
  assert.equal(result.status, 'pass');
  assert.equal(result.fallbackReason, undefined);
  assert.deepEqual(result.checks.map(({ id }) => id), ['project.architecture', 'view.affected']);
  assert.deepEqual(result.checks[1]?.command.slice(-2), ['--', 'src/features/articles/read.test.ts']);
  assert.throws(() => verifyProject(root, config, { mode: 'feature', feature: 'view:missing' }), /Unknown qualified feature/);
  const { graph } = scanProject(root, config);
  const changed = verifyProject(root, config, {
    mode: 'changed',
    impact: { schemaVersion: '1.0', revision: graph.revision, base: 'a', head: 'b', changes: [],
      affected: ['view:articles'], tests: ['file:frontend/src/features/articles/read.test.ts'] },
  });
  assert.equal(changed.status, 'pass');
  assert.deepEqual(changed.checks.map(({ id }) => id), ['project.architecture', 'view.affected']);
  assert.match(verifyProject(root, config, { mode: 'changed' }).fallbackReason ?? '', /missing or stale/);
  writeFileSync(join(directory, 'index.ts'), 'export const read = (name: string) => import(name);\n');
  const unknown = verifyProject(root, config, { mode: 'feature', feature: 'view:articles' });
  assert.match(unknown.fallbackReason ?? '', /unresolved dependencies/);
  assert.ok(unknown.checks.some(({ id }) => id === 'view.e2e'));
});

test('Go coverage excludes the generated file while requiring 90% in each authored package', (t) => {
  const root = workspace(t);
  const go = join(execFileSync('go', ['env', 'GOROOT'], { encoding: 'utf8' }).trim(), 'bin/go');
  mkdirSync(join(root, 'backend/internal/short'), { recursive: true });
  writeFileSync(join(root, 'backend/go.mod'), 'module example.test/coverage\n\ngo 1.27.4\n');
  writeFileSync(join(root, 'backend/main.go'), 'package main\n\nfunc main() {}\n');
  writeFileSync(join(root, 'backend/generated.go'), '// Code generated by test; DO NOT EDIT.\n\npackage main\n');
  writeFileSync(join(root, 'backend/internal/short/logic.go'), 'package short\n\nfunc Authored() {}\n');
  const tools = nativeTools(root);
  const profile = join(root, 'case-profile');
  mkdirSync(join(root, 'backend/tests/integration'), { recursive: true });
  writeFileSync(join(root, 'backend/tests/integration/contract_test.go'), 'package integration\n');
  const docker = join(tools, 'docker');
  writeFileSync(docker, '#!/bin/sh\ncase "$1" in context) echo unix:///var/run/docker.sock;; info) echo 29;; esac\n', { mode: 0o755 });
  writeFileSync(join(tools, 'go'), `#!${process.execPath}
const { execFileSync } = require('node:child_process');
const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
const output = ${JSON.stringify(profile)};
const unit = args.find(arg => arg.startsWith('-test.gocoverdir='));
const data = unit?.slice('-test.gocoverdir='.length) || process.env.OCF_GO_COVERDIR;
if (data && existsSync(output)) {
  writeFileSync(join(data, 'covmeta.fixture'), '');
  writeFileSync(join(data, 'covcounters.fixture'), '');
} else if (args[0] === 'tool' && args[1] === 'covdata') {
  const profile = args.find(arg => arg.startsWith('-o='));
  writeFileSync(profile.slice('-o='.length), readFileSync(output));
} else if (!['test', 'run', 'build', 'vet'].includes(args[0])) {
  execFileSync(${JSON.stringify(go)}, args, { stdio: 'inherit' });
}
`, { mode: 0o755 });
  withPath(t, tools + ':' + process.env.PATH);
  const backend = { schemaVersion: '1.0', stack: 'serve', openapi: 'api/openapi.json', backend: 'backend' } as const;
  function coverage(tested: number) {
    writeFileSync(profile, [
      'mode: atomic',
      'example.test/coverage/main.go:1.1,1.3 100 1',
      'example.test/coverage/generated.go:1.1,1.3 100 0',
      'example.test/coverage/internal/short/logic.go:1.1,1.3 1 1',
      `example.test/coverage/internal/short/logic.go:2.1,2.3 1 ${tested}`,
    ].join('\n'));
    return verifyProject(root, backend, { mode: 'full' }).checks.find(({ id }) => id === 'serve.coverage');
  }
  const failing = coverage(0);
  assert.equal(failing?.status, 'fail');
  assert.equal(failing.exitCode, 0);
  assert.match(failing.reason ?? '', /example\.test\/coverage\/internal\/short Go statement coverage 1\/2 is below 90%/u);
  assert.equal(coverage(1)?.status, 'pass');
  const available = verifyProject(root, backend, { mode: 'full' });
  assert.equal(available.checks.find(({ id }) => id === 'serve.integration')?.status, 'pass');
  rmSync(profile);
  const unavailable = verifyProject(root, backend, { mode: 'full' });
  assert.equal(unavailable.status, 'error');
  assert.match(unavailable.checks.find(({ id }) => id === 'serve.coverage')?.reason ?? '', /coverage data is missing/);

  writeFileSync(docker, '#!/bin/sh\ncase "$1" in context) echo unix:///var/run/docker.sock;; info) exit 1;; esac\n');
  const disconnected = verifyProject(root, backend, { mode: 'full' });
  const integration = disconnected.checks.find(({ id }) => id === 'serve.integration');
  assert.equal(integration?.status, 'not-run');
  assert.match(integration.reason ?? '', /Docker daemon is unavailable/);
});

test('an unavailable executable and an interrupted executable never count as successful checks', (t) => {
  const root = workspace(t);
  const tools = nativeTools(root);
  withPath(t, tools);
  rmSync(join(tools, 'corepack'));
  const missing = verifyProject(root, config, { mode: 'full' });
  assert.equal(missing.status, 'not-run');
  assert.equal(missing.checks.find(({ id }) => id === 'view.typecheck')?.reason, 'ENOENT');

  writeFileSync(join(tools, 'corepack'), '#!/bin/sh\nkill -TERM "$$"\n', { mode: 0o755 });
  const interrupted = verifyProject(root, config, { mode: 'full' });
  assert.equal(interrupted.status, 'error');
  assert.match(interrupted.checks.find(({ id }) => id === 'view.typecheck')?.reason ?? '', /interrupted/);
});
