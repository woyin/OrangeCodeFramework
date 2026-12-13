import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const archiveVersion = (name) => readJson(join(root, 'packages', name, 'package.json')).version;
const windows = process.platform === 'win32';
const analyzer = `orangecode-go-analyzer${windows ? '.exe' : ''}`;

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function publishPackCoverage(rawDir, coverageDir, script, originalScript) {
  const copyUrl = pathToFileURL(script).href;
  const originalUrl = pathToFileURL(originalScript).href;
  let published = 0;
  for (const name of readdirSync(rawDir).filter((name) => name.endsWith('.json'))) {
    const { result } = readJson(join(rawDir, name));
    const entries = result.filter(({ url }) => url === copyUrl);
    if (entries.length === 0) continue;
    const report = { result: entries.map((entry) => ({ ...entry, url: originalUrl })) };
    writeFileSync(join(coverageDir, name), JSON.stringify(report), { flag: 'wx' });
    published += entries.length;
  }
  assert.ok(published > 0, 'expected V8 coverage for the isolated pack-cli.mjs');
}

function fixture(t) {
  const cache = join(root, '.ocf');
  mkdirSync(cache, { recursive: true });
  assert.equal(realpathSync(cache), resolve(cache), 'temporary files must stay inside the project');
  const work = mkdtempSync(join(cache, 'pack-cli-test-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const source = join(work, 'source');
  const scripts = join(source, 'scripts');
  mkdirSync(source);
  mkdirSync(scripts);
  const script = join(scripts, 'pack-cli.mjs');
  const originalScript = join(root, 'scripts', 'pack-cli.mjs');
  copyFileSync(originalScript, script);
  copyFileSync(join(root, 'package.json'), join(source, 'package.json'));
  const tmp = join(work, 'tmp');
  mkdirSync(tmp);
  const env = {
    ...process.env,
    TMPDIR: tmp, TMP: tmp, TEMP: tmp,
    COREPACK_ENABLE_NETWORK: '0', COREPACK_ENABLE_AUTO_PIN: '0',
    GOCACHE: join(work, 'go-cache'), GOENV: 'off', GOFLAGS: '', GOTOOLCHAIN: 'local',
    GOPROXY: 'off', GOSUMDB: 'off', GOTELEMETRY: 'off',
    npm_config_offline: 'true', npm_config_update_notifier: 'false',
    npm_config_logs_dir: join(work, 'npm-logs'),
  };
  delete env.NODE_PATH;
  delete env.NODE_OPTIONS;
  delete env.NODE_V8_COVERAGE;

  function run(command, args, { cwd = work, code = 0, input, coverage } = {}) {
    const result = spawnSync(command, args, {
      cwd, env: coverage ? { ...env, NODE_V8_COVERAGE: coverage } : env,
      input, encoding: 'utf8', timeout: 120_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, code,
      `${command} ${args.join(' ')} (signal: ${result.signal})\n${result.stdout}\n${result.stderr}`);
    return result;
  }

  function pack(args, code) {
    const coverageDir = process.env.NODE_V8_COVERAGE;
    if (!coverageDir) return run(process.execPath, [script, ...args], { code });

    const originalBytes = readFileSync(originalScript);
    assert.deepEqual(readFileSync(script), originalBytes);
    // Descendants can inherit coverage, so collect privately and publish only the exact copy URL.
    const rawDir = mkdtempSync(join(work, 'pack-v8-'));
    const result = run(process.execPath, [script, ...args], { code, coverage: rawDir });
    assert.deepEqual(readFileSync(script), originalBytes);
    assert.deepEqual(readFileSync(originalScript), originalBytes);
    publishPackCoverage(rawDir, resolve(coverageDir), script, originalScript);
    return result;
  }

  return { work, source, run, pack };
}

test('packs the CLI and optional frameworks, then installs and runs the CLI offline', (t) => {
  const { work, source, run, pack } = fixture(t);
  for (const name of ['packages', 'contracts', 'go', 'node_modules']) {
    symlinkSync(join(root, name), join(source, name), 'junction');
  }
  copyFileSync(join(root, 'pnpm-lock.yaml'), join(source, 'pnpm-lock.yaml'));

  const output = join(work, 'artifacts');
  const cli = `orangecode-cli-${archiveVersion('cli')}.tgz`;
  const core = `orangecode-core-${archiveVersion('core')}.tgz`;
  const view = `orangecode-orangeview-${archiveVersion('orangeview')}.tgz`;
  pack([output], 0);
  assert.deepEqual(readdirSync(output), [cli]);
  assert.deepEqual(readdirSync(join(source, '.ocf')), []);

  const frameworks = join(work, 'frameworks');
  pack([frameworks, '--frameworks'], 0);
  assert.deepEqual(readdirSync(frameworks).sort(), [cli, core, view].sort());
  assert.deepEqual(readdirSync(join(source, '.ocf')), []);

  function verifyArchive(path, name, expected) {
    const manifest = JSON.parse(run('tar', ['-xOf', path, 'package/package.json']).stdout);
    assert.equal(manifest.name, `@orangecode/${name}`);
    assert.equal(manifest.version, archiveVersion(name));
    assert.equal(manifest.private, true);
    const entries = run('tar', ['-tzf', path]).stdout.trim().split('\n');
    for (const entry of expected) assert.ok(entries.includes(`package/${entry}`), `missing ${entry}`);
    assert.ok(entries.every((entry) => !/\/(?:node_modules|\.git|coverage|dist|test-results)(?:\/|$)/.test(entry)));
    return manifest;
  }

  const cliPath = join(output, cli);
  const cliManifest = verifyArchive(cliPath, 'cli', [
    'ocf.mjs', 'packages/cli/main.js', 'packages/core/src/manifests.js',
    'contracts/feature.schema.json', 'contracts/ir.schema.json', 'pnpm-lock.yaml',
    'packages/create-ocf/templates/view/src/app/App.vue',
    'packages/create-ocf/templates/serve/go.mod', `.ocf/bin/${analyzer}`,
  ]);
  assert.deepEqual(cliManifest.os, [process.platform]);
  assert.deepEqual(cliManifest.cpu, [process.arch]);
  assert.deepEqual(cliManifest.bin, { ocf: 'ocf.mjs', 'orangecode-go-analyzer': `.ocf/bin/${analyzer}` });
  const coreManifest = verifyArchive(join(frameworks, core), 'core', [
    'packages/core/src/generate.js', 'packages/core/src/manifests.js',
    'packages/orangeview/src/route-source.js', `.ocf/bin/${analyzer}`,
  ]);
  const viewManifest = verifyArchive(join(frameworks, view), 'orangeview', ['src/index.js', 'src/vite.js']);
  assert.equal(coreManifest.exports['./generate'], './packages/core/src/generate.js');
  assert.equal(viewManifest.dependencies['@orangecode/core'], coreManifest.version);
  assert.equal(viewManifest.exports['./vite'], './src/vite.js');

  const consumer = join(work, 'consumer');
  mkdirSync(consumer);
  writeFileSync(join(consumer, 'package.json'), '{"private":true}\n');
  const cached = join(run('npm', ['config', 'get', 'cache'], { cwd: consumer }).stdout.trim(), '_cacache');
  const npmCache = join(work, 'npm-cache');
  const cacache = join(npmCache, '_cacache');
  mkdirSync(cacache, { recursive: true });
  // Reuse the prewarmed registry data while npm's tarball scratch space stays in the fixture.
  for (const bucket of ['content-v2', 'index-v5']) {
    symlinkSync(join(cached, bucket), join(cacache, bucket), 'junction');
  }
  run('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund',
    '--cache', npmCache, cliPath], { cwd: consumer });
  const modules = join(consumer, 'node_modules');
  const installed = join(modules, '@orangecode', 'cli');
  assert.equal(realpathSync(installed), join(realpathSync(consumer), 'node_modules', '@orangecode', 'cli'));
  for (const dependency of Object.keys(cliManifest.dependencies)) {
    assert.ok(existsSync(join(modules, dependency, 'package.json')), `missing installed dependency ${dependency}`);
  }
  const bin = join(modules, '.bin', 'ocf');
  assert.ok(existsSync(windows ? `${bin}.cmd` : bin));
  const ocf = (args, cwd = consumer) => windows
    ? run(process.execPath, [join(installed, cliManifest.bin.ocf), ...args], { cwd })
    : run(bin, args, { cwd });
  ocf(['init', '--stack', 'full', '--dir', 'app']);
  const app = join(consumer, 'app');
  assert.ok(existsSync(join(app, 'frontend', 'src', 'app', 'App.vue')));
  assert.ok(existsSync(join(app, 'backend', 'go.mod')));
  assert.equal(JSON.parse(ocf(['scan', '--json'], app).stdout).schemaVersion, '1.0');
  const native = run(join(installed, cliManifest.bin['orangecode-go-analyzer']), [], { input: '', code: 2 });
  assert.match(native.stderr, /expected a single JSON request/);
});

test('rejects invalid arguments before creating staging or output directories', (t) => {
  const { work, source, pack } = fixture(t);
  const output = join(work, 'artifacts');
  for (const args of [[], [output, '--unknown'], [output, '--frameworks', 'extra']]) {
    assert.match(pack(args, 2).stderr, /Usage: node scripts\/pack-cli\.mjs DESTINATION \[--frameworks\]/);
  }
  assert.equal(existsSync(output), false);
  assert.equal(existsSync(join(source, '.ocf')), false);
});

test('cleans staging after a compiler failure and leaves existing output intact', (t) => {
  const { work, source, pack } = fixture(t);
  const output = join(work, 'artifacts');
  mkdirSync(output);
  writeFileSync(join(output, 'keep.txt'), 'existing output\n');
  const result = pack([output], 1);
  assert.match(result.stderr, /Cannot find module .*typescript[/\\]bin[/\\]tsc/);
  assert.deepEqual(readdirSync(join(source, '.ocf')), []);
  assert.deepEqual(readdirSync(output), ['keep.txt']);
  assert.equal(readFileSync(join(output, 'keep.txt'), 'utf8'), 'existing output\n');
});
