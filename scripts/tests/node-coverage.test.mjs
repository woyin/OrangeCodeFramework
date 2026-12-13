import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, normalize, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { computeChangedCoverage } from '../changed-coverage.mjs';
import {
  COVERAGE_ANALYSIS,
  COVERAGE_SOURCE,
  assertConvertibleInput,
  buildCoverageFinal,
  convertV8Dir,
  inScope,
  lineCountsFromSpans,
  lcovCrossCheckFor,
  mergeV8ProcessCoverage,
  offsetToPosition,
  parseArgs,
  parseLcovLineTotals,
  readV8Reports,
  runPackage,
  segmentsFromLineCounts,
  testFilesFor,
} from '../node-coverage.mjs';

const repoRoot = resolve(import.meta.dirname, '..', '..');
const SOURCE = ['const a = 1;', 'function f() {', '  return a;', '}', 'f();', ''].join('\n');

function tempRoot() {
  // Evidence stays inside the project's .ocf scratch area.
  const dir = mkdtempSync(resolve(repoRoot, '.ocf', 'node-coverage-test-'));
  mkdirSync(resolve(dir, 'packages', 'core', 'src'), { recursive: true });
  return dir;
}

function writeFixture(root, rel, source) {
  const path = resolve(root, rel);
  mkdirSync(resolve(path, '..'), { recursive: true });
  writeFileSync(path, source);
  return path;
}

function v8Report(path, ranges) {
  return {
    data: { result: [{ url: pathToFileURL(path).href, functions: [{ functionName: 'f', ranges }] }] },
    path: path + '.json',
  };
}

// Reads a line the way scripts/changed-coverage.mjs does: every segment spanning it.
function hitsForLine(entry, line) {
  return Object.entries(entry.statementMap)
    .filter(([, map]) => map.start.line <= line && line <= map.end.line)
    .map(([id]) => entry.s[id]);
}

test('offsetToPosition maps offsets to 1-based lines and 0-based columns', () => {
  assert.deepEqual(offsetToPosition(SOURCE, 0), { line: 1, column: 0 });
  assert.deepEqual(offsetToPosition(SOURCE, 12), { line: 1, column: 12 });
  assert.deepEqual(offsetToPosition(SOURCE, 13), { line: 2, column: 0 });
  assert.deepEqual(offsetToPosition(SOURCE, 28), { line: 3, column: 0 });
  assert.deepEqual(offsetToPosition(SOURCE, 30), { line: 3, column: 2 });
  assert.deepEqual(offsetToPosition(SOURCE, SOURCE.length + 99), { line: 6, column: 0 });
  assert.throws(() => offsetToPosition(SOURCE, -1), /invalid offset/);
  assert.throws(() => offsetToPosition(SOURCE, 1.5), /invalid offset/);
});

test('lineCountsFromSpans keeps the innermost range count, never a parent count', () => {
  const spans = [
    { startOffset: 0, endOffset: SOURCE.length, count: 5 },
    { startOffset: 13, endOffset: 40, count: 0 },
  ];
  const counts = lineCountsFromSpans(SOURCE, spans);
  assert.equal(counts[1], 5);
  assert.equal(counts[2], 0, 'inner unexecuted block must win over the hit parent');
  assert.equal(counts[3], 0);
  assert.equal(counts[5], 5);
  const narrow = lineCountsFromSpans(SOURCE, [{ startOffset: 13, endOffset: 40, count: 2 }]);
  assert.equal(narrow[1], null, 'lines outside every range are not executable');
  assert.equal(narrow[2], 2);
});

test('a zero-count interval does not override executed code beside it on the same line', () => {
  const source = 'if (ready) run();\n';
  const counts = lineCountsFromSpans(source, [
    { startOffset: 0, endOffset: source.length, count: 3 },
    { startOffset: source.indexOf('run'), endOffset: source.indexOf('\n'), count: 0 },
  ]);
  assert.equal(counts[1], 3);
});

test('wrapping punctuation, whitespace and comments do not cover unexecuted code', () => {
  const source = '( /* comment\n * continued */ run() );\n';
  const counts = lineCountsFromSpans(source, [
    { startOffset: 0, endOffset: source.length, count: 3 },
    { startOffset: source.indexOf('run'), endOffset: source.indexOf(' );'), count: 0 },
  ]);
  assert.equal(counts[2], 0);
});

test('segmentsFromLineCounts emits contiguous same-count runs with real line bounds', () => {
  const counts = [null, 1, 1, 1, 0, 1, null];
  assert.deepEqual(segmentsFromLineCounts(SOURCE, counts), [
    { count: 1, start: { line: 1, column: 0 }, end: { line: 3, column: 11 } },
    { count: 0, start: { line: 4, column: 0 }, end: { line: 4, column: 1 } },
    { count: 1, start: { line: 5, column: 0 }, end: { line: 5, column: 4 } },
  ]);
});

test('mergeV8ProcessCoverage keeps one entry per process and ignores non-project urls', () => {
  const root = tempRoot();
  try {
    const file = writeFixture(root, 'packages/core/src/sample.ts', SOURCE);
    const other = writeFixture(root, 'benchmarks/skip.mjs', 'x');
    const reports = [
      v8Report(file, [{ startOffset: 0, endOffset: 12, count: 2 }]),
      {
        data: {
          result: [
            { url: pathToFileURL(file).href, functions: [{ ranges: [{ startOffset: 0, endOffset: 12, count: 3 }, { startOffset: 5, endOffset: 5, count: 1 }] }] },
            { url: 'node:internal/fs', functions: [] },
            { url: pathToFileURL(other).href, functions: [{ ranges: [{ startOffset: 0, endOffset: 1, count: 1 }] }] },
          ],
        },
        path: 'second.json',
      },
    ];
    const merged = mergeV8ProcessCoverage(reports, { root });
    assert.deepEqual([...merged.keys()], ['packages/core/src/sample.ts']);
    const entries = merged.get('packages/core/src/sample.ts').entries;
    assert.equal(entries.length, 2, 'ranges stay inside the process entry that reported them');
    assert.deepEqual(entries.map((entry) => entry.ranges.length), [1, 1], 'zero-width ranges are dropped');
    assert.deepEqual(entries.map((entry) => entry.ranges[0].count), [2, 3], 'no cross-process sum');
    assert.throws(() => mergeV8ProcessCoverage([{ path: 'bad.json', data: {} }], { root }), /malformed coverage report/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('buildCoverageFinal is labelled as a V8 line projection, not Istanbul statements', () => {
  const root = tempRoot();
  try {
    const file = writeFixture(root, 'packages/core/src/sample.ts', SOURCE);
    const merged = mergeV8ProcessCoverage([v8Report(file, [{ startOffset: 0, endOffset: SOURCE.length, count: 4 }])], { root });
    const final = buildCoverageFinal(merged);
    const entry = final[file];
    assert.equal(entry.x_coverageSource, COVERAGE_SOURCE);
    assert.equal(entry.x_coverageAnalysis, COVERAGE_ANALYSIS);
    assert.equal(entry.x_processEntries, 1);
    assert.deepEqual(entry.fnMap, {});
    assert.deepEqual(entry.branchMap, {});
    assert.deepEqual(Object.values(entry.s), [4]);
    assert.deepEqual(entry.statementMap[0], { start: { line: 1, column: 0 }, end: { line: 5, column: 4 } }, 'endOffset is exclusive');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('scripts/changed-coverage.mjs consumes the report and honours inner-block zeros', () => {
  const root = tempRoot();
  try {
    const file = writeFixture(root, 'packages/core/src/sample.ts', SOURCE);
    const merged = mergeV8ProcessCoverage(
      [v8Report(file, [{ startOffset: 0, endOffset: SOURCE.length, count: 3 }, { startOffset: 13, endOffset: 40, count: 0 }])],
      { root },
    );
    const coverageFinal = buildCoverageFinal(merged);
    const coverage = {
      byFile: new Map([['packages/core/src/sample.ts', { report: resolve(root, 'coverage-final.json'), reportMtime: Number.MAX_SAFE_INTEGER, entry: coverageFinal[file] }]]),
      reports: [{ path: 'coverage-final.json', status: 'loaded' }],
    };
    const changed = new Map([['packages/core/src/sample.ts', new Set([1, 3, 5])]]);
    const result = computeChangedCoverage({ root: resolve(root), changed, coverage });
    assert.equal(result.files[0].measurable, 3);
    assert.equal(result.files[0].covered, 2);
    assert.deepEqual(result.files[0].missingLines, [3], 'unexecuted inner block line must stay uncovered');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Minimal counterexample for the cross-process bug: merging ranges first, then taking
// the innermost range, lets process A's explicit zero-count inner range override the
// fact that process B ran that block (V8 omits nested ranges whose count equals the
// enclosing range, so "no child range" means "ran as often as the parent").
test('a process that omits a nested range still covers the line another process missed', () => {
  const root = tempRoot();
  try {
    const file = writeFixture(root, 'packages/core/src/sample.ts', SOURCE);
    const outer = { startOffset: 0, endOffset: SOURCE.length };
    const inner = { startOffset: 13, endOffset: 40 };
    const a = v8Report(file, [{ ...outer, count: 5 }, { ...inner, count: 0 }]);
    const b = v8Report(file, [{ ...outer, count: 1 }]);
    const entry = buildCoverageFinal(mergeV8ProcessCoverage([a, b], { root }))[file];
    assert.ok(hitsForLine(entry, 3).some((hits) => hits > 0), 'process B executed line 3, so it must stay covered');
    assert.ok(hitsForLine(entry, 1).some((hits) => hits > 0), 'both processes executed line 1');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('lineCountsFromSpans treats endOffset as exclusive', () => {
  const counts = lineCountsFromSpans('a();\nb();\n', [{ startOffset: 0, endOffset: 5, count: 1 }]);
  assert.equal(counts[1], 1);
  assert.equal(counts[2], null, 'a range that stops at a line start must not claim the next line');
});

test('several fragments on one line take the largest measured count, never a sum', () => {
  const counts = lineCountsFromSpans('a(); b();\n', [
    { startOffset: 0, endOffset: 4, count: 1 },
    { startOffset: 5, endOffset: 9, count: 3 },
  ]);
  assert.equal(counts[1], 3, 'line count is a measured fragment count, not 1 + 3');
});

test('cross-process line counts stay a single process count instead of accumulating', () => {
  const root = tempRoot();
  try {
    const file = writeFixture(root, 'packages/core/src/sample.ts', SOURCE);
    const range = { startOffset: 0, endOffset: SOURCE.length };
    const reports = [v8Report(file, [{ ...range, count: 2 }]), v8Report(file, [{ ...range, count: 3 }])];
    const entry = buildCoverageFinal(mergeV8ProcessCoverage(reports, { root }))[file];
    assert.deepEqual(hitsForLine(entry, 1), [3], 'two processes running the line twice and three times is not 5');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('LCOV and text inputs are refused so line hits cannot pose as statement spans', () => {
  assert.throws(() => assertConvertibleInput('coverage.lcov.info'), /cannot stand in for statement spans/);
  assert.throws(() => assertConvertibleInput('report.lcov'), /cannot stand in for statement spans/);
  assert.throws(() => assertConvertibleInput('report.txt'), /cannot stand in for statement spans/);
  assert.throws(() => assertConvertibleInput('report.jsonl'), /not a NODE_V8_COVERAGE json file/);
  assert.doesNotThrow(() => assertConvertibleInput('coverage-1-0.json'));
  const reports = readV8Reports(resolve(repoRoot, '.ocf', 'definitely-missing-node-coverage-dir'));
  assert.deepEqual(reports, []);
});

test('parseLcovLineTotals reads LF/LH per source file', () => {
  const text = ['SF:a.ts', 'DA:1,1', 'LF:4', 'LH:3', 'end_of_record', 'SF:b.ts', 'LF:2', 'LH:0', 'end_of_record', ''].join('\n');
  const totals = parseLcovLineTotals(text);
  assert.deepEqual(totals.byFile['a.ts'], { lf: 4, lh: 3 });
  assert.equal(totals.linesFound, 6);
  assert.equal(totals.linesHit, 3);
  assert.equal(totals.ratioPct, 50);
});

test('lcovCrossCheckFor scopes native lcov to project packages only', () => {
  const outDir = mkdtempSync(resolve(repoRoot, '.ocf', 'node-coverage-test-'));
  try {
    writeFileSync(
      resolve(outDir, 'core.lcov.info'),
      ['SF:src/hit.ts', 'LF:10', 'LH:9', 'end_of_record', 'SF:../../node_modules/dep/index.js', 'LF:99', 'LH:0', 'end_of_record', ''].join('\n'),
    );
    const totals = lcovCrossCheckFor({ root: repoRoot, outDir, packages: ['core'] });
    assert.equal(totals.linesFound, 10);
    assert.equal(totals.linesHit, 9);
    assert.equal(totals.ratioPct, 90);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('convertV8Dir writes a report that changed-coverage can load', () => {
  const root = tempRoot();
  const v8Dir = resolve(root, 'v8');
  try {
    mkdirSync(v8Dir, { recursive: true });
    const file = writeFixture(root, 'packages/core/src/sample.ts', SOURCE);
    writeFileSync(resolve(v8Dir, 'coverage-1-0.json'), JSON.stringify({ result: [{ url: pathToFileURL(file).href, functions: [{ ranges: [{ startOffset: 0, endOffset: 12, count: 1 }] }] }] }));
    const outFile = resolve(root, 'coverage-final.json');
    const result = convertV8Dir({ root, v8Dir, outFile });
    assert.equal(result.reports, 1);
    const loaded = JSON.parse(readFileSync(outFile, 'utf8'));
    assert.equal(Object.keys(loaded).length, 1);
    assert.equal(loaded[file].x_coverageSource, COVERAGE_SOURCE);
    assert.throws(() => convertV8Dir({ root, v8Dir: resolve(root, 'empty'), outFile }), /no NODE_V8_COVERAGE json/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('parseArgs, inScope and testFilesFor keep the collector pointed at real package tests', () => {
  const opts = parseArgs(['run', '--out', '.ocf/x', '--packages', 'core, cli ', '--quiet']);
  assert.equal(opts.command, 'run');
  assert.deepEqual(opts.packages, ['core', 'cli']);
  assert.equal(opts.log, false);
  assert.throws(() => parseArgs(['run', '--nope']), /unknown argument/);
  assert.equal(inScope('packages/core/src/x.ts', ['core']), true);
  assert.equal(inScope('packages/corefoo/src/x.ts', ['core']), false);
  assert.equal(inScope('benchmarks/x.mjs', ['core']), false);
  const coreTests = testFilesFor(repoRoot, 'core');
  assert.ok(coreTests.length > 0);
  assert.ok(coreTests.every((f) => normalize(f).startsWith(`tests${sep}`) && /\.test\.ts$/.test(f)));
  assert.ok(testFilesFor(repoRoot, 'create-ocf').includes(join('tests', 'scaffold-cli.test.mjs')));
  const m0Tests = testFilesFor(repoRoot, 'm0');
  assert.ok(m0Tests.includes(join('scripts', 'tests', 'node-coverage.test.mjs')));
  assert.ok(m0Tests.includes(join('benchmarks', 'evaluator', 'evaluator.test.mjs')));
});

test('M0 collects native V8 reports and scopes both outputs to production modules', () => {
  const root = tempRoot();
  try {
    const script = writeFixture(root, 'scripts/sample.mjs', 'export const value = 1;\n');
    const evaluator = writeFixture(root, 'benchmarks/evaluator/sample.mjs', 'export const value = 2;\n');
    writeFixture(root, 'scripts/tests/sample.test.mjs', "import '../sample.mjs';\nimport '../../benchmarks/other.mjs';\n");
    writeFixture(root, 'benchmarks/evaluator/sample.test.mjs', "import './sample.mjs';\nimport '../analysis/frontend-measure.mjs';\nimport '../analysis/runtime-campaign.mjs';\nimport '../analysis/sample.test.mjs';\n");
    const frontend = writeFixture(root, 'benchmarks/analysis/frontend-measure.mjs', 'export const value = 4;\n');
    const runtime = writeFixture(root, 'benchmarks/analysis/runtime-campaign.mjs', 'export const value = 5;\n');
    writeFixture(root, 'benchmarks/analysis/sample.test.mjs', 'export const value = 6;\n');
    writeFixture(root, 'benchmarks/other.mjs', 'export const value = 3;\n');
    const outDir = resolve(root, 'out');
    const run = runPackage({ root, pkg: 'm0', outDir, log: false });
    assert.equal(run.status, 'ok', run.tail);
    assert.deepEqual([...run.tests].sort(), [
      join('benchmarks', 'evaluator', 'sample.test.mjs'),
      join('scripts', 'tests', 'sample.test.mjs'),
    ]);
    const { coverageFinal } = convertV8Dir({
      root, v8Dir: resolve(outDir, 'v8'), outFile: resolve(outDir, 'coverage-final.json'), packages: ['m0'],
    });
    assert.deepEqual(Object.keys(coverageFinal).sort(), [frontend, runtime, evaluator, script]);
    const lcov = lcovCrossCheckFor({ root, outDir, packages: ['m0'] });
    assert.equal(lcov.linesFound, 4);
    assert.equal(lcov.linesHit, 4);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
