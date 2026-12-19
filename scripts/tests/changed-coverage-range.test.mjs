import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  assertCommittedSources,
  collectRangeChangedLines,
  committedSource,
  compareDiffDirections,
  computeChangedCoverage,
  loadCoverage,
  parseArgs,
  parseUnifiedDiffSides,
  resolveRange,
  verifyDiffDirections,
} from '../changed-coverage.mjs';

const cli = resolve(import.meta.dirname, '..', 'changed-coverage.mjs');
const scratch = resolve(import.meta.dirname, '..', '..', '.ocf');
const COMMIT_DATE = '2020-01-01T00:00:00Z';
const COMMIT_MS = Date.parse(COMMIT_DATE);

function gitEnv() {
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(scratch, 'range-gitconfig'),
    GIT_AUTHOR_NAME: 'range',
    GIT_AUTHOR_EMAIL: 'range@example.test',
    GIT_COMMITTER_NAME: 'range',
    GIT_COMMITTER_EMAIL: 'range@example.test',
    GIT_AUTHOR_DATE: COMMIT_DATE,
    GIT_COMMITTER_DATE: COMMIT_DATE,
  };
  // Keep an enclosing coverage run able to record the CLI entry points it spawns.
  if (process.env.NODE_V8_COVERAGE) env.NODE_V8_COVERAGE = process.env.NODE_V8_COVERAGE;
  return env;
}

function rangeRepo(t) {
  mkdirSync(scratch, { recursive: true });
  const root = realpathSync(mkdtempSync(join(scratch, 'changed-cov-range-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = (args) => execFileSync('git', args, { cwd: root, env: gitEnv(), encoding: 'utf8' });
  const commit = (message) => {
    run(['add', '-A']);
    run(['commit', '-q', '-m', message]);
  };
  run(['init', '-q', '--template=']);
  run(['config', '--local', 'core.autocrlf', 'false']);
  run(['config', '--local', 'core.safecrlf', 'false']);
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src/a.ts'), 'one\ntwo\nthree\n');
  writeFileSync(join(root, 'src/stable.ts'), 'stable\n');
  commit('base');
  const base = run(['rev-parse', 'HEAD']).trim();
  writeFileSync(join(root, 'src/a.ts'), 'one\nTWO\nthree\nfour\n');
  writeFileSync(join(root, 'src/added.ts'), 'alpha\nbeta\n');
  writeFileSync(join(root, 'src/types.ts'), 'export interface Shape { id: string }\nexport type Id = string;\n');
  writeFileSync(join(root, 'src/notes.md'), 'docs\n');
  commit('head');
  const head = run(['rev-parse', 'HEAD']).trim();
  return { root, base, head, run };
}

function writeReport(root, name, files) {
  const path = join(root, '.ocf', name);
  mkdirSync(join(path, '..'), { recursive: true });
  const raw = {};
  for (const [file, statements] of Object.entries(files)) {
    const absolute = join(root, file);
    raw[absolute] = {
      path: absolute,
      statementMap: Object.fromEntries(statements.map((entry, index) => [String(index), {
        start: { line: entry.line, column: 0 }, end: { line: entry.line, column: 10 },
      }])),
      s: Object.fromEntries(statements.map((entry, index) => [String(index), entry.hits])),
      fnMap: {}, f: {}, branchMap: {}, b: {},
    };
  }
  writeFileSync(path, JSON.stringify(raw));
  return path;
}

function runCli(args, root) {
  const result = spawnSync(process.execPath, [cli, '--root', root, ...args], {
    cwd: root, env: gitEnv(), encoding: 'utf8', timeout: 60_000,
  });
  assert.ifError(result.error);
  return result;
}

test('range flags require --base and keep --head optional', () => {
  const opts = parseArgs(['--base', 'v1', '--verify-directions']);
  assert.equal(opts.base, 'v1');
  assert.equal(opts.head, null);
  assert.equal(opts.verifyDirections, true);
  assert.throws(() => parseArgs(['--head', 'v2']), /--head requires --base/);
  assert.throws(() => parseArgs(['--verify-directions']), /--verify-directions requires --base/);
});

test('a committed range excludes untracked and working-tree-only edits', (t) => {
  const { root, base, head } = rangeRepo(t);
  writeFileSync(join(root, 'src/untracked.ts'), 'never committed\n');
  const { changed, range } = collectRangeChangedLines(root, { base, head });
  assert.deepEqual([...changed.keys()].sort(), ['src/a.ts', 'src/added.ts', 'src/types.ts']);
  assert.deepEqual([...changed.get('src/a.ts')], [2, 4]);
  assert.deepEqual([...changed.get('src/added.ts')], [1, 2]);
  assert.equal(range.base, base);
  assert.equal(range.head, head);
  assert.equal(range.headTimeMs, COMMIT_MS);
});

test('range resolution rejects unknown and empty revisions', (t) => {
  const { root, base, head } = rangeRepo(t);
  assert.throws(() => resolveRange(root, { base: 'no-such-ref' }), /unknown base revision/);
  assert.throws(() => resolveRange(root, { base, head: 'no-such-ref' }), /unknown head revision/);
  assert.throws(() => resolveRange(root, { base: head, head }), /empty revision range/);
  assert.throws(() => resolveRange(root, { base: head }), /empty revision range/);
});

test('uncommitted edits to a measured file are refused, not silently measured', (t) => {
  const { root, base, head } = rangeRepo(t);
  const { changed } = collectRangeChangedLines(root, { base, head });
  assert.doesNotThrow(() => assertCommittedSources(root, head, [...changed.keys()]));
  writeFileSync(join(root, 'src/a.ts'), 'one\nTWO\nthree\nfour\nfive\n');
  assert.throws(() => assertCommittedSources(root, head, [...changed.keys()]),
    /refusing to mix committed and uncommitted sources: src\/a\.ts/);
});

test('committed source freshness is the head commit time', (t) => {
  const { root, base, head } = rangeRepo(t);
  const { changed, range } = collectRangeChangedLines(root, { base, head });
  const report = writeReport(root, 'range.json', {
    'src/a.ts': [{ line: 1, hits: 1 }, { line: 2, hits: 0 }, { line: 4, hits: 0 }],
    'src/added.ts': [{ line: 1, hits: 1 }, { line: 2, hits: 1 }],
  });
  const measure = () => computeChangedCoverage({
    root, changed, coverage: loadCoverage([report], root), sourceProvider: committedSource(root, range),
  });
  const fresh = measure();
  assert.deepEqual(fresh.measured, { coveredLines: 2, measurableLines: 4, ratioPct: 50 });
  assert.equal(fresh.status, 'below_threshold');
  assert.deepEqual(fresh.typeOnly.map(({ file }) => file), ['src/types.ts']);
  assert.deepEqual(fresh.files.find(({ file }) => file === 'src/a.ts').missingLines, [2, 4]);

  utimesSync(report, 100, 100);
  const stale = measure();
  assert.equal(stale.status, 'not_measured');
  assert.deepEqual(stale.unmeasured.map(({ file, reason }) => [file, reason]),
    [['src/a.ts', 'stale_report'], ['src/added.ts', 'stale_report']]);
});

test('a deleted file keeps its removed lines in both diff sides', () => {
  const diff = [
    'diff --git a/src/gone.ts b/src/gone.ts',
    'deleted file mode 100644',
    '--- a/src/gone.ts',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    '-first',
    '-second',
  ].join('\n');
  const sides = parseUnifiedDiffSides(diff);
  assert.deepEqual([...sides.added.get('src/gone.ts')], []);
  assert.deepEqual([...sides.removed.get('src/gone.ts')], [1, 2]);
});

test('deletion and edited rename preserve old line numbers without measuring absent files', (t) => {
  const { root, head: base, run } = rangeRepo(t);
  run(['rm', 'src/stable.ts']);
  run(['mv', 'src/a.ts', 'src/new name.ts']);
  writeFileSync(join(root, 'src/new name.ts'), 'one\nTWO\nthree\nchanged\n');
  run(['commit', '-qam', 'rename and remove']);
  const { changed, range } = collectRangeChangedLines(root, { base });
  assert.deepEqual([...changed.keys()], ['src/new name.ts']);
  assert.deepEqual([...changed.get('src/new name.ts')], [4]);
  assertCommittedSources(root, range.head, changed.keys());
  assert.equal(verifyDiffDirections(root, { base }).symmetric, true);
});

test('range flags reject missing values instead of selecting a different revision', () => {
  for (const args of [['--base'], ['--base', '--json'], ['--base', 'HEAD^', '--head']]) {
    assert.throws(() => parseArgs(args), /requires a revision/);
  }
});

test('diff direction comparison is set-based, not count-based', () => {
  const forward = { added: new Map([['f.ts', new Set([2, 4])]]), removed: new Map([['f.ts', new Set([2])]]) };
  const reverse = { added: new Map([['f.ts', new Set([2])]]), removed: new Map([['f.ts', new Set([2, 4])]]) };
  assert.deepEqual(compareDiffDirections(forward, reverse),
    { files: 1, addedLines: 2, removedLines: 1, symmetric: true, mismatches: [] });
  const sameCounts = { added: new Map([['f.ts', new Set([3])]]), removed: new Map([['f.ts', new Set([2])]]) };
  const broken = compareDiffDirections(forward, sameCounts);
  assert.equal(broken.symmetric, false);
  assert.deepEqual(broken.mismatches.map(({ file }) => file), ['f.ts']);
});

test('a real repository ranges symmetrically in both directions', (t) => {
  const { root, base, head } = rangeRepo(t);
  const verified = verifyDiffDirections(root, { base, head });
  assert.equal(verified.symmetric, true);
  assert.equal(verified.files, 4);
  assert.equal(verified.addedLines, 7);
  assert.equal(verified.removedLines, 1);
  assert.deepEqual(verified.mismatches, []);
});

test('CLI range mode is independent of report order and verifies both directions', (t) => {
  const { root, base, head } = rangeRepo(t);
  const first = writeReport(root, 'first.json', {
    'src/a.ts': [{ line: 1, hits: 1 }, { line: 2, hits: 1 }, { line: 4, hits: 1 }],
  });
  const second = writeReport(root, 'second.json', { 'src/added.ts': [{ line: 1, hits: 1 }, { line: 2, hits: 1 }] });
  const args = (reports) => ['--base', base, '--head', head, '--verify-directions', '--json'].concat(reports.flatMap((report) => ['--report', report]));
  const forward = runCli(args([first, second]), root);
  const reverse = runCli(args([second, first]), root);
  assert.equal(forward.status, 0, forward.stderr);
  assert.equal(reverse.status, 0, reverse.stderr);
  assert.deepEqual(JSON.parse(forward.stdout), JSON.parse(reverse.stdout));
  const parsed = JSON.parse(forward.stdout);
  assert.equal(parsed.status, 'pass');
  assert.equal(parsed.changedFiles, 3);
  assert.equal(parsed.range.head, head);
  assert.equal(parsed.directionVerification.symmetric, true);
  assert.deepEqual(parsed.typeOnly.map(({ file }) => file), ['src/types.ts']);

  const text = runCli(['--base', base, '--head', head, '--report', first, '--report', second, '--verify-directions'], root);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /range: [0-9a-f]+\.\.[0-9a-f]+ \(committed sources only\)/);
  assert.match(text.stdout, /diff directions: symmetric across 4 files/);
});

test('CLI range mode refuses a concurrently edited source and a head without a base', (t) => {
  const { root, base, head } = rangeRepo(t);
  const report = writeReport(root, 'guard.json', {
    'src/a.ts': [{ line: 2, hits: 1 }],
    'src/added.ts': [{ line: 1, hits: 1 }, { line: 2, hits: 1 }],
  });
  const dirty = runCli(['--base', base, '--head', head, '--report', report, '--json'], root);
  assert.equal(dirty.status, 0, dirty.stderr);
  writeFileSync(join(root, 'src/a.ts'), 'one\nTWO\nthree\nfour\nedited after the commit\n');
  const refused = runCli(['--base', base, '--head', head, '--report', report, '--json'], root);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /refusing to mix committed and uncommitted sources/);

  const orphan = runCli(['--head', head], root);
  assert.equal(orphan.status, 2);
  assert.match(orphan.stderr, /--head requires --base/);
});
