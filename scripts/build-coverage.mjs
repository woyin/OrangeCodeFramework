#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { Session } from 'node:inspector/promises';
import { createRequire, registerHooks } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const frontends = [
  'benchmarks/apps/arm-b/frontend',
  'benchmarks/apps/arm-e/frontend',
  'examples/full/frontend',
  'packages/create-ocf/templates/view',
];
const viteFiles = frontends.map((directory) => `${directory}/vite.config.ts`);
const routeFiles = ['articles', 'auth', 'categories', 'public'].map(
  (feature) => `${frontends[1]}/src/features/${feature}/routes.ts`,
);
const eslintFile = `${frontends[3]}/eslint.config.mjs`;
const unmeasured = ['examples/full/frontend/src/generated/api.ts', 'packages/core/src/protocol.ts'].map(
  (path) => ({ path, reason: 'type_declarations_only' }),
);

export async function projectCoverage(path, original, source, functions) {
  assert.ok(original.equals(Buffer.from(source)), `V8 source byte mismatch: ${path}`);
  assert.ok(!source.includes('sourceMappingURL='), `Unexpected source map in identity-mapped source: ${path}`);
  assert.ok(functions.some(({ ranges }) => ranges.length), `No V8 ranges: ${path}`);
  for (const { ranges } of functions) {
    for (const { startOffset, endOffset } of ranges) {
      assert.ok(startOffset >= 0 && startOffset < endOffset && endOffset <= source.length, `Invalid V8 range: ${path}`);
    }
  }

  const requireWorkspace = createRequire(join(root, 'node_modules/.pnpm/node_modules/build-coverage.cjs'));
  const { convert } = requireWorkspace('ast-v8-to-istanbul');
  const { parse } = requireWorkspace('@babel/parser');
  const ast = parse(source, { sourceType: 'module', plugins: ['estree'] }).program;
  // The converter skips export-default expressions as statements. Visit the expression at its original offsets.
  ast.body = ast.body.map((node) => node.type === 'ExportDefaultDeclaration' && node.declaration.type.endsWith('Expression')
    ? { ...node.declaration, type: 'ExpressionStatement', expression: node.declaration }
    : node);
  const result = await convert({
    ast,
    code: source,
    coverage: { url: pathToFileURL(path).href, functions },
  });
  const entry = result[path];
  assert.ok(entry && Object.values(entry.s).some((hits) => hits > 0), `No executed statements: ${path}`);
  return entry;
}

async function exerciseTargets() {
  const originalDirectory = process.cwd();
  try {
    for (const file of viteFiles) {
      const directory = dirname(join(root, file));
      process.chdir(directory);
      const requireLocal = createRequire(join(directory, 'package.json'));
      const { loadConfigFromFile } = requireLocal('vite');
      const loaded = await loadConfigFromFile(
        { command: 'build', mode: 'production' }, join(root, file), directory, undefined, undefined, 'native',
      );
      assert.ok(loaded?.config.plugins?.length, `Vite did not load plugins: ${file}`);
    }
  } finally {
    process.chdir(originalDirectory);
  }

  for (const file of routeFiles) {
    const routes = Object.values(await import(pathToFileURL(join(root, file)).href));
    assert.ok(routes.length && routes.every(({ id, path, component }) =>
      typeof id === 'string' && path?.startsWith('/') && typeof component === 'function'), `Invalid route definitions: ${file}`);
  }

  const directory = join(root, frontends[3]);
  const { ESLint } = createRequire(join(directory, 'package.json'))('eslint');
  const eslint = new ESLint({ cwd: directory, overrideConfigFile: join(root, eslintFile) });
  assert.ok((await eslint.calculateConfigForFile('src/app/main.ts'))?.languageOptions.globals.window !== undefined,
    `ESLint did not apply browser globals: ${eslintFile}`);
}

async function collectCoverage() {
  const paths = [...viteFiles, ...routeFiles, eslintFile].map((file) => join(root, file));
  const originals = new Map();
  for (const path of paths) {
    assert.equal(await realpath(path), path);
    originals.set(path, await readFile(path));
  }
  // These TS targets contain plain ESM. Preserve exact source offsets and let Node load all dependencies normally.
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      if (url.startsWith('file:')) {
        const path = fileURLToPath(url);
        if (path.endsWith('.ts') && originals.has(path)) {
          return { format: 'module', shortCircuit: true, source: readFileSync(path) };
        }
      }
      return nextLoad(url, context);
    },
  });
  const session = new Session();
  session.connect();
  try {
    await session.post('Debugger.enable');
    await session.post('Profiler.enable');
    await session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
    await exerciseTargets();
    const { result } = await session.post('Profiler.takePreciseCoverage');
    const coverage = {};
    const evidence = [];
    for (const [path, original] of originals) {
      const matches = result.filter(({ url }) => url.startsWith('file:') && fileURLToPath(url) === path);
      assert.equal(matches.length, 1, `Expected one V8 script for ${path}`);
      const { scriptId, functions } = matches[0];
      const { scriptSource } = await session.post('Debugger.getScriptSource', { scriptId });
      coverage[path] = await projectCoverage(path, original, scriptSource, functions);
      assert.ok(original.equals(await readFile(path)), `Source changed during collection: ${path}`);
      evidence.push({ ...matches[0], sha256: createHash('sha256').update(original).digest('hex') });
    }
    return { coverage, evidence };
  } finally {
    session.disconnect();
    hooks.deregister();
  }
}

async function main() {
  const { coverage, evidence } = await collectCoverage();
  const workspace = join(root, '.ocf');
  await mkdir(workspace, { recursive: true });
  assert.equal(await realpath(workspace), workspace);
  const run = await mkdtemp(join(workspace, 'changed-cov-build-'));
  await writeFile(join(run, 'evidence.json'), JSON.stringify({ node: process.version, evidence, unmeasured }, null, 2) + '\n');
  const report = join(run, 'coverage-final.json');
  await writeFile(report, JSON.stringify(coverage, null, 2) + '\n');
  for (const { path, reason } of unmeasured) console.log(`Unmeasured (${reason}): ${path}`);
  console.log(`${Object.keys(coverage).length} measured build-time sources: ${report}`);
}

if (import.meta.main) await main();
