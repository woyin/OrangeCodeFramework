import { spawn, type ChildProcess } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { createConnection, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Stack } from '../create-ocf/scaffold.ts';
import { readProjectConfig } from './config.ts';

export class NativeInputError extends Error {}

type NativeCommand = 'dev' | 'build';
type ProjectPaths = { frontend?: string; backend?: string };
type DevEndpoint = { host: string; port: number; origin: string };

const windows = process.platform === 'win32';
const serverName = windows ? 'server.exe' : 'server';
// The starter server grants active requests up to five seconds to finish.
const shutdownTimeout = 6000;
const startupTimeout = 20_000;

function statIfPresent(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

function outputDirectory(root: string, ...segments: string[]): string {
  let current = root;
  for (const segment of ['.ocf', ...segments]) {
    current = join(current, segment);
    const stat = statIfPresent(current);
    if (stat && !stat.isDirectory()) {
      throw new NativeInputError(`Expected a generated directory without a symlink: ${relative(root, current)}`);
    }
    if (!stat) mkdirSync(current);
  }
  return current;
}

function toolEntry(root: string, frontend: string, path: string): string {
  let entry: string;
  try {
    entry = realpathSync(join(frontend, 'node_modules', path));
  } catch (error) {
    throw new Error(`Cannot locate frontend tool ${path}; install locked frontend dependencies`, { cause: error });
  }
  const scoped = relative(root, entry);
  if (scoped === '..' || scoped.startsWith(`..${sep}`) || isAbsolute(scoped)) {
    throw new NativeInputError(`Frontend tool resolves outside the project: ${path}`);
  }
  if (!lstatSync(entry).isFile()) throw new NativeInputError(`Expected a frontend tool file: ${path}`);
  return entry;
}

function projectPaths(root: string, stack: Stack): ProjectPaths {
  let config;
  try {
    config = readProjectConfig(root);
  } catch (error) {
    const failure = error as NodeJS.ErrnoException;
    throw new NativeInputError(failure.code === 'ENOENT' ? 'ocf.config.json is required' : failure.message);
  }
  if (config.stack !== 'full' && config.stack !== stack) {
    throw new NativeInputError(`Requested stack ${stack} is not available in the ${config.stack} project`);
  }
  return {
    frontend: stack === 'serve' ? undefined : join(root, config.frontend!),
    backend: stack === 'view' ? undefined : join(root, config.backend!),
  };
}

function sendSignal(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    // A Unix tool may own workers. Signal its dedicated process group to cover them too.
    if (windows) child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
      console.error(`Could not stop native process ${child.pid}: ${(error as Error).message}`);
    }
  }
}

class NativeProcesses {
  private readonly active = new Set<ChildProcess>();
  private escalation: NodeJS.Timeout | undefined;
  interrupted = false;

  run(tool: string, args: string[], cwd: string, override?: NodeJS.ProcessEnv): Promise<number> {
    return new Promise((resolve) => {
      const child = spawn(tool, args, {
        cwd, env: { ...process.env, ...override }, stdio: 'inherit',
        shell: false, detached: !windows, windowsHide: true,
      });
      this.active.add(child);
      let failed = false;
      child.once('error', (error: NodeJS.ErrnoException) => {
        failed = true;
        console.error(`Could not start ${tool}: ${error.code ?? error.message}`);
      });
      child.once('close', (code) => {
        this.active.delete(child);
        resolve(this.interrupted ? 130 : failed ? 3 : code === 0 ? 0 : 1);
      });
    });
  }

  stop(): void {
    if (this.active.size === 0 || this.escalation) return;
    for (const child of this.active) sendSignal(child, 'SIGTERM');
    this.escalation = setTimeout(() => {
      for (const child of this.active) sendSignal(child, 'SIGKILL');
    }, shutdownTimeout);
    this.escalation.unref();
  }

  clearTimeout(): void {
    clearTimeout(this.escalation);
  }
}

function goBuild(processes: NativeProcesses, backend: string, output: string): Promise<number> {
  const existing = statIfPresent(output);
  if (existing && !existing.isFile()) {
    throw new NativeInputError('Expected a generated server binary path without a symlink');
  }
  return processes.run('go', ['build', '-trimpath', '-mod=readonly', '-o', output, './cmd/server'], backend, {
    GOWORK: 'off', GOTOOLCHAIN: 'local', GOFLAGS: '',
  });
}

async function build(root: string, paths: ProjectPaths, processes: NativeProcesses): Promise<number> {
  if (paths.frontend) {
    const vite = toolEntry(root, paths.frontend, 'vite/bin/vite.js');
    const vueTsc = toolEntry(root, paths.frontend, 'vue-tsc/bin/vue-tsc.js');
    const outDir = outputDirectory(root, 'dist', 'frontend');
    const stage = mkdtempSync(join(outputDirectory(root), 'build-'));
    try {
      // Run Vite first so route/client plugins generate files needed by vue-tsc, but keep output staged until typecheck passes.
      const bundled = await processes.run(process.execPath, [vite, 'build', '--outDir', stage, '--emptyOutDir'], paths.frontend);
      if (bundled !== 0) return bundled;
      const typed = await processes.run(process.execPath, [vueTsc, '--noEmit'], paths.frontend);
      if (typed !== 0) return typed;
      rmSync(outDir, { recursive: true, force: true });
      renameSync(stage, outDir);
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  }
  if (paths.backend) {
    return goBuild(processes, paths.backend, join(outputDirectory(root, 'dist'), serverName));
  }
  return 0;
}

function endpointFor(bind: string): DevEndpoint {
  const parts = /^(\[[\da-f:.]+\]|[^:]*):(\d{1,5})$/iu.exec(bind);
  const port = Number(parts?.[2]);
  if (!parts || port < 1 || port > 65535) {
    throw new NativeInputError('Full dev requires OCF_ADDR with a fixed port from 1 to 65535');
  }
  const raw = parts[1].replace(/^\[|\]$/gu, '');
  let host = raw;
  if (raw === '' || raw === '0.0.0.0') host = '127.0.0.1';
  if (raw === '::') host = '::1';

  const loopback = host === 'localhost' || host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));
  if (!loopback && !Object.values(networkInterfaces()).flat().some((address) => address?.address === host)) {
    throw new NativeInputError('Full dev requires a local OCF_ADDR host');
  }
  const origin = `http://${host.includes(':') ? `[${host}]` : host}:${port}`;
  return { host, port, origin };
}

function listenerResponds({ host, port }: DevEndpoint): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    const finish = (ready: boolean) => {
      socket.destroy();
      resolve(ready);
    };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.setTimeout(250, () => finish(false));
  });
}

async function waitForBackend(endpoint: DevEndpoint, backend: Promise<number>, processes: NativeProcesses): Promise<number> {
  let exited = false;
  void backend.then(() => { exited = true; });
  const deadline = performance.now() + startupTimeout;
  while (!exited && !processes.interrupted && performance.now() < deadline) {
    if (await listenerResponds(endpoint) && !exited && !processes.interrupted) return 0;
    await delay(50);
  }
  if (processes.interrupted) return 130;
  if (exited) {
    console.error(`Go development server exited before listening on ${endpoint.origin}`);
    return (await backend) || 1;
  }
  console.error(`Go development server did not listen on ${endpoint.origin} within ${startupTimeout / 1000}s`);
  return 1;
}

async function dev(root: string, paths: ProjectPaths, processes: NativeProcesses): Promise<number> {
  const vite = paths.frontend && toolEntry(root, paths.frontend, 'vite/bin/vite.js');
  const endpoint = paths.frontend && paths.backend && endpointFor(process.env.OCF_ADDR || '127.0.0.1:8080');
  const temporary = paths.backend && mkdtempSync(join(outputDirectory(root), 'dev-'));
  const children: Promise<number>[] = [];
  try {
    if (paths.backend && temporary) {
      const binary = join(temporary, serverName);
      const compiled = await goBuild(processes, paths.backend, binary);
      if (compiled !== 0) return compiled;
      if (endpoint && await listenerResponds(endpoint)) {
        console.error(`Go development address is already in use: ${endpoint.origin}`);
        return 1;
      }
      if (processes.interrupted) return 130;
      const backend = processes.run(binary, [], paths.backend);
      children.push(backend);
      if (endpoint) {
        const ready = await waitForBackend(endpoint, backend, processes);
        if (ready !== 0) return ready;
      }
    }
    if (paths.frontend && vite) {
      const environment = endpoint ? { OCF_API_ORIGIN: process.env.OCF_API_ORIGIN || endpoint.origin } : undefined;
      children.push(processes.run(process.execPath, [vite, '--host', '127.0.0.1', '--strictPort'], paths.frontend, environment));
    }
    return await Promise.race(children);
  } finally {
    processes.stop();
    await Promise.all(children);
    if (temporary) rmSync(temporary, { recursive: true, force: true });
  }
}

/** Runs fixed local Vue and Go tools for the selected stack in an initialized project. */
export async function runNativeCommand(command: NativeCommand, root: string, stack: Stack): Promise<number> {
  const paths = projectPaths(root, stack);
  const processes = new NativeProcesses();
  const interrupt = () => {
    processes.interrupted = true;
    processes.stop();
  };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    const result = command === 'build' ? await build(root, paths, processes) : await dev(root, paths, processes);
    return processes.interrupted ? 130 : result;
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    processes.clearTimeout();
  }
}
