import { test as base } from '@playwright/test';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('../../', import.meta.url));
const postgres = 'docker.io/library/postgres:17.12-alpine@sha256:cc4e2396139bef278ab10859a6c70354cdf388d845381a01ca0aadce12f104c0';
const exec = promisify(execFile);

async function run(program, args, options = {}) {
  try {
    const result = await exec(program, args, { timeout: 120_000, ...options });
    return result.stdout.trim();
  } catch (error) {
    const message = error.stderr || error.stdout || error.code;
    throw new Error(`${program} ${args[0]} failed: ${String(message).trim()}`, { cause: error });
  }
}

async function localAddress() {
  const socket = createServer();
  const port = await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.listen(0, '127.0.0.1', () => resolve(socket.address().port));
  });
  await new Promise((resolve) => socket.close(resolve));
  return `127.0.0.1:${port}`;
}

async function waitFor(check, description) {
  const deadline = Date.now() + 25_000;
  let lastFailure;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch (error) {
      lastFailure = error;
    }
    await delay(250);
  }
  throw new Error(`Timed out waiting for ${description}`, { cause: lastFailure });
}

function launch(program, args, options, cleanups) {
  let output = '';
  let exit;
  const child = spawn(program, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
  function append(chunk) {
    output = (output + chunk.toString()).slice(-12_000);
  }
  child.stdout.on('data', append);
  child.stderr.on('data', append);
  const finished = new Promise((resolve) => {
    child.once('error', (error) => {
      exit = error.message;
      resolve();
    });
    child.once('exit', (code, signal) => {
      exit = signal || code;
      resolve();
    });
  });
  cleanups.push(async () => {
    if (exit !== undefined) return;
    child.kill('SIGTERM');
    await Promise.race([finished, delay(1_500)]);
    if (exit !== undefined) return;
    child.kill('SIGKILL');
    await finished;
  });
  return async (url) => {
    try {
      await waitFor(async () => {
        if (exit !== undefined) return true;
        return (await fetch(url, { signal: AbortSignal.timeout(1000) })).ok;
      }, url);
      if (exit !== undefined) throw new Error(`${program} exited with ${exit}`);
    } catch (error) {
      throw new Error(`${error.message}\n${output}`, { cause: error });
    }
  };
}

async function createScaffold(stack, cleanups) {
  const temporaryRoot = join(root, '.ocf');
  await mkdir(temporaryRoot, { recursive: true });
  const isolated = await mkdtemp(join(temporaryRoot, 'm1-e2e-'));
  cleanups.push(() => rm(isolated, { recursive: true, force: true }));
  const directory = join(isolated, 'app');
  await run(process.execPath, [
    'packages/cli/ocf.mjs', 'init', '--stack', stack, '--dir', relative(root, directory),
  ], { cwd: root });
  return {
    directory,
    frontend: join(directory, 'frontend'),
    backend: join(directory, 'backend'),
    contract: join(directory, 'api', 'openapi.json'),
  };
}

async function startView(scaffold, backend, cleanups) {
  const env = {
    ...process.env,
    OCF_API_ORIGIN: backend || '',
  };
  delete env.VITE_OCF_API;
  const options = { cwd: scaffold.frontend, env };
  await run('corepack', ['pnpm', 'install', '--frozen-lockfile', '--ignore-scripts'], options);
  await run('corepack', ['pnpm', 'run', 'check:api'], options);
  await run('corepack', ['pnpm', 'run', 'test'], options);
  await run('corepack', ['pnpm', 'run', 'build'], options);
  const address = await localAddress();
  const port = address.split(':')[1];
  const wait = launch(process.execPath, [
    'node_modules/vite/bin/vite.js', 'preview', '--host', '127.0.0.1', '--port', port, '--strictPort',
  ], options, cleanups);
  const url = `http://${address}`;
  await wait(url);
  return url;
}

async function startBackend(scaffold, database, coverageDirectory, cleanups) {
  const executable = join(scaffold.directory, 'ocf-server');
  const address = await localAddress();
  await mkdir(coverageDirectory, { recursive: true });
  const env = {
    ...process.env,
    GOWORK: 'off',
    DATABASE_URL: database || '',
    GOCOVERDIR: coverageDirectory,
    OCF_ADDR: address,
  };
  const options = { cwd: scaffold.backend, env };
  await run('go', ['build', '-mod=readonly', '-cover', '-covermode=atomic', '-o', executable, './cmd/server'], options);
  if (database) {
    await run(executable, ['migrate'], options);
    await run(executable, ['seed'], options);
  }
  const wait = launch(executable, [], options, cleanups);
  const url = `http://${address}`;
  await wait(`${url}/api/articles`);
  return url;
}

async function startPostgres(cleanups) {
  const name = `ocf-m1-${randomUUID()}`;
  const password = randomUUID();
  await run('docker', [
    'run', '--detach', '--rm', '--name', name, '--publish', '127.0.0.1::5432',
    '--env', 'POSTGRES_USER=ocf', '--env', 'POSTGRES_DB=ocf', '--env', 'POSTGRES_PASSWORD',
    postgres,
  ], { env: { ...process.env, POSTGRES_PASSWORD: password } });
  cleanups.push(() => run('docker', ['stop', '--time', '2', name]));
  await waitFor(
    () => run('docker', ['exec', name, 'pg_isready', '-h', '127.0.0.1', '-U', 'ocf', '-d', 'ocf']),
    'PostgreSQL TCP connections',
  );
  const address = await run('docker', ['port', name, '5432/tcp']);
  return {
    url: `postgres://ocf:${password}@${address}/ocf?sslmode=disable`,
    execute: (statement) => run('docker', [
      'exec', name, 'psql', '-U', 'ocf', '-d', 'ocf', '-v', 'ON_ERROR_STOP=1', '-c', statement,
    ]),
  };
}

export const test = base.extend({
  runtime: async ({}, use, testInfo) => {
    const cleanups = [];
    try {
      await use({
        scaffold: (stack) => createScaffold(stack, cleanups),
        startView: (scaffold, backend) => startView(scaffold, backend, cleanups),
        startBackend: (scaffold, database) => startBackend(
          scaffold, database, testInfo.outputPath('go-coverage'), cleanups,
        ),
        startPostgres: () => startPostgres(cleanups),
      });
    } finally {
      const errors = [];
      for (const cleanup of cleanups.reverse()) {
        try {
          await cleanup();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length > 0) throw new AggregateError(errors, 'M1 resource cleanup failed');
    }
  },
});
