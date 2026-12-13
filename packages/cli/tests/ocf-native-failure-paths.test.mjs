import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../ocf.mjs', import.meta.url));
const scratch = fileURLToPath(new URL('../../../.ocf/', import.meta.url));
const posix = { skip: process.platform === 'win32' && 'Requires POSIX executable permissions and signals' };

function fixture(t) {
  if (!existsSync(scratch)) mkdirSync(scratch);
  const root = mkdtempSync(join(scratch, 'native-failure-'));
  t.after(() => {
    const directories = [root];
    for (const directory of directories) {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) directories.push(path);
        else unlinkSync(path);
      }
    }
    for (const directory of directories.reverse()) rmdirSync(directory);
  });
  return root;
}

function config(root, stack) {
  mkdirSync(join(root, 'frontend'));
  writeFileSync(join(root, 'openapi.json'), '{"openapi":"3.1.0","paths":{}}');
  writeFileSync(join(root, 'ocf.config.json'), JSON.stringify({
    schemaVersion: '1.0', stack, openapi: 'openapi.json', frontend: 'frontend',
    ...(stack === 'full' && { backend: 'backend' }),
  }));
}

function run(root, args, env = {}) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: root, encoding: 'utf8', timeout: 35_000,
    env: { ...process.env, ...env },
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

async function unusedPort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

function fullDev(t, serverSource, mode) {
  const root = fixture(t);
  config(root, 'full');
  mkdirSync(join(root, 'backend'));
  mkdirSync(join(root, 'bin'));
  const modules = join(root, 'frontend/node_modules');
  mkdirSync(modules);
  mkdirSync(join(modules, 'vite'));
  mkdirSync(join(modules, 'vite/bin'));
  writeFileSync(join(modules, 'vite/bin/vite.js'), 'console.log("Unexpected Vite launch");');
  writeFileSync(join(root, 'bin/go'), '#!/bin/sh\n/bin/cp server-fixture "$5"\n', { mode: 0o755 });
  writeFileSync(join(root, 'backend/server-fixture'), '#!/bin/sh\nexec "$OCF_TEST_NODE" backend.mjs\n', { mode });
  writeFileSync(join(root, 'backend/backend.mjs'), serverSource);
  return root;
}

function dev(root, address) {
  return run(root, ['dev', '--stack', 'full'], {
    PATH: join(root, 'bin'), OCF_ADDR: address, OCF_TEST_NODE: process.execPath,
  });
}

const idleBackend = `
  const idle = setInterval(() => {}, 1000);
  setTimeout(() => process.exit(99), 30_000).unref();
  process.on('SIGTERM', () => {
    clearInterval(idle);
    console.log('Backend stopped');
  });
  console.log('Backend started without listening');
`;

for (const interrupt of [false, true]) {
  const name = interrupt ? 'interrupt while waiting for backend readiness' : 'backend readiness timeout';
  test(`full dev handles ${name} and cleans up`, posix, async (t) => {
    const root = fullDev(t, idleBackend + (interrupt ? "process.kill(process.ppid, 'SIGINT');" : ''), 0o755);
    const port = await unusedPort();
    const result = dev(root, `0.0.0.0:${port}`);

    assert.equal(result.status, interrupt ? 130 : 1, result.stderr);
    assert.equal(result.stdout, 'Backend started without listening\nBackend stopped\n');
    assert.equal(result.stderr, interrupt ? '' : `Go development server did not listen on http://127.0.0.1:${port} within 20s\n`);
    assert.deepEqual(readdirSync(join(root, '.ocf')), []);
  });
}

test('full dev preserves a backend spawn failure through readiness handling', posix, async (t) => {
  const root = fullDev(t, 'console.log("Unexpected backend launch");', 0o644);
  const address = `127.0.0.1:${await unusedPort()}`;
  const result = dev(root, address);

  assert.equal(result.status, 3, result.stderr);
  assert.equal(result.stdout, '');
  const [spawnError, readinessError] = result.stderr.trimEnd().split('\n');
  assert.match(spawnError, /^Could not start .*\/\.ocf\/dev-[^/]+\/server: EACCES$/u);
  assert.equal(readinessError, `Go development server exited before listening on http://${address}`);
  assert.deepEqual(readdirSync(join(root, '.ocf')), []);
});

test('serve build reports a filesystem error when it cannot inspect the output binary', {
  skip: posix.skip || (process.getuid?.() === 0 && 'Root can inspect mode-000 directories'),
}, (t) => {
  const root = fullDev(t, '', 0o755);
  const generated = join(root, '.ocf');
  const dist = join(generated, 'dist');
  mkdirSync(generated);
  mkdirSync(dist, { mode: 0o000 });
  try {
    const result = run(root, ['build', '--stack', 'serve'], { PATH: join(root, 'bin') });
    assert.equal(result.status, 3, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /EACCES: permission denied, lstat '.*\/\.ocf\/dist\/server'/u);
  } finally {
    chmodSync(dist, 0o700);
  }
  assert.deepEqual(readdirSync(dist), []);
});

test('verify reports malformed options on the selected output stream', (t) => {
  const root = fixture(t);
  const json = run(root, ['verify', '--full', '--unknown', '--json']);
  assert.equal(json.status, 2);
  assert.equal(json.stderr, '');
  assert.deepEqual(JSON.parse(json.stdout), {
    schemaVersion: '1.0', status: 'error', error: { message: "Unknown option '--unknown'" },
  });

  const human = run(root, ['verify', '--full=maybe']);
  assert.equal(human.status, 2);
  assert.equal(human.stdout, '');
  assert.equal(human.stderr, "Option '--full' does not take an argument\n");
  assert.deepEqual(readdirSync(root), []);
});

test('verify reports an unlaunchable installed tool as an error and persists the receipt', posix, (t) => {
  const root = fixture(t);
  config(root, 'view');
  const frontend = join(root, 'frontend');
  mkdirSync(join(frontend, 'src'));
  mkdirSync(join(frontend, 'node_modules'));
  mkdirSync(join(frontend, 'node_modules/.bin'));
  writeFileSync(join(frontend, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  writeFileSync(join(frontend, 'node_modules/.bin/prettier'), '', { mode: 0o755 });
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'corepack'), '#!/bin/sh\nexit 0\n', { mode: 0o644 });

  const result = run(root, ['verify', '--full', '--json'], { PATH: bin });
  assert.equal(result.status, 3, result.stderr || result.stdout);
  assert.equal(result.stderr, '');
  const report = JSON.parse(result.stdout);
  assert.equal(report.status, 'error');
  assert.equal(report.checks.find(({ id }) => id === 'project.architecture')?.status, 'pass');
  const format = report.checks.find(({ id }) => id === 'view.format');
  assert.equal(format?.status, 'error');
  assert.equal(format.reason, 'EACCES');
  assert.match(format.reportPath, /^\.ocf\/verify\/session-[^/]+\/view\.format\.json$/u);
  assert.deepEqual(JSON.parse(readFileSync(join(root, format.reportPath), 'utf8')), format);
});
