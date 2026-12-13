import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('..', import.meta.url));
const full = join(root, 'examples/full');
const starter = join(root, 'packages/create-ocf/templates');
const runCommand = promisify(execFile);
const requireFrom = (directory) => createRequire(join(directory, 'package.json'));
const localImport = (require, name) => import(pathToFileURL(require.resolve(name)).href);
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const readJSON = async (file) => JSON.parse(await readFile(file, 'utf8'));

export function assertSameBytes(file, original, copy) {
  if (!original.equals(copy)) throw new Error(`Byte mismatch: ${file}`);
}

export function remapCoverage(report, paths) {
  return Object.fromEntries(Object.entries(report).map(([file, data]) => {
    const target = paths.get(file);
    if (!target || data.path !== file) throw new Error(`Unverified coverage source: ${file}`);
    return [target, { ...data, path: target }];
  }));
}

async function filesBelow(directory, ignore = new Set()) {
  const pending = [''];
  const files = [];
  for (const parent of pending) {
    for (const entry of await readdir(join(directory, parent), { withFileTypes: true })) {
      if (ignore.has(entry.name)) continue;
      const file = join(parent, entry.name);
      if (entry.isDirectory()) pending.push(file);
      else if (entry.isFile()) files.push(file);
      else throw new Error(`Expected a regular source file: ${join(directory, file)}`);
    }
  }
  return files.sort();
}

async function stageFull(run) {
  const copy = join(run, 'full');
  const files = ['ocf.config.json', 'api/openapi.json', 'frontend/index.html', 'frontend/package.json',
    'frontend/vite.config.ts', 'frontend/tsconfig.json', 'frontend/tests/articles.spec.ts',
    ...(await filesBelow(join(full, 'frontend/src'))).map((file) => join('frontend/src', file))];
  for (const file of files) {
    const target = join(copy, file);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(join(full, file), target);
  }
  return join(copy, 'frontend');
}

const derived = new Set(['.git', '.ocf', 'coverage', 'dist', 'node_modules']);

async function verifyTree(original, copy) {
  const files = await filesBelow(original, derived);
  if (json(files) !== json(await filesBelow(copy, derived))) throw new Error(`File list mismatch: ${original}`);
  for (const file of files) {
    assertSameBytes(join(original, file), await readFile(join(original, file)), await readFile(join(copy, file)));
  }
}

async function execute(command, args, options) {
  try {
    const { stdout, stderr } = await runCommand(command, args, { ...options, timeout: 240_000 });
    process.stdout.write(stdout);
    process.stderr.write(stderr);
  } catch (error) {
    throw new Error(`${command} failed\n${error.stdout ?? ''}${error.stderr ?? ''}`, { cause: error });
  }
}

async function verifyApi(frontend, require, run, env, label) {
  const pkg = require.resolve('openapi-typescript/package.json');
  const binary = join(dirname(pkg), (await readJSON(pkg)).bin['openapi-typescript']);
  const generated = join(run, `${label}-api.ts`);
  await execute(process.execPath, [binary, '../api/openapi.json', '--output', generated], { cwd: frontend, env });
  const expected = join(frontend, 'src/generated/api.ts');
  assertSameBytes(expected, await readFile(expected), await readFile(generated));
}

export function sourceKind(ts, file, text) {
  if (/\.d\.[cm]?ts$/.test(file)) return 'type-only';
  if (!file.endsWith('.ts')) return 'runtime';
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  if (source.parseDiagnostics.length) throw new Error(`Cannot classify invalid TypeScript: ${file}`);
  const isType = (node) => ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)
    || node.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.DeclareKeyword)
    || (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly)
    || (ts.isExportDeclaration(node) && node.isTypeOnly);
  if (!source.statements.length) return 'empty';
  if (source.statements.every(isType)) return 'type-only';
  // Re-exports link other modules but add no locally executed statements.
  if (source.statements.every((node) => isType(node) || (ts.isExportDeclaration(node) && node.moduleSpecifier))) {
    return 'module-linkage';
  }
  return 'runtime';
}

async function writeReport(run, label, raw, copied, original, ts, scope, extras = []) {
  const paths = new Map();
  const inventory = [];
  const files = await filesBelow(join(copied, 'src'));
  for (const file of files.filter((name) => /\.(ts|vue)$/.test(name))) {
    const measured = join(copied, 'src', file);
    const source = join(original, 'src', file);
    const bytes = await readFile(measured);
    assertSameBytes(source, await readFile(source), bytes);
    if (/\.(test|spec)\.ts$/.test(file)) continue;
    const name = relative(root, source);
    paths.set(measured, name);
    inventory.push({ file: name, kind: sourceKind(ts, file, bytes.toString()), generated: file === 'generated/api.ts' });
  }
  for (const [file, name] of extras) {
    paths.set(file, name);
    inventory.push({ file: name, kind: 'runtime', generated: true });
  }
  const report = remapCoverage(raw, paths);
  for (const entry of inventory) {
    const data = report[entry.file];
    const executable = data && (Object.keys(data.s).length || Object.keys(data.f).length || Object.keys(data.b).length);
    if (['type-only', 'empty'].includes(entry.kind) && executable) {
      throw new Error(`Unexpected executable code: ${entry.file}`);
    }
    entry.coverage = executable ? 'measured' : 'no mapped counters';
  }
  if (!Object.values(report).some((data) => Object.values(data.s).some((count) => count > 0))) {
    throw new Error(`No executed statements for ${label}`);
  }
  const reportPath = join(run, `${label}-coverage-final.json`);
  await writeFile(reportPath, json(report));
  const runtimeWithoutCounters = inventory.filter(({ kind, coverage }) => kind === 'runtime' && coverage !== 'measured')
    .map(({ file }) => file);
  await writeFile(join(run, `${label}-scope.json`), json({
    ...scope, report: relative(root, reportPath), inventory, runtimeWithoutCounters,
  }));
  if (runtimeWithoutCounters.length) {
    throw new Error(`Runtime source missing coverage counters; see ${relative(root, join(run, `${label}-scope.json`))}`);
  }
}

async function collectTemplate(run, env) {
  const original = join(starter, 'view');
  const { createProject } = await import('../packages/create-ocf/scaffold.ts');
  createProject(run, 'starter', 'view');
  const frontend = join(run, 'starter/frontend');
  await verifyTree(original, frontend);
  await verifyTree(join(starter, 'common/api'), join(run, 'starter/api'));
  await symlink(join(original, 'node_modules'), join(frontend, 'node_modules'), 'junction');
  const require = requireFrom(original);
  await verifyApi(frontend, require, run, env, 'template');
  const dir = join(run, 'vitest');
  const config = join(run, 'vitest.config.mjs');
  await writeFile(config, `import vue from ${JSON.stringify(pathToFileURL(require.resolve('@vitejs/plugin-vue')).href)};
export default {
  plugins: [vue()],
  cacheDir: ${json(join(run, 'vitest-cache')).trim()},
  test: { include: ['src/**/*.test.ts'], coverage: {
    enabled: true, provider: 'v8', include: ['src/**/*.{ts,vue}'],
    reporter: ['json'], reportsDirectory: ${json(dir).trim()}, clean: false,
  } },
};\n`);
  const cli = join(dirname(require.resolve('vitest/package.json')), 'vitest.mjs');
  await execute(process.execPath, [cli, 'run', '--config', config, '--configLoader', 'native'], { cwd: frontend, env });
  await verifyTree(original, frontend);
  await writeReport(run, 'template', await readJSON(join(dir, 'coverage-final.json')), frontend, original,
    require('typescript'), { runner: 'Vitest V8', tests: 'src/**/*.test.ts', excluded: ['Playwright', 'test code', 'dependencies', 'configuration'] });
}

async function browserReport(build, records, dist, frontend, require) {
  const { convert } = require('ast-v8-to-istanbul');
  const { parse } = require('@babel/parser');
  const { createCoverageMap } = require('istanbul-lib-coverage');
  const { mergeProcessCovs } = require('@bcoe/v8-coverage');
  const report = createCoverageMap({});
  const chunks = [build].flat().flatMap(({ output }) => output).filter(({ type }) => type === 'chunk');
  const registry = join(frontend, '.ocf/generated/registry.ts');
  const sources = new Set((await filesBelow(join(frontend, 'src'))).map((file) => join(frontend, 'src', file)));
  sources.add(registry);
  const seen = new Set();
  for (const chunk of chunks) {
    if (chunk.moduleIds.length === 1 && chunk.moduleIds[0] === '\0plugin-vue:export-helper') continue;
    const bundle = join(dist, chunk.fileName);
    const map = await readJSON(`${bundle}.map`);
    const names = await Promise.all(map.sources.map(async (source, index) => {
      const file = resolve(dirname(bundle), map.sourceRoot ?? '', source);
      if (!sources.has(file) || !/\.(ts|vue)$/.test(file)) return null;
      const content = map.sourcesContent?.[index];
      if (typeof content !== 'string' || await realpath(file) !== file) throw new Error(`Invalid source map: ${file}`);
      assertSameBytes(file, await readFile(file), Buffer.from(content));
      return file;
    }));
    if (!names.some(Boolean)) continue;
    const code = await readFile(bundle, 'utf8');
    const entries = records.filter(({ url }) => new URL(url).pathname === `/${chunk.fileName}`);
    for (const entry of entries) {
      if (entry.source !== code || !entry.functions.length) throw new Error(`Invalid Chromium coverage: ${entry.url}`);
      seen.add(entry);
    }
    // Preserve the executable denominator of chunks the browser never requested.
    const coverage = entries.length ? mergeProcessCovs(entries.map((entry) => ({ result: [entry] }))).result[0]
      : { functions: [{ functionName: '', isBlockCoverage: true, ranges: [{ startOffset: 0, endOffset: code.length, count: 0 }] }] };
    const mapped = await convert({
      ast: parse(code, { sourceType: 'module', plugins: ['estree'] }).program,
      code, coverage: { ...coverage, url: pathToFileURL(bundle).href },
      sourceMap: { ...map, sourceRoot: '', sources: names.map((file, index) => file ?? join(dist, `external-${index}`)) },
    });
    for (const [file, data] of Object.entries(mapped)) {
      if (names.includes(file)) report.addFileCoverage(data);
    }
  }
  if (!seen.size) throw new Error('No Chromium coverage matched a first-party bundle');
  return JSON.parse(JSON.stringify(report));
}

async function collectFull(run, env) {
  const original = join(full, 'frontend');
  const frontend = await stageFull(run);
  await symlink(join(original, 'node_modules'), join(frontend, 'node_modules'), 'junction');
  const require = requireFrom(original);
  await verifyApi(frontend, require, run, env, 'full');
  const { build, preview } = await localImport(require, 'vite');
  const options = { root: frontend, configLoader: 'runner', cacheDir: join(run, 'vite-cache') };
  const dist = join(run, 'dist');
  const built = await build({ ...options, build: { outDir: dist, sourcemap: 'hidden', minify: false, emptyOutDir: false } });
  const api = 'http://127.0.0.1:28181';
  const server = await preview({ ...options, configFile: false, build: { outDir: dist },
    preview: { host: '127.0.0.1', port: 0, strictPort: true, proxy: { '/api/': api } } });
  try {
    const playwright = requireFrom(root);
    const { chromium } = playwright('@playwright/test');
    const cli = join(dirname(playwright.resolve('@playwright/test/package.json')), 'cli.js');
    const records = join(run, 'chromium.json');
    const config = join(frontend, 'playwright.coverage.config.mjs');
    const executablePath = process.env.OCF_BROWSER_EXECUTABLE || chromium.executablePath();
    const settings = {
      testDir: '.', testMatch: 'coverage.spec.mjs', outputDir: join(run, 'playwright'), workers: 1,
      use: { baseURL: `http://127.0.0.1:${server.httpServer.address().port}`, browserName: 'chromium',
        launchOptions: { executablePath, args: ['--disable-crash-reporter'] } },
      webServer: { command: 'go run -mod=readonly ./cmd/server', cwd: join(full, 'backend'),
        env: { GOWORK: 'off', OCF_ADDR: '127.0.0.1:28181' }, url: `${api}/api/articles`, timeout: 180_000 },
    };
    await writeFile(config, `export default ${json(settings)}`);
    await writeFile(join(frontend, 'coverage.spec.mjs'), `import { test } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import './tests/articles.spec.ts';
test.beforeEach(async ({ page }) => page.coverage.startJSCoverage({ resetOnNavigation: false }));
test.afterEach(async ({ page }) => writeFile(${JSON.stringify(records)}, JSON.stringify(await page.coverage.stopJSCoverage())));
`);
    await execute(process.execPath, [cli, 'test', '--config', config], { cwd: frontend, env });
    const dependencies = createRequire(join(root, 'node_modules/.pnpm/node_modules/example-coverage.cjs'));
    const raw = await browserReport(built, await readJSON(records), dist, frontend, dependencies);
    await writeReport(run, 'full', raw, frontend, original, require('typescript'), {
      runner: 'Playwright Chromium V8', tests: 'tests/articles.spec.ts against OrangeServe',
      excluded: ['test code', 'dependencies', 'backend coverage', 'configuration'],
    }, [[join(frontend, '.ocf/generated/registry.ts'), relative(root, join(frontend, '.ocf/generated/registry.ts'))]]);
  } finally {
    const closed = new Promise((done) => server.httpServer.close(done));
    server.httpServer.closeAllConnections();
    await closed;
  }
}

async function main() {
  const workspace = join(root, '.ocf');
  await mkdir(workspace, { recursive: true });
  if (await realpath(workspace) !== workspace) throw new Error('Expected a local .ocf directory');
  const run = await mkdtemp(join(workspace, 'example-coverage-'));
  console.log(relative(root, run));
  const goModules = process.env.GOMODCACHE || join((process.env.GOPATH || join(homedir(), 'go')).split(delimiter)[0], 'pkg/mod');
  const env = { ...process.env, TMPDIR: run, TMP: run, TEMP: run, HOME: run, XDG_CONFIG_HOME: run,
    XDG_CACHE_HOME: run, XDG_DATA_HOME: run, GOCACHE: join(run, 'go-cache'), GOPROXY: pathToFileURL(join(goModules, 'cache/download')).href,
    GOTOOLCHAIN: 'local', GOSUMDB: 'off', GOMODCACHE: join(run, 'go-modules'), GONOPROXY: 'none',
    GOVCS: '*:off', GOFLAGS: '',
    PLAYWRIGHT_TRANSFORM_CACHE_DIR: join(run, 'pw-cache'), GOENV: 'off', NODE_COMPILE_CACHE: join(run, 'node-cache') };
  const results = await Promise.allSettled([collectTemplate(run, env), collectFull(run, env)]);
  const failures = results.filter(({ status }) => status === 'rejected').map(({ reason }) => reason);
  if (failures.length) throw new AggregateError(failures, 'Example coverage collection failed');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    await main();
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
