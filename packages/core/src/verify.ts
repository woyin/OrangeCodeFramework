import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, posix, relative, sep } from 'node:path';
import { relatedTests } from './graph-query.ts';
import type { ImpactResult } from './impact.ts';
import { safeWorkspacePath } from './paths.ts';
import { checkArchitecture } from './policy.ts';
import type { Diagnostic, Graph, GraphNode, ProjectConfig } from './protocol.ts';
import { scanProject } from './scan.ts';

type Status = 'pass' | 'fail' | 'error' | 'not-run';

interface Check {
  id: string;
  status: Status;
  durationMs: number;
  command: string[];
  exitCode?: number;
  reason?: string;
  reportPath?: string;
}

export interface VerificationRequest {
  mode: 'full' | 'changed' | 'feature';
  feature?: string;
  impact?: ImpactResult;
}

export interface VerificationReport {
  schemaVersion: '1.0';
  revision: string;
  status: Status;
  checks: Check[];
  diagnostics: Diagnostic[];
  fallbackReason?: string;
}

interface NativeCheck {
  id: string;
  cwd: string;
  command: [string, ...string[]];
  files?: string[];
  after?: string[];
  environment?: NodeJS.ProcessEnv;
  rawCoverage?: string[];
  completion?: (output: string) => string | undefined;
}

const toolTimeout = 120_000;
const maxToolOutput = 2 * 1024 * 1024;
const pnpm = 'pnpm@10.32.1';

function viewChecks(cwd: string, contract: string): NativeCheck[] {
  const native = (id: string, executable: string, args: string[], options: Partial<NativeCheck> = {}): NativeCheck => ({
    id: `view.${id}`, cwd, command: ['corepack', pnpm, 'exec', executable, ...args],
    files: ['pnpm-lock.yaml', `node_modules/.bin/${executable}`], ...options,
  });
  return [
    native('format', 'prettier', ['--check', 'src']),
    native('lint', 'eslint', ['src', '--max-warnings', '0']),
    native('typecheck', 'vue-tsc', ['--noEmit']),
    native('contract', 'openapi-typescript', [contract, '--output', 'src/generated/api.ts', '--check']),
    native('coverage', 'vitest', [
      'run', '--coverage', '--coverage.include=src/**/*.{ts,vue}', '--coverage.exclude=src/generated/**',
      '--coverage.thresholds.lines=90', '--coverage.thresholds.statements=90',
      '--coverage.thresholds.functions=90', '--coverage.thresholds.branches=85',
    ]),
    native('build', 'vite', ['build'], {
      after: ['view.typecheck', 'view.contract', 'view.coverage'],
    }),
    native('e2e', 'playwright', ['test', '--config', 'tests/playwright.config.ts'], {
      files: ['pnpm-lock.yaml', 'node_modules/.bin/playwright', 'tests/playwright.config.ts'],
      after: ['view.build'],
    }),
    native('a11y', 'playwright', ['test', '--config', 'tests/playwright.config.ts', '--grep', '@a11y'], {
      files: ['pnpm-lock.yaml', 'node_modules/.bin/playwright', 'tests/playwright.config.ts'],
      after: ['view.build'],
    }),
  ];
}

interface CoverageTotals {
  covered: number;
  statements: number;
}

function goCoverage(profile: string, backend: string): string | undefined {
  const module = /^module\s+(\S+)/mu.exec(readFileSync(join(backend, 'go.mod'), 'utf8'))?.[1];
  if (!module) return 'Go module path is unavailable for coverage evaluation';
  const packages = new Map<string, CoverageTotals>();
  const generated = new Map<string, boolean>();
  const rows = readFileSync(profile, 'utf8').split('\n').slice(1).filter(Boolean);
  for (const row of rows) {
    const match = /^(.+):\d+\.\d+,\d+\.\d+ (\d+) (\d+)$/u.exec(row);
    const file = match?.[1];
    if (!file || !file.startsWith(module + '/')) return 'Go coverage profile contains an unmanaged source record';
    const path = file.slice(module.length + 1);
    let skip = generated.get(path);
    if (skip === undefined) {
      const source = readFileSync(safeWorkspacePath(backend, path), 'utf8');
      const packageDeclaration = /^package\s/mu.exec(source);
      const header = source.slice(0, packageDeclaration?.index ?? 0);
      skip = /^\/\/ Code generated .+ DO NOT EDIT\.$/mu.test(header);
      generated.set(path, skip);
    }
    if (skip) continue;

    const id = posix.dirname(file);
    const totals = packages.get(id) ?? { covered: 0, statements: 0 };
    const count = Number(match?.[2]);
    totals.statements += count;
    if (Number(match?.[3]) > 0) totals.covered += count;
    packages.set(id, totals);
  }
  if (!packages.size) return 'Go coverage profile contains no authored statements';
  const failing = [...packages].filter(([, { covered, statements }]) => covered / statements < 0.9);
  if (failing.length) {
    return failing.map(([id, { covered, statements }]) =>
      `${id} Go statement coverage ${covered}/${statements} is below 90%`,
    ).join('; ');
  }
}

function serveChecks(root: string, cwd: string, reports: string): NativeCheck[] {
  const native = (id: string, command: NativeCheck['command'], options: Partial<NativeCheck> = {}): NativeCheck =>
    ({ id: `serve.${id}`, cwd, command, files: ['go.mod'], ...options });
  const profile = join(reports, 'go.coverprofile');
  const unitCoverage = join(reports, 'go-unit');
  const integrationCoverage = join(reports, 'go-integration');
  mkdirSync(unitCoverage);
  mkdirSync(integrationCoverage);
  const input = [unitCoverage, integrationCoverage].map((directory) => relative(join(root, cwd), directory)).join(',');
  return [
    native('format', ['gofmt', '-l', '.'], { completion: (output) => output.trim() ? 'gofmt found unformatted files' : undefined }),
    native('vet', ['go', 'vet', './...']),
    native('staticcheck', ['go', 'run', 'honnef.co/go/tools/cmd/staticcheck@v0.8.2', './...'], {
      environment: { GOFLAGS: '', GOPROXY: process.env.GOPROXY || 'https://proxy.golang.org,direct' },
    }),
    native('unit', ['go', 'test', '-race', '-count=1', '-cover', '-covermode=atomic', '-coverpkg=./...', './...', '-args',
      `-test.gocoverdir=${unitCoverage}`]),
    native('build', ['go', 'build', '-mod=readonly', '-trimpath', '-o', join(reports, 'serve'), './cmd/server'], {
      after: ['serve.vet', 'serve.unit'],
    }),
    native('integration', ['go', 'test', '-race', '-count=1', '-tags=integration', './tests/integration/...'], {
      files: ['go.mod', 'tests/integration/contract_test.go'], after: ['serve.build'],
      environment: { OCF_GO_COVERDIR: integrationCoverage },
    }),
    native('coverage', ['go', 'tool', 'covdata', 'textfmt', '-i=' + input, '-o=' + profile], {
      after: ['serve.unit', 'serve.integration'], rawCoverage: [unitCoverage, integrationCoverage],
      completion: () => goCoverage(profile, safeWorkspacePath(root, cwd, 'directory')),
    }),
    native('dependencies', ['go', 'run', 'golang.org/x/vuln/cmd/govulncheck@v1.10.0', './...'], {
      environment: { GOFLAGS: '', GOPROXY: process.env.GOPROXY || 'https://proxy.golang.org,direct' },
    }),
  ];
}

function childEnvironment(): NodeJS.ProcessEnv {
  const allowed = ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'SystemRoot', 'GOCACHE', 'GOMODCACHE', 'COREPACK_HOME', 'PLAYWRIGHT_BROWSERS_PATH'];
  return {
    ...Object.fromEntries(allowed.map((name) => [name, process.env[name]])),
    CI: 'true', COREPACK_ENABLE_NETWORK: '0', GOENV: 'off', GOFLAGS: '-mod=readonly',
    GOTOOLCHAIN: 'local', GOWORK: 'off', GOPROXY: 'off',
  };
}

function dockerPrerequisite(cwd: string, env: NodeJS.ProcessEnv): string | undefined {
  const probe = (args: string[]) => spawnSync('docker', args, {
    cwd, env, shell: false, encoding: 'utf8', timeout: 10_000, maxBuffer: 64_000, windowsHide: true,
  });
  const context = probe(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']);
  if (context.status !== 0) return 'A working Docker CLI and context are required for integration';
  if (!/^(?:unix|npipe):\/\//u.test(context.stdout.trim())) return 'Integration requires a local Docker context';
  const server = probe(['info', '--format', '{{.ServerVersion}}']);
  if (server.status !== 0) return 'The local Docker daemon is unavailable for integration';
}

function hasRawCoverage(directory: string): boolean {
  const files = readdirSync(directory, { withFileTypes: true }).filter((entry) => entry.isFile());
  return files.some(({ name }) => name.startsWith('covmeta.'))
    && files.some(({ name }) => name.startsWith('covcounters.'));
}

function runNative(root: string, native: NativeCheck, checks: Check[]): Check {
  const check: Check = { id: native.id, status: 'not-run', durationMs: 0, command: native.command.map((arg) => {
    const output = /^(-test\.gocoverdir=|-o=)(.*)$/u.exec(arg);
    if (output?.[1] && output[2]) return output[1] + relative(root, output[2]).split(sep).join('/');
    return isAbsolute(arg) ? relative(root, arg).split(sep).join('/') : arg;
  }) };
  const blocked = native.after?.find((id) => checks.find((previous) => previous.id === id)?.status !== 'pass');
  if (blocked) return { ...check, reason: `Required dependency ${blocked} did not pass` };
  const cwd = safeWorkspacePath(root, native.cwd, 'directory');
  for (const file of native.files ?? []) {
    try {
      safeWorkspacePath(root, `${native.cwd}/${file}`);
    } catch {
      return { ...check, reason: `Missing or unsafe required file ${file}` };
    }
  }
  const env = { ...childEnvironment(), ...native.environment };
  if (native.id === 'serve.integration') {
    const reason = dockerPrerequisite(cwd, env);
    if (reason) return { ...check, reason };
  }
  if (native.rawCoverage?.some((directory) => !hasRawCoverage(directory))) {
    return { ...check, status: 'error', reason: 'Required unit or integration Go coverage data is missing' };
  }
  const [tool, ...argv] = native.command;
  const start = performance.now();
  const result = spawnSync(tool, argv, {
    cwd, env, shell: false, windowsHide: true,
    encoding: 'utf8', timeout: toolTimeout, maxBuffer: maxToolOutput, stdio: ['ignore', 'pipe', 'pipe'],
  });
  check.durationMs = Math.round(performance.now() - start);
  if (result.error || result.status === null) {
    const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
    return { ...check, status: code === 'ENOENT' ? 'not-run' : 'error', reason: code ?? 'Native tool was interrupted' };
  }
  if (result.status !== 0) return { ...check, status: 'fail', exitCode: result.status };
  try {
    const reason = native.completion?.(result.stdout);
    if (reason) return { ...check, status: 'fail', exitCode: 0, reason };
    return { ...check, status: 'pass', exitCode: 0 };
  } catch {
    return { ...check, status: 'error', exitCode: 0, reason: 'Native tool did not emit readable verification evidence' };
  }
}

function statusOf(checks: Check[]): Status {
  if (checks.some(({ status }) => status === 'error')) return 'error';
  if (checks.some(({ status }) => status === 'fail')) return 'fail';
  return checks.some(({ status }) => status === 'not-run') ? 'not-run' : 'pass';
}

function scopeTests(graph: Graph, request: VerificationRequest): GraphNode[] {
  if (request.mode === 'changed') {
    const ids = new Set(request.impact?.tests);
    return graph.nodes.filter((node) => node.kind === 'test' && ids.has(node.id));
  }
  return relatedTests(graph, request.feature ?? '');
}

function focusedChecks(config: ProjectConfig, tests: GraphNode[]): NativeCheck[] {
  const targets = (directory: string, extension: RegExp) => [...new Set(tests
    .map(({ source }) => source?.path ?? '')
    .filter((path) => path.startsWith(directory + '/') && extension.test(path))
    .map((path) => path.slice(directory.length + 1)))].sort();
  const checks: NativeCheck[] = [];
  if (config.frontend) {
    const paths = targets(config.frontend, /\.(?:test|spec)\.[cm]?[jt]sx?$/u);
    if (paths.length) {
      checks.push({
        id: 'view.affected', cwd: config.frontend, command: ['corepack', pnpm, 'exec', 'vitest', 'run', '--', ...paths],
        files: ['pnpm-lock.yaml', 'node_modules/.bin/vitest', ...paths],
      });
    }
  }
  if (config.backend) {
    const paths = targets(config.backend, /_test\.go$/u);
    if (paths.length) {
      const packages = [...new Set(paths.map((path) => './' + posix.dirname(path)))];
      checks.push({ id: 'serve.affected', cwd: config.backend, command: ['go', 'test', '-race', ...packages], files: ['go.mod', ...paths] });
    }
  }
  return checks;
}

function verifyScope(
  config: ProjectConfig, graph: Graph, stale: boolean, request: VerificationRequest,
): { focused?: NativeCheck[]; fallback?: string } {
  if (request.mode === 'full') return {};
  if (stale) return { fallback: 'Graph snapshot is stale' };
  if (request.mode === 'changed') {
    if (request.impact?.fallbackReason) return { fallback: request.impact.fallbackReason };
    if (request.impact?.revision !== graph.revision) return { fallback: 'Impact evidence is missing or stale' };
  }
  if (graph.edges.some(({ certainty }) => certainty === 'unknown')
    || graph.diagnostics.some(({ code }) => code.startsWith('OCF-GRAPH-'))) {
    return { fallback: 'Graph contains unresolved dependencies or analysis diagnostics' };
  }
  const tests = scopeTests(graph, request);
  const focused = focusedChecks(config, tests);
  if (!focused.length) return { fallback: 'No indexed native tests cover this verification scope' };
  return { focused };
}

/** Runs explicitly selected verification using bounded native commands and path-confined receipts. */
export function verifyProject(root: string, config: ProjectConfig, request: VerificationRequest): VerificationReport {
  for (const directory of [config.frontend, config.backend]) {
    if (directory) safeWorkspacePath(root, directory, 'directory');
  }
  const start = performance.now();
  const { graph, features, stale } = scanProject(root, config);
  if (request.mode === 'feature' && !features.some(({ id }) => id === request.feature)) {
    throw new RangeError('Unknown qualified feature ID');
  }
  const diagnostics = [...graph.diagnostics, ...checkArchitecture(graph, features)];
  const failed = stale || diagnostics.some(({ severity }) => severity === 'error');
  const checks: Check[] = [{
    id: 'project.architecture', status: failed ? 'fail' : 'pass',
    durationMs: Math.round(performance.now() - start), command: ['ocf', 'check'],
  }];
  const reportsParent = safeWorkspacePath(root, '.ocf/verify/session', 'new');
  mkdirSync(join(reportsParent, '..'), { recursive: true });
  const reports = mkdtempSync(reportsParent + '-');
  const view = config.frontend
    ? viewChecks(config.frontend, relative(join(root, config.frontend), join(root, config.openapi)))
    : [];
  const serve = config.backend ? serveChecks(root, config.backend, reports) : [];
  const { focused, fallback } = verifyScope(config, graph, stale, request);
  for (const native of focused ?? [...view, ...serve]) {
    checks.push(failed
      ? { id: native.id, durationMs: 0, command: native.command, status: 'not-run', reason: 'Required dependency project.architecture did not pass' }
      : runNative(root, native, checks));
  }
  for (const check of checks) {
    const file = join(reports, `${check.id}.json`);
    check.reportPath = relative(root, file).split(sep).join('/');
    writeFileSync(file, JSON.stringify(check), { flag: 'wx' });
  }
  return {
    schemaVersion: '1.0', revision: graph.revision, status: statusOf(checks), checks, diagnostics,
    ...(fallback && { fallbackReason: fallback }),
  };
}
