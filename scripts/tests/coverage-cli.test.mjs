import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import test from 'node:test';

const scripts = dirname(import.meta.dirname);
const scratch = join(dirname(scripts), '.ocf');
const source = 'packages/core/src/value.mjs';
const suite = join('tests', 'value.test.mjs');

function fixture(t, { fail = false } = {}) {
  mkdirSync(scratch, { recursive: true });
  const root = realpathSync(mkdtempSync(join(scratch, 'coverage-cli-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // Keep Git configuration and Node runner flags from the parent out of the fixture.
  const env = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(root, 'gitconfig') };
  execFileSync('git', ['init', '--quiet', '--template='], { cwd: root, env });
  execFileSync('git', ['config', '--local', 'core.autocrlf', 'false'], { cwd: root, env });
  execFileSync('git', ['config', '--local', 'core.safecrlf', 'false'], { cwd: root, env });
  // Let an enclosing coverage run observe the CLI entry points themselves.
  if (process.env.NODE_V8_COVERAGE) env.NODE_V8_COVERAGE = process.env.NODE_V8_COVERAGE;

  mkdirSync(join(root, 'packages/core/src'), { recursive: true });
  mkdirSync(join(root, 'packages/core/tests'));
  writeFileSync(join(root, source), [
    'export function value(enabled) {',
    '  if (enabled) {',
    '    return 1;',
    '  }',
    '  return 0;',
    '}',
    '',
  ].join('\n'));
  writeFileSync(join(root, 'packages/core', suite), [
    "import assert from 'node:assert/strict';",
    "import test from 'node:test';",
    "import { value } from '../src/value.mjs';",
    "test('fixture value', () => {",
    '  assert.equal(value(true), 1);',
    fail ? "  assert.fail('fixture assertion failed');" : '  assert.equal(value(false), 0);',
    '});',
    '',
  ].join('\n'));

  const reportDir = join(root, '.ocf', 'changed-cov-fixture');
  return {
    readReport: (name) => JSON.parse(readFileSync(join(reportDir, name), 'utf8')),
    nodeCoverage(command, status) {
      return run('node-coverage', status, command, '--packages', 'core', '--out', reportDir);
    },
    changedCoverage(status, ...args) {
      return run('changed-coverage', status, ...args);
    },
  };

  function run(name, status, ...args) {
    const result = spawnSync(process.execPath, [join(scripts, `${name}.mjs`), '--root', root, ...args], {
      cwd: root,
      env,
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(result.status, status, `${name}\n${result.stdout}\n${result.stderr}`);
    return result;
  }
}

test('node-coverage run and convert produce a report that changed-coverage discovers and passes', (t) => {
  const project = fixture(t);
  const run = project.nodeCoverage('run', 0);
  assert.match(run.stdout, /core: ok \(1 test files\)/);
  const [suiteRun] = project.readReport('runs.json');
  assert.equal(suiteRun.status, 'ok');
  assert.deepEqual(suiteRun.tests, [suite]);

  const summary = project.readReport('summary.json');
  assert.ok(summary.lcovCrossCheck.linesFound > 0);
  assert.equal(summary.lcovCrossCheck.ratioPct, 100);
  const collected = project.readReport('coverage-final.json');
  assert.equal(Object.keys(collected).length, 1);
  assert.match(Object.keys(collected)[0], /[\\/]src[\\/]value\.mjs$/);

  assert.match(project.nodeCoverage('convert', 0).stdout, /coverage-final\.json.*files: 1/);
  assert.deepEqual(project.readReport('coverage-final.json'), collected);

  const result = JSON.parse(project.changedCoverage(0, '--json').stdout);
  assert.equal(result.status, 'pass');
  assert.equal(result.changedFiles, 1);
  assert.equal(normalize(result.files[0].file), normalize(source));
  assert.equal(result.measured.ratioPct, 100);
  assert.deepEqual(result.reports.map(({ status }) => status), ['loaded']);
});

test('a failed fixture test preserves native coverage and changed-coverage reports zero hits', (t) => {
  const project = fixture(t, { fail: true });
  const run = project.nodeCoverage('run', 1);
  assert.match(run.stderr, /\[core\].*status=failed/);
  const [suiteRun] = project.readReport('runs.json');
  assert.equal(suiteRun.status, 'failed');
  assert.match(suiteRun.tail, /fixture assertion failed/);

  const result = project.changedCoverage(1);
  assert.match(result.stdout, /status: below_threshold/);
  assert.match(result.stdout.replaceAll('\\', '/'), /packages\/core\/src\/value\.mjs: \d+\/\d+ zero-hit lines/);
});

test('missing coverage yields actionable output and unsuccessful CLI exits', (t) => {
  const project = fixture(t);
  const conversion = project.nodeCoverage('convert', 2);
  assert.match(conversion.stderr, /node-coverage: no NODE_V8_COVERAGE json/);

  const result = project.changedCoverage(2);
  assert.match(result.stdout, /status: not_measured/);
  assert.match(result.stdout.replaceAll('\\', '/'), /packages\/core\/src\/value\.mjs: no_coverage_entry/);
  assert.match(result.stdout, /pnpm --filter @orangecode\/core coverage/);
});
