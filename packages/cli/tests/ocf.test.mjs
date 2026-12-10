import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../ocf.mjs', import.meta.url));

function workspace(t) {
  const directory = mkdtempSync(fileURLToPath(new URL('.ocf-test-', import.meta.url)));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function run(cwd, ...args) {
  return spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' });
}

for (const stack of ['view', 'serve', 'full']) {
  test(`init copies the selected ${stack} scaffold and shared contract`, (t) => {
    const cwd = workspace(t);
    const project = join(cwd, 'project');
    if (stack === 'full') mkdirSync(project);

    const result = run(cwd, 'init', '--stack', stack, '--dir', project);
    assert.equal(result.status, 0, result.stderr);
    const expected = ['api', 'ocf.config.json'];
    if (stack !== 'view') expected.push('backend');
    if (stack !== 'serve') expected.push('frontend');
    assert.deepEqual(readdirSync(project).filter((entry) => !entry.startsWith('.')).sort(), expected.sort());

    const config = JSON.parse(readFileSync(join(project, 'ocf.config.json'), 'utf8'));
    assert.equal(config.schemaVersion, '1.0');
    assert.equal(config.stack, stack);
    assert.equal(config.openapi, 'api/openapi.json');
    assert.equal(config.frontend, stack === 'serve' ? undefined : 'frontend');
    assert.equal(config.backend, stack === 'view' ? undefined : 'backend');
    assert.match(JSON.parse(readFileSync(join(project, config.openapi), 'utf8')).openapi, /^3\.1\./);
    if (stack === 'full') {
      assert.equal(readFileSync(join(project, 'frontend/.env'), 'utf8'), 'VITE_OCF_API=1\n');
    }
    if (stack === 'view') assert.equal(existsSync(join(project, 'frontend/.env')), false);
  });
}

test('init refuses collisions, traversal and symlink parents', (t) => {
  const cwd = workspace(t);
  const project = join(cwd, 'project');
  const outside = workspace(t);
  mkdirSync(project);
  writeFileSync(join(project, 'existing.txt'), 'preserve');
  assert.equal(run(cwd, 'init', '--stack', 'full', '--dir', 'project').status, 2);
  assert.deepEqual(readdirSync(project), ['existing.txt']);
  assert.equal(readFileSync(join(project, 'existing.txt'), 'utf8'), 'preserve');
  assert.equal(run(cwd, 'init', '--stack', 'full', '--dir', '../outside').status, 2);
  assert.equal(run(cwd, 'init', '--stack', 'full', '--dir', outside).status, 2);
  assert.equal(run(cwd, 'init', '--stack', 'view', '--dir', '.').status, 2);
  assert.equal(run(cwd, 'init', '--stack', 'view', '--dir', 'project/existing.txt/sub').status, 2);

  symlinkSync(outside, join(cwd, 'link'), 'junction');
  assert.equal(run(cwd, 'init', '--stack', 'full', '--dir', 'link/nested').status, 2);
  assert.deepEqual(readdirSync(outside), []);
});

test('concurrent init publishes a single intact scaffold', async (t) => {
  const cwd = workspace(t);
  const setup = (stack) => new Promise((resolve, reject) => {
    const processHandle = spawn(process.execPath, [cli, 'init', '--stack', stack, '--dir', 'nested/project'], {
      cwd,
      stdio: 'ignore',
    });
    processHandle.once('error', reject);
    processHandle.once('exit', resolve);
  });
  assert.deepEqual((await Promise.all([setup('view'), setup('serve')])).sort(), [0, 2]);
  assert.deepEqual(readdirSync(join(cwd, 'nested')), ['project']);
  const project = join(cwd, 'nested/project');
  const config = JSON.parse(readFileSync(join(project, 'ocf.config.json'), 'utf8'));
  assert.equal(existsSync(join(project, 'frontend')), config.stack === 'view');
  assert.equal(existsSync(join(project, 'backend')), config.stack === 'serve');
  assert.equal(existsSync(join(project, config.openapi)), true);
});

test('template copy failure preserves an existing empty destination and removes staging', (t) => {
  const cwd = workspace(t);
  const cliDirectory = join(cwd, 'cli');
  const templateDirectory = join(cwd, 'create-ocf/templates/common');
  mkdirSync(cliDirectory);
  mkdirSync(templateDirectory, { recursive: true });
  for (const name of ['ocf.mjs', 'main.ts', 'config.ts']) {
    copyFileSync(new URL(`../${name}`, import.meta.url), join(cliDirectory, name));
  }
  copyFileSync(new URL('../../create-ocf/scaffold.ts', import.meta.url), join(cwd, 'create-ocf/scaffold.ts'));
  mkdirSync(join(cwd, 'create-ocf/templates/view/node_modules'), { recursive: true });
  writeFileSync(join(cwd, 'create-ocf/templates/view/index.html'), '<main>Starter</main>');
  const runCopy = (destination) => spawnSync(process.execPath, [
    join(cliDirectory, 'ocf.mjs'), 'init', '--stack', 'view', '--dir', destination,
  ], { cwd, encoding: 'utf8' });
  const success = runCopy('working');
  assert.equal(success.status, 0, success.stderr);
  assert.deepEqual(readdirSync(join(cwd, 'working/frontend')), ['index.html']);

  mkdirSync(join(cwd, 'project'));
  symlinkSync(templateDirectory, join(templateDirectory, 'link'), 'junction');
  const result = runCopy('project');
  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stderr, /only regular files and directories/);
  assert.deepEqual(readdirSync(cwd).sort(), ['cli', 'create-ocf', 'project', 'working']);
  assert.deepEqual(readdirSync(join(cwd, 'project')), []);
});

test('CLI rejects missing, unknown and duplicate options', (t) => {
  const cwd = workspace(t);
  for (const command of [
    [],
    ['invalid'],
    ['init', '--dir', 'project'],
    ['init', '--stack', 'other', '--dir', 'project'],
    ['init', '--stack', 'view'],
    ['init', '--stack', 'view', '--stack', 'full', '--dir', 'project'],
    ['doctor', '--unknown'],
  ]) {
    const result = run(cwd, ...command);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
  }
});

test('doctor reports readable status without JSON mode', (t) => {
  const cwd = workspace(t);
  const result = run(cwd, 'doctor');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /ocf doctor: pass/);
  assert.match(result.stdout, /config: not-found/);
  assert.match(result.stdout, /node: v\d+\.\d+\.\d+ \(required\)/);
});

test('doctor emits one JSON report before initialization', (t) => {
  const cwd = workspace(t);
  const result = run(cwd, 'doctor', '--json');
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.schemaVersion, '1.0');
  assert.equal(report.config.status, 'not-found');
  assert.equal(report.tools.node.version, process.version);
});

if (process.platform !== 'win32') {
  test('doctor distinguishes an installed failing tool from a missing tool', (t) => {
    const cwd = workspace(t);
    const bins = join(cwd, 'bin');
    mkdirSync(bins);
    // Node accepts --version but cannot open a local module named version here.
    symlinkSync(process.execPath, join(bins, 'pnpm'));
    symlinkSync(process.execPath, join(bins, 'go'));
    const result = spawnSync(process.execPath, [cli, 'doctor', '--json'], {
      cwd,
      env: { ...process.env, PATH: bins },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    const { tools } = JSON.parse(result.stdout);
    assert.equal(tools.pnpm.version, process.version);
    assert.equal(tools.go.status, 'error');
    assert.equal(tools.docker.status, 'missing');
  });
}

test('doctor checks the selected stack and reports missing prerequisites', (t) => {
  const cwd = workspace(t);
  const project = join(cwd, 'project');
  const setup = run(cwd, 'init', '--stack', 'serve', '--dir', 'project');
  assert.equal(setup.status, 0, setup.stderr);

  const result = spawnSync(process.execPath, [cli, 'doctor', '--json'], {
    cwd: project,
    env: { ...process.env, PATH: '' },
    encoding: 'utf8',
  });
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.status, 'fail');
  assert.deepEqual(report.config, { status: 'valid', stack: 'serve' });
  assert.deepEqual(report.tools.go, { status: 'missing', required: true });
  assert.equal(report.tools.pnpm.required, false);
});

test('doctor rejects malformed, duplicate or unsafe config with exit 2', (t) => {
  const cwd = workspace(t);
  mkdirSync(join(cwd, 'directory'));
  for (const config of [
    '{',
    'null',
    '[]',
    '{"schemaVersion":"1.0","stack":"view","stack":"full"}',
    '{"schemaVersion":"1.0","stack":"unknown"}',
    JSON.stringify({ schemaVersion: '2.0', stack: 'view', openapi: 'api/openapi.json', frontend: 'frontend' }),
    JSON.stringify({ schemaVersion: '1.0', stack: 'view', frontend: 'frontend' }),
    JSON.stringify({ schemaVersion: '1.0', stack: 'view', openapi: '../outside.json', frontend: 'frontend' }),
    JSON.stringify({ schemaVersion: '1.0', stack: 'view', openapi: 'directory', frontend: 'frontend' }),
    JSON.stringify({ schemaVersion: '1.0', stack: 'view', openapi: 'api/openapi.json', frontend: 'frontend', command: 'go' }),
    '{"schemaVersion":"1.0","stack":"view","openapi":"missing.json","frontend":"frontend"}',
  ]) {
    writeFileSync(join(cwd, 'ocf.config.json'), config);
    const result = run(cwd, 'doctor', '--json');
    assert.equal(result.status, 2, result.stderr);
    assert.equal(JSON.parse(result.stdout).config.status, 'invalid');
  }
});

test('doctor rejects a config that is not a regular file', (t) => {
  const cwd = workspace(t);
  mkdirSync(join(cwd, 'ocf.config.json'));
  const result = run(cwd, 'doctor');
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stdout, /config: invalid \(ocf\.config\.json must be a regular file\)/);
});

test('doctor refuses a configuration path with a symlink component', (t) => {
  const cwd = workspace(t);
  const result = run(cwd, 'init', '--stack', 'view', '--dir', 'project');
  assert.equal(result.status, 0, result.stderr);
  const project = join(cwd, 'project');
  symlinkSync(join(project, 'api'), join(project, 'alternate'), 'junction');
  writeFileSync(join(project, 'ocf.config.json'), JSON.stringify({
    schemaVersion: '1.0',
    stack: 'view',
    openapi: 'alternate/openapi.json',
    frontend: 'frontend',
  }));
  const doctor = run(project, 'doctor', '--json');
  assert.equal(doctor.status, 2, doctor.stderr);
  assert.match(JSON.parse(doctor.stdout).config.reason, /symlink/);
});
