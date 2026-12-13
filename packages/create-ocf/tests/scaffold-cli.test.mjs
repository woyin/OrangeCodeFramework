import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Exercises the real scaffold entry point (packages/cli/ocf.mjs) end to end.
// Complements packages/cli/tests/ocf.test.mjs: this suite asserts generated
// artifact fidelity against the shipped templates, derived-artifact exclusion,
// determinism, accepted destination spellings and staging hygiene.
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const cli = join(repoRoot, 'packages/cli/ocf.mjs');
const scaffoldRoot = join(repoRoot, 'packages/create-ocf');
const templateRoot = join(scaffoldRoot, 'templates');
const scratchRoot = join(repoRoot, '.ocf');
const derived = new Set(['.git', '.ocf', 'coverage', 'dist', 'node_modules']);

function workspace(t) {
  mkdirSync(scratchRoot, { recursive: true });
  const directory = mkdtempSync(join(scratchRoot, 'create-ocf-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function invoke(entry, cwd, args) {
  const result = spawnSync(process.execPath, [entry, ...args], { cwd, encoding: 'utf8', timeout: 15_000 });
  if (result.error) throw result.error;
  assert.equal(result.signal, null);
  return result;
}

function run(cwd, ...args) {
  return invoke(cli, cwd, args);
}

function fixtureCLI(root) {
  const cliDirectory = join(root, 'cli');
  const scaffoldDirectory = join(root, 'create-ocf');
  const templates = join(scaffoldDirectory, 'templates');
  mkdirSync(cliDirectory);
  mkdirSync(join(templates, 'common'), { recursive: true });
  for (const name of ['ocf.mjs', 'main.ts', 'config.ts']) {
    copyFileSync(join(repoRoot, 'packages/cli', name), join(cliDirectory, name));
  }
  copyFileSync(join(scaffoldRoot, 'scaffold.ts'), join(scaffoldDirectory, 'scaffold.ts'));
  return { entry: join(cliDirectory, 'ocf.mjs'), templates };
}

function readTree(root, excluded = new Set(), base = root) {
  const files = new Map();
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (excluded.has(entry.name)) continue;
    const full = join(root, entry.name);
    const key = relative(base, full).split(sep).join('/');
    if (entry.isDirectory()) {
      for (const [path, bytes] of readTree(full, excluded, base)) files.set(path, bytes);
    } else {
      assert.ok(entry.isFile(), `Expected a regular file at ${full}`);
      files.set(key, readFileSync(full));
    }
  }
  return files;
}

function expectedTree(template) {
  return readTree(join(templateRoot, template), derived);
}

function expectedFor(stack) {
  const expected = expectedTree('common');
  if (stack !== 'serve') {
    for (const [path, bytes] of expectedTree('view')) expected.set('frontend/' + path, bytes);
  }
  if (stack === 'full') expected.set('frontend/.env', Buffer.from('VITE_OCF_API=1\n'));
  if (stack !== 'view') {
    for (const [path, bytes] of expectedTree('serve')) expected.set('backend/' + path, bytes);
  }
  expected.set('ocf.config.json', Buffer.from(configText(stack)));
  return expected;
}

const configText = (stack) => JSON.stringify(
  {
    schemaVersion: '1.0',
    stack,
    openapi: 'api/openapi.json',
    ...(stack === 'serve' ? {} : { frontend: 'frontend' }),
    ...(stack === 'view' ? {} : { backend: 'backend' }),
  },
  null,
  2,
) + '\n';

function snapshot(directory) {
  return [...readTree(directory)].sort(([a], [b]) => (a < b ? -1 : 1));
}

function stagingDirectories(root) {
  const found = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory)) {
      const full = join(directory, entry);
      if (!lstatSync(full).isDirectory()) continue;
      if (entry.startsWith('.ocf-init-')) found.push(relative(root, full));
      visit(full);
    }
  };
  visit(root);
  return found;
}

test('init reproduces the shipped templates byte for byte for every stack', (t) => {
  const cwd = workspace(t);
  for (const stack of ['view', 'serve', 'full']) {
    const result = run(cwd, 'init', '--stack', stack, '--dir', stack + '-project');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'Created ' + stack + ' project in ' + stack + '-project\n');
    assert.equal(result.stderr, '');

    const project = join(cwd, stack + '-project');
    const generated = readTree(project);
    const expected = expectedFor(stack);
    assert.deepEqual([...generated.keys()].sort(), [...expected.keys()].sort(), stack + ' file list');
    for (const [path, bytes] of expected) assert.deepEqual(generated.get(path), bytes, stack + ':' + path);
    assert.equal(existsSync(join(project, 'frontend/.env')), stack === 'full', stack + ' .env');
  }
});

test('init excludes seeded derived paths and preserves binary template files', (t) => {
  const cwd = workspace(t);
  const { entry, templates } = fixtureCLI(cwd);
  const common = join(templates, 'common');
  const binary = Buffer.from([0, 255, 195, 40, 13, 10]);
  mkdirSync(join(templates, 'serve'));
  writeFileSync(join(common, 'asset.bin'), binary);
  for (const name of derived) {
    const directory = join(common, 'nested', name);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'excluded.txt'), name);
  }
  writeFileSync(join(common, 'nested', 'distribution.txt'), 'keep');

  const result = invoke(entry, cwd, ['init', '--stack', 'serve', '--dir', 'project']);
  assert.equal(result.status, 0, result.stderr);
  const project = join(cwd, 'project');
  assert.deepEqual(readdirSync(project).sort(), ['asset.bin', 'backend', 'nested', 'ocf.config.json']);
  assert.deepEqual(readdirSync(join(project, 'nested')), ['distribution.txt']);
  assert.deepEqual(readFileSync(join(project, 'asset.bin')), binary);
});

test('init output is reproducible across runs', (t) => {
  const cwd = workspace(t);
  assert.equal(run(cwd, 'init', '--stack', 'full', '--dir', 'first').status, 0);
  assert.equal(run(cwd, 'init', '--stack', 'full', '--dir', 'second').status, 0);
  assert.deepEqual(snapshot(join(cwd, 'first')), snapshot(join(cwd, 'second')));
});

test('init normalises accepted destination spellings', (t) => {
  const cwd = workspace(t);
  const cases = [
    ['nested/deep/project', join(cwd, 'nested/deep/project')],
    ['trailing/', join(cwd, 'trailing')],
    ['./dotted', join(cwd, 'dotted')],
    ['my app 中文', join(cwd, 'my app 中文')],
    [join(cwd, 'absolute-inside'), join(cwd, 'absolute-inside')],
  ];
  for (const [requested, expectedPath] of cases) {
    const result = run(cwd, 'init', '--stack=view', '--dir', requested);
    assert.equal(result.status, 0, requested + ': ' + result.stderr);
    assert.equal(result.stdout, 'Created view project in ' + relative(cwd, expectedPath) + '\n');
    assert.equal(existsSync(join(expectedPath, 'ocf.config.json')), true, requested);
    assert.equal(existsSync(join(expectedPath, 'api/openapi.json')), true, requested);
  }
});

test('init refuses a regular file destination without touching it', (t) => {
  const cwd = workspace(t);
  writeFileSync(join(cwd, 'occupied.txt'), 'preserve me\n');
  const result = run(cwd, 'init', '--stack', 'full', '--dir', 'occupied.txt');
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /non-directory or symlink/);
  assert.equal(readFileSync(join(cwd, 'occupied.txt'), 'utf8'), 'preserve me\n');
  assert.deepEqual(readdirSync(cwd), ['occupied.txt']);
});

test('init fills an empty destination but never rewrites a populated one', (t) => {
  const cwd = workspace(t);
  const project = join(cwd, 'project');
  mkdirSync(project);
  const created = run(cwd, 'init', '--stack', 'view', '--dir', 'project');
  assert.equal(created.status, 0, created.stderr);
  const expected = expectedFor('view');
  assert.deepEqual([...readTree(project).keys()].sort(), [...expected.keys()].sort());
  writeFileSync(join(project, 'frontend/index.html'), '<main>Local changes</main>\n');
  const before = snapshot(project);

  const rerun = run(cwd, 'init', '--stack', 'full', '--dir', 'project');
  assert.equal(rerun.status, 2);
  assert.match(rerun.stderr, /not empty/);
  assert.deepEqual(snapshot(project), before, 'populated destination must stay intact');
});

test('init leaves no staging directory after success or refusal', (t) => {
  const cwd = workspace(t);
  assert.equal(run(cwd, 'init', '--stack', 'serve', '--dir', 'ok').status, 0);
  assert.deepEqual(stagingDirectories(cwd), []);
  assert.equal(run(cwd, 'init', '--stack', 'serve', '--dir', 'ok').status, 2);
  assert.deepEqual(stagingDirectories(cwd), []);
  assert.equal(run(cwd, 'init', '--stack', 'view', '--dir', 'nested/deeper').status, 0);
  assert.deepEqual(stagingDirectories(cwd), []);
});

test('init rejects unsafe or incomplete arguments without writing', (t) => {
  const root = workspace(t);
  const cwd = join(root, 'workspace');
  const outside = join(root, 'workspace-sibling');
  mkdirSync(cwd);
  mkdirSync(outside);
  writeFileSync(join(outside, 'keep.txt'), 'outside');
  const before = snapshot(outside);
  const cases = [
    ['init', '--dir', 'project'],
    ['init', '--stack', 'other', '--dir', 'project'],
    ['init', '--stack', 'view'],
    ['init', '--stack', 'view', '--dir', ''],
    ['init', '--stack', 'view', '--dir', ' \t '],
    ['init', '--stack', 'view', '--stack', 'full', '--dir', 'project'],
    ['init', '--stack', 'view', '--dir=first', '--dir', 'second'],
    ['init', '--stack', 'view', '--dir', 'project', '--unknown'],
    ['init', '--stack', 'view', '--dir', '.'],
    ['init', '--stack', 'view', '--dir', 'a/../b'],
    ['init', '--stack', 'view', '--dir', 'a\\..\\b'],
    ['init', '--stack', 'view', '--dir', '..'],
    ['init', '--stack', 'view', '--dir', join(outside, 'project')],
    ['init', '--stack', 'view', '--dir', 'project', 'extra'],
  ];
  for (const args of cases) {
    const result = run(cwd, ...args);
    assert.equal(result.status, 2, JSON.stringify(args) + ': ' + result.stderr);
    assert.equal(result.stdout, '', JSON.stringify(args));
    assert.deepEqual(readdirSync(cwd), [], JSON.stringify(args) + ' must not write');
    assert.deepEqual(snapshot(outside), before);
    assert.deepEqual(readdirSync(root).sort(), ['workspace', 'workspace-sibling']);
  }
});

test('init preserves symlink destinations, their targets and file parents', (t) => {
  const cwd = workspace(t);
  const target = join(cwd, 'target');
  const link = join(cwd, 'link');
  const dangling = join(cwd, 'dangling');
  const occupied = join(cwd, 'occupied');
  mkdirSync(target);
  writeFileSync(occupied, 'original');
  symlinkSync(target, link, 'junction');
  symlinkSync(join(cwd, 'missing'), dangling, 'junction');
  const linksBefore = [readlinkSync(link), readlinkSync(dangling)];

  for (const destination of ['link', 'link/child', 'dangling', 'occupied/child']) {
    const result = run(cwd, 'init', '--stack=full', '--dir', destination);
    assert.equal(result.status, 2, destination);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /non-directory or symlink/);
    assert.deepEqual([readlinkSync(link), readlinkSync(dangling)], linksBefore);
    assert.deepEqual(readdirSync(target), []);
    assert.equal(readFileSync(occupied, 'utf8'), 'original');
    assert.deepEqual(readdirSync(cwd).sort(), ['dangling', 'link', 'occupied', 'target']);
  }
});

test('init cleans staging after a template collides with the generated full-stack env file', (t) => {
  const cwd = workspace(t);
  const { entry, templates } = fixtureCLI(cwd);
  const templateEnv = join(templates, 'view', '.env');
  mkdirSync(join(templates, 'view'));
  mkdirSync(join(templates, 'serve'));
  writeFileSync(templateEnv, 'USER_SETTING=original\n');
  const parent = join(cwd, 'nested');
  mkdirSync(join(parent, 'empty'), { recursive: true });

  for (const destination of ['absent', 'empty']) {
    const result = invoke(entry, cwd, ['init', '--stack', 'full', '--dir', join('nested', destination)]);
    assert.equal(result.status, 3, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /EEXIST.*\.env/);
    assert.deepEqual(readdirSync(parent), ['empty']);
    assert.deepEqual(readdirSync(join(parent, 'empty')), []);
    assert.equal(readFileSync(templateEnv, 'utf8'), 'USER_SETTING=original\n');
  }
});
