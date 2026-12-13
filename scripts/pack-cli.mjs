import { execFileSync } from 'node:child_process';
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const [destination, frameworks, ...extra] = process.argv.slice(2);
if (!destination || (frameworks !== undefined && frameworks !== '--frameworks') || extra.length) {
  console.error('Usage: node scripts/pack-cli.mjs DESTINATION [--frameworks]');
  process.exit(2);
}
const output = resolve(destination);
const cache = join(root, '.ocf');
mkdirSync(cache, { recursive: true });
mkdirSync(output, { recursive: true });
const stage = mkdtempSync(join(cache, 'pack-cli-'));
const run = (file, args, cwd = root, env = process.env) =>
  execFileSync(file, args, { cwd, env, stdio: 'inherit' });

try {
  const compiler = join(root, 'packages/cli/node_modules/typescript/bin/tsc');
  run(process.execPath, [compiler, '-p', 'packages/cli/tsconfig.json', '--noEmit', 'false',
    '--rewriteRelativeImportExtensions', '--declaration', '--rootDir', '.', '--outDir', stage]);

  const assets = ['contracts/feature.schema.json', 'contracts/ir.schema.json',
    'packages/core/package.json', 'pnpm-lock.yaml', 'go/analyzer/go.mod', 'packages/cli/README.md'];
  for (const path of assets) {
    mkdirSync(dirname(join(stage, path)), { recursive: true });
    cpSync(join(root, path), join(stage, path));
  }
  const templates = 'packages/create-ocf/templates';
  const derived = new Set(['.git', '.ocf', 'coverage', 'dist', 'node_modules', 'test-results']);
  cpSync(join(root, templates), join(stage, templates), {
    recursive: true,
    filter(path) {
      if (derived.has(basename(path))) return false;
      const entry = lstatSync(path);
      if (!entry.isDirectory() && !entry.isFile()) throw new Error('Template must contain only regular files and directories');
      return true;
    },
  });

  const analyzer = process.platform === 'win32' ? 'orangecode-go-analyzer.exe' : 'orangecode-go-analyzer';
  const analyzerPath = join(stage, '.ocf', 'bin', analyzer);
  mkdirSync(dirname(analyzerPath), { recursive: true });
  run('go', ['build', '-mod=readonly', '-trimpath', '-o', analyzerPath, './cmd/orangecode-go-analyzer'],
    join(root, 'go/analyzer'), { ...process.env, GOWORK: 'off', GOOS: '', GOARCH: '' });

  const cli = JSON.parse(readFileSync(join(root, 'packages/cli/package.json'), 'utf8'));
  const { dependencies } = JSON.parse(readFileSync(join(root, 'packages/core/package.json'), 'utf8'));
  writeFileSync(join(stage, 'package.json'), JSON.stringify({
    name: cli.name, version: cli.version, type: 'module', private: true,
    os: [process.platform], cpu: [process.arch],
    bin: { ocf: 'ocf.mjs', 'orangecode-go-analyzer': '.ocf/bin/' + analyzer }, dependencies,
    files: ['ocf.mjs', 'packages', 'contracts', 'pnpm-lock.yaml', 'go/analyzer/go.mod', '.ocf/bin'],
  }, null, 2) + '\n');
  writeFileSync(join(stage, 'ocf.mjs'), "#!/usr/bin/env node\nimport './packages/cli/main.js';\n", { mode: 0o755 });
  run('corepack', ['pnpm', 'pack', '--pack-destination', output], stage);
  if (frameworks) {
    // Preserve the relative layout used by the Core scanner and generator.
    const core = JSON.parse(readFileSync(join(root, 'packages/core/package.json'), 'utf8'));
    writeFileSync(join(stage, 'package.json'), JSON.stringify({
      name: core.name, version: core.version, type: 'module', private: true, dependencies,
      os: [process.platform], cpu: [process.arch],
      bin: { 'orangecode-go-analyzer': '.ocf/bin/' + analyzer },
      files: ['packages/core', 'packages/orangeview/src/route-source.js', 'contracts',
        'pnpm-lock.yaml', 'go/analyzer/go.mod', '.ocf/bin'],
      exports: { './generate': './packages/core/src/generate.js', './manifests': './packages/core/src/manifests.js' },
    }, null, 2) + '\n');
    run('corepack', ['pnpm', 'pack', '--pack-destination', output], stage);

    const view = JSON.parse(readFileSync(join(root, 'packages/orangeview/package.json'), 'utf8'));
    run(process.execPath, [compiler, '-p', 'packages/orangeview/tsconfig.json', '--noEmit', 'false',
      '--rewriteRelativeImportExtensions', '--declaration', '--rootDir', '.', '--outDir', stage]);
    const viewStage = join(stage, 'packages/orangeview');
    cpSync(join(root, 'packages/orangeview/README.md'), join(viewStage, 'README.md'));
    writeFileSync(join(viewStage, 'package.json'), JSON.stringify({
      name: view.name, version: view.version, type: 'module', private: true,
      files: ['src'], peerDependencies: view.peerDependencies, peerDependenciesMeta: view.peerDependenciesMeta,
      dependencies: { '@tanstack/vue-query': view.dependencies['@tanstack/vue-query'],
        zod: view.dependencies.zod, typescript: view.devDependencies.typescript, '@orangecode/core': core.version },
      exports: { '.': './src/index.js', './vite': './src/vite.js' },
    }, null, 2) + '\n');
    run('corepack', ['pnpm', 'pack', '--pack-destination', output], viewStage);
  }
} finally {
  rmSync(stage, { recursive: true, force: true });
}
