import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { computeChangedCoverage, loadCoverage, parseArgs, parseUnifiedDiff } from '../changed-coverage.mjs';

function tempRepo(t) {
  const fixtures = join(import.meta.dirname, '..', '..', '.ocf');
  mkdirSync(fixtures, { recursive: true });
  const root = mkdtempSync(join(fixtures, 'changed-cov-test-'));
  t?.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeReport(root, files, reportPath = join(root, 'coverage', 'coverage-final.json')) {
  mkdirSync(join(reportPath, '..'), { recursive: true });
  const raw = {};
  for (const [file, statements] of Object.entries(files)) {
    raw[join(root, file)] = {
      path: join(root, file),
      statementMap: Object.fromEntries(statements.map((s, i) => [String(i), { start: { line: s.line, column: 0 }, end: { line: s.endLine ?? s.line, column: 10 } }])),
      s: Object.fromEntries(statements.map((s, i) => [String(i), s.hits])),
      fnMap: {}, f: {}, branchMap: {}, b: {},
    };
  }
  writeFileSync(reportPath, JSON.stringify(raw));
  return reportPath;
}

test('parseArgs accepts documented flags', () => {
  const opts = parseArgs(['--root', '/tmp/x', '--min', '97', '--json']);
  assert.equal(opts.root, resolve('/tmp/x'));
  assert.equal(opts.min, 97);
  assert.equal(opts.json, true);
  assert.throws(() => parseArgs(['--bogus']), /unknown argument/);
});

test('parseUnifiedDiff keeps new-side added ranges only', () => {
  const diff = [
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,3 +1,4 @@',
    ' context', '-old', '-old', '+new', '+new', '+new',
    '@@ -10 +11,2 @@',
    '-old', '+new', '+new',
    '--- /dev/null',
    '+++ b/src/new.ts',
  ].join('\n');
  const changed = parseUnifiedDiff(diff);
  assert.deepEqual([...changed.get('src/a.ts')], [2, 3, 4, 11, 12]);
  assert.deepEqual([...changed.get('src/new.ts')], []);
});

test('measured coverage counts only changed lines mapped to statements', () => {
  const root = tempRepo();
  try {
    for (const file of ['src/a.ts', 'src/b.ts', 'src/c.ts']) {
      mkdirSync(join(root, 'src'), { recursive: true });
      writeFileSync(join(root, file), 'x\n'.repeat(5));
    }
    const report = writeReport(root, {
      'src/a.ts': [{ line: 1, hits: 1 }, { line: 2, hits: 0 }],
      'src/b.ts': [{ line: 1, hits: 0 }],
    });
    const future = Date.now() / 1000 + 60;
    for (const file of ['src/a.ts', 'src/b.ts', 'src/c.ts']) utimesSync(join(root, file), future - 120, future - 120);
    const coverage = loadCoverage([report], root);
    const changed = new Map([
      ['src/a.ts', new Set([1, 2, 3])],
      ['src/b.ts', new Set([1])],
      ['src/c.ts', new Set([1])],
    ]);
    const result = computeChangedCoverage({ root, changed, coverage, min: 95 });
    assert.equal(result.measured.measurableLines, 3);
    assert.equal(result.measured.coveredLines, 1);
    assert.equal(result.measured.ratioPct, 33.33);
    assert.equal(result.status, 'not_measured');
    assert.deepEqual(result.files.map((f) => f.file), ['src/a.ts', 'src/b.ts']);
    assert.deepEqual(result.files[0].missingLines, [2]);
    assert.deepEqual(result.files[0].unmappedLines, [3]);
    assert.deepEqual(result.unmeasured, [{ file: 'src/c.ts', changedLines: 1, reason: 'no_coverage_entry' }]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('stale reports and statement-less reports are unmeasured, never passing', () => {
  const root = tempRepo();
  try {
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'a.ts'), 'x\n');
    writeFileSync(join(root, 'src', 'b.ts'), 'x\n');
    const report = writeReport(root, { 'src/a.ts': [{ line: 1, hits: 1 }] });
    const past = Date.now() / 1000 - 3600;
    utimesSync(report, past, past);
    const coverage = loadCoverage([report], root);
    const changed = new Map([['src/a.ts', new Set([1])], ['src/b.ts', new Set([1])]]);
    const result = computeChangedCoverage({ root, changed, coverage, min: 95 });
    assert.equal(result.status, 'not_measured');
    assert.deepEqual(result.unmeasured.map((u) => [u.file, u.reason]), [
      ['src/a.ts', 'stale_report'],
      ['src/b.ts', 'no_coverage_entry'],
    ]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('CLI end-to-end: staged and untracked files, measured pass', () => {
  const root = tempRepo();
  try {
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'a.ts'), 'one\ntwo\n');
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['config', '--local', 'core.autocrlf', 'false'], { cwd: root });
    execFileSync('git', ['config', '--local', 'core.safecrlf', 'false'], { cwd: root });
    execFileSync('git', ['add', '.'], { cwd: root });
    writeFileSync(join(root, 'src', 'a.ts'), 'one\ntwo-changed\n');
    writeFileSync(join(root, 'src', 'new.ts'), 'fresh\n');
    writeFileSync(join(root, 'src', 'index.ts'), 'export { value as alias } from "./a";\nexport type { Options } from "./a";\n');
    utimesSync(join(root, 'src', 'index.ts'), 200, 200);
    const report = writeReport(root, {
      'src/a.ts': [{ line: 1, hits: 1 }, { line: 2, hits: 1 }],
      'src/new.ts': [{ line: 1, hits: 1 }],
      'src/index.ts': [],
    });
    const future = Date.now() / 1000 + 60;
    for (const file of ['src/a.ts', 'src/new.ts']) utimesSync(join(root, file), future - 120, future - 120);
    const run = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'changed-coverage.mjs'), '--root', root, '--report', report, '--json'], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const parsed = JSON.parse(run.stdout);
    assert.equal(parsed.status, 'pass');
    assert.equal(parsed.changedFiles, 3);
    assert.deepEqual(parsed.noLocalInstrumentationPoints, [{ file: 'src/index.ts', changedLines: 2 }]);
    assert.match(parsed.noLocalInstrumentationPointsNote, /module dependencies.*not verified/i);
    assert.deepEqual(parsed.typeOnly, []);
    const text = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'changed-coverage.mjs'), '--root', root, '--report', report], { encoding: 'utf8' });
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /no local instrumentation points.*module dependencies.*not verified/i);
    assert.equal(parsed.measured.coveredLines, 3);
    assert.equal(parsed.measured.measurableLines, 3);
  } finally { rmSync(root, { recursive: true, force: true }); }
});


test('added header-like text stays inside its hunk', () => {
  const diff = ['--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1 +1,2 @@', '-old', '+++ other', '+next', '@@ -5 +6 @@', '-old', '+new'].join('\n');
  assert.deepEqual([...parseUnifiedDiff(diff)].map(([file, lines]) => [file, [...lines]]), [['src/a.ts', [1, 2, 6]]]);
});

test('fresh reports merge by line in either order and keep zero hits', (t) => {
  const root = tempRepo(t);
  const file = 'source.ts';
  writeFileSync(join(root, file), 'run();\n\n/* comment\n * continues */\nmiss(); // code\nalso();\n');
  utimesSync(join(root, file), 200, 200);
  const broad = writeReport(root, { [file]: [{ line: 1, endLine: 5, hits: 0 }] }, join(root, 'broad.json'));
  const partial = writeReport(root, { [file]: [{ line: 1, hits: 1 }, { line: 6, hits: 1 }] }, join(root, 'partial.json'));
  const stale = writeReport(root, { [file]: [{ line: 5, hits: 1 }] }, join(root, 'stale.json'));
  const empty = writeReport(root, { [file]: [] }, join(root, 'empty.json'));
  utimesSync(stale, 100, 100);
  const changed = new Map([[file, new Set([1, 2, 3, 4, 5, 6])]]);
  const run = (paths) => computeChangedCoverage({ root, changed, coverage: loadCoverage(paths, root) });
  const paths = [stale, empty, broad, partial];
  const forward = run(paths);
  assert.deepEqual(forward, run(paths.toReversed()));
  assert.deepEqual(forward.measured, { coveredLines: 2, measurableLines: 3, ratioPct: 66.67 });
  assert.deepEqual(forward.files[0].missingLines, [5]);
  assert.equal(forward.status, 'below_threshold');
  assert.equal(run([stale, empty]).unmeasured[0].reason, 'empty_statement_map');
});

test('compiler-proven type modules are listed separately while runtime files need evidence', (t) => {
  const root = tempRepo(t);
  const sources = {
    'generated/api.ts': 'export interface Paths {}\nexport type Id = string;\n',
    'protocol.ts': 'import type { Paths } from "./generated/api";\nexport type { Paths };\n',
    'runtime.ts': 'import "./side-effect";\n',
    'enum.ts': 'export enum Status { Ready }\n',
    'malformed.ts': 'export type Broken = ;\n',
    'comments.ts': '/* only a comment */\n',
    'unmapped.ts': 'old();\nnewCode();\n',
  };
  mkdirSync(join(root, 'generated'));
  for (const [file, text] of Object.entries(sources)) writeFileSync(join(root, file), text);
  utimesSync(join(root, 'unmapped.ts'), 100, 100);
  const report = writeReport(root, { 'unmapped.ts': [{ line: 1, hits: 1 }] });
  const missing = join(root, 'missing.json');
  const changed = new Map(Object.keys(sources).map((file) => [file, new Set([file === 'unmapped.ts' ? 2 : 1])]));
  const result = computeChangedCoverage({ root, changed, coverage: loadCoverage([report, missing], root) });
  assert.deepEqual(result.typeOnly.map(({ file }) => file), ['generated/api.ts', 'protocol.ts']);
  assert.deepEqual(result.unmeasured.map(({ file, reason }) => [file, reason]), [
    ['enum.ts', 'no_coverage_entry'], ['malformed.ts', 'no_coverage_entry'], ['runtime.ts', 'no_coverage_entry'], ['unmapped.ts', 'no_changed_statements'],
  ]);
  assert.equal(result.reports.find(({ path }) => path === missing).status, 'missing');
  assert.equal(result.status, 'not_measured');
  assert.equal(result.measured.ratioPct, null);
  assert.deepEqual(result.triviaOnly, [{ file: 'comments.ts', changedLines: 1 }]);
});

test('empty statement maps require fresh evidence and exclusively explicit static re-exports', (t) => {
  const root = tempRepo(t);
  const reExport = 'export { value } from "./dependency";\n';
  const cases = [
    ['runtime.ts', reExport + 'run();\n', [], 'empty_statement_map'],
    ['wildcard.ts', 'export * from "./dependency";\n', [], 'empty_statement_map'],
    ['side-effect.ts', 'import "./side-effect";\n' + reExport, [], 'empty_statement_map'],
    ['malformed.ts', reExport + 'export { broken from "./dependency";\n', [], 'empty_statement_map'],
    ['mapped.ts', reExport, [{ line: 2, hits: 1 }], 'no_changed_statements'],
    ['stale.ts', reExport, [], 'stale_report'],
    ['missing.ts', reExport, null, 'no_coverage_entry'],
  ];
  for (const [file, source, statements, reason] of cases) {
    writeFileSync(join(root, file), source);
    utimesSync(join(root, file), 200, 200);
    const report = writeReport(root, statements === null ? {} : { [file]: statements });
    if (reason === 'stale_report') utimesSync(report, 100, 100);
    const changed = new Map([[file, new Set([1])]]);
    const result = computeChangedCoverage({ root, changed, coverage: loadCoverage([report], root) });
    assert.equal(result.status, 'not_measured', file);
    assert.equal(result.unmeasured[0]?.reason, reason, file);
    assert.deepEqual(result.noLocalInstrumentationPoints, [], file);
  }
});

test('legacy single-entry coverage API retains explicit zero hits', (t) => {
  const root = tempRepo(t);
  const file = 'legacy.js';
  writeFileSync(join(root, file), 'run();\n');
  const report = writeReport(root, { [file]: [{ line: 1, hits: 0 }] });
  utimesSync(join(root, file), 100, 100);
  const { byFile, reports } = loadCoverage([report], root);
  const changed = new Map([[file, new Set([1])]]);
  const result = computeChangedCoverage({ root, changed, coverage: { byFile, reports } });
  assert.equal(result.status, 'below_threshold');
  assert.deepEqual(result.files[0].missingLines, [1]);
  byFile.get(file).entry.s = {};
  const noHits = computeChangedCoverage({ root, changed, coverage: { byFile, reports } });
  assert.equal(noHits.status, 'not_measured');
  assert.equal(noHits.measured.measurableLines, 0);
});

test('Vue comment and blank lines are excluded without dropping zero-hit code', (t) => {
  const root = tempRepo(t);
  const file = 'Component.vue';
  writeFileSync(join(root, file), [
    '<!-- component comment -->',
    '<script setup lang="ts">',
    '// script comment',
    'const label = "// text";',
    '',
    '</script>',
    '<template>',
    '  <!-- template comment -->',
    '  <div>{{ label }}</div>',
    '</template>',
    '',
  ].join('\n'));
  utimesSync(join(root, file), 100, 100);
  const report = writeReport(root, { [file]: [{ line: 1, endLine: 10, hits: 0 }] });
  const changed = new Map([[file, new Set([1, 3, 4, 5, 8, 9])]]);
  const result = computeChangedCoverage({ root, changed, coverage: loadCoverage([report], root) });
  assert.deepEqual(result.files[0].missingLines, [4, 9]);
  assert.deepEqual(result.measured, { coveredLines: 0, measurableLines: 2, ratioPct: 0 });
});

