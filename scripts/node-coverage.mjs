#!/usr/bin/env node
// Node 24 native coverage collection for @orangecode/{core,cli,create-ocf} and the M0 tools.
//
// Provenance contract — read before trusting any number produced here:
//  1. Hit counts come only from NODE_V8_COVERAGE block-range records written by the
//     child processes that actually executed the test files. Nothing is synthesised.
//  2. Coverage is a V8 *line projection*: each process entry is projected to lines on
//     its own, then entries are merged per line. Ranges are never merged across
//     processes before projection, because V8 omits a nested range whose count equals
//     its enclosing range, so that omission carries meaning inside one process only.
//  3. coverage-final.json is Istanbul-*shaped* only so scripts/changed-coverage.mjs can
//     read it. statementMap entries are line segments, NOT Istanbul-instrumented
//     statements. Each line is measured; each count is a measured single-process count.
//  4. The native test reporter's LCOV output is kept for humans and is refused as an
//     input to this converter, so line-hit data can never masquerade as statement spans.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const COVERAGE_SOURCE = 'v8-block-range';
export const COVERAGE_ANALYSIS = 'v8-line-projection';
export const DEFAULT_PACKAGES = ['core', 'cli', 'create-ocf', 'm0'];
const M0_SOURCE_DIRS = ['scripts', 'benchmarks/evaluator', 'benchmarks/analysis'];
const SKIP_DIR = /(^|\/)(node_modules|\.git|dist|coverage|\.ocf)(\/|$)/;

export function parseArgs(argv) {
  const opts = { root: process.cwd(), out: null, packages: [...DEFAULT_PACKAGES], command: null, log: true };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === 'run' || arg === 'convert') opts.command = arg;
    else if (arg === '--root') opts.root = resolve(argv[++i]);
    else if (arg === '--out') opts.out = resolve(argv[++i]);
    else if (arg === '--packages') opts.packages = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (arg === '--quiet') opts.log = false;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error('unknown argument: ' + arg);
  }
  return opts;
}

// V8 coverage offsets are UTF-16 code-unit indexes into the file as loaded.
export function offsetToPosition(source, offset) {
  if (!Number.isInteger(offset) || offset < 0) throw new Error('invalid offset: ' + offset);
  let line = 1;
  let lastNewline = -1;
  const limit = Math.min(offset, source.length);
  for (let i = 0; i < limit; i += 1) {
    if (source.charCodeAt(i) === 10) { line += 1; lastNewline = i; }
  }
  return { line, column: limit - lastNewline - 1 };
}

export function isProjectFile(url, root) {
  if (!url.startsWith('file://')) return false;
  const path = fileURLToPath(url);
  const rel = relative(root, path);
  if (rel.startsWith('..') || rel === '') return false;
  return !SKIP_DIR.test(rel.split(sep).join('/'));
}

export function inScope(relPath, packages) {
  if (SKIP_DIR.test(relPath) || /(^|\/)(tests?|__tests__)\/|\.(test|spec|pw)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/.test(relPath)) return false;
  return packages.some((pkg) => {
    const dirs = pkg === 'm0' ? M0_SOURCE_DIRS : ['packages/' + pkg];
    return dirs.some((dir) => relPath.startsWith(dir + '/'));
  });
}

// Refuse LCOV / text reports: they only carry per-line hit counts, never statement spans.
export function assertConvertibleInput(path) {
  if (/\.(info|lcov|txt)$/i.test(path)) {
    throw new Error('refusing ' + path + ': LCOV/text line hits cannot stand in for statement spans; pass NODE_V8_COVERAGE json');
  }
  if (!path.endsWith('.json')) throw new Error('not a NODE_V8_COVERAGE json file: ' + path);
}

export function readV8Reports(v8Dir) {
  if (!existsSync(v8Dir)) return [];
  const reports = [];
  for (const name of readdirSync(v8Dir).filter((n) => n.endsWith('.json')).sort()) {
    const file = resolve(v8Dir, name);
    assertConvertibleInput(file);
    reports.push({ path: file, data: JSON.parse(readFileSync(file, 'utf8')) });
  }
  return reports;
}

// Group each process's V8 entry per file WITHOUT merging their ranges. A range means
// only what its own entry means: V8 emits a nested range only when its count differs
// from the enclosing range, so a missing child range says "this block ran as often as
// its parent" in that process. Merging ranges first would import one process's explicit
// zero-count block into another process's coverage; project per entry (lineCountsFromSpans),
// then merge lines (mergeLineCounts).
export function mergeV8ProcessCoverage(reports, { root, packages = DEFAULT_PACKAGES, sources = new Map() } = {}) {
  const byFile = new Map();
  const loadSource = (path) => {
    if (!sources.has(path)) sources.set(path, readFileSync(path, 'utf8'));
    return sources.get(path);
  };
  for (const report of reports) {
    const results = report?.data?.result;
    if (!Array.isArray(results)) throw new Error('malformed coverage report (no result[]): ' + report.path);
    for (const entry of results) {
      if (!isProjectFile(entry.url, root)) continue;
      const path = fileURLToPath(entry.url);
      const rel = relative(root, path).split(sep).join('/');
      if (!inScope(rel, packages)) continue;
      let source;
      try { source = loadSource(path); } catch { continue; }
      const ranges = [];
      for (const fn of entry.functions ?? []) {
        for (const range of fn.ranges ?? []) {
          const { startOffset, endOffset, count } = range;
          if (!(endOffset > startOffset) || typeof count !== 'number') continue;
          ranges.push({ startOffset, endOffset, count });
        }
      }
      if (ranges.length === 0) continue;
      if (!byFile.has(rel)) byFile.set(rel, { path, source, entries: [] });
      byFile.get(rel).entries.push({ report: report.path, ranges });
    }
  }
  return byFile;
}

// Line-start offsets of a source; V8 offsets are UTF-16 code-unit indexes.
export function lineStartOffsets(source) {
  const starts = [0];
  for (let i = 0; i < source.length; i += 1) if (source.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

// 0-based line index of an offset, by binary search over sorted line starts.
function lineIndexOfOffset(starts, offset) {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (starts[mid] <= offset) low = mid;
    else high = mid - 1;
  }
  return low;
}

// Mask comments without shifting the UTF-16 offsets. Keep quoted text intact so
// comment markers inside strings do not hide neighboring code.
function sourceWithoutComments(source) {
  const commentsOrStrings = /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'|`(?:\\[\s\S]|[^`\\])*`/g;
  return source.replace(commentsOrStrings, (text) => text.startsWith('/') ? text.replace(/[^\r\n]/g, ' ') : text);
}

// Project each half-open interval using the innermost V8 range active there.
// A child only overrides its parent over their shared offsets, even on one line.
export function lineCountsFromSpans(source, spans, starts = lineStartOffsets(source), code = sourceWithoutComments(source)) {
  const lineCount = starts.length;
  const touching = new Array(lineCount + 1);
  const ordered = spans.filter(({ startOffset, endOffset, count }) =>
    Number.isInteger(startOffset) && Number.isInteger(endOffset) && endOffset > startOffset
    && startOffset < source.length && endOffset > 0 && Number.isFinite(count));
  ordered.sort((a, b) => (a.endOffset - a.startOffset) - (b.endOffset - b.startOffset) || b.count - a.count);
  for (const span of ordered) {
    const first = lineIndexOfOffset(starts, span.startOffset) + 1;
    const last = lineIndexOfOffset(starts, Math.min(source.length, span.endOffset) - 1) + 1;
    for (let line = first; line <= last; line += 1) {
      touching[line] ??= [];
      touching[line].push(span);
    }
  }
  const counts = new Array(lineCount + 1).fill(null);
  for (let line = 1; line <= lineCount; line += 1) {
    const fragments = touching[line];
    if (!fragments) continue;
    const from = starts[line - 1];
    const to = starts[line] ?? source.length;
    const boundaries = new Set();
    for (const span of fragments) {
      boundaries.add(Math.max(from, span.startOffset));
      boundaries.add(Math.min(to, span.endOffset));
    }
    const offsets = [...boundaries].sort((a, b) => a - b);
    let codeCount = -Infinity;
    let triviaCount = Infinity;
    for (let i = 1; i < offsets.length; i += 1) {
      const start = offsets[i - 1];
      const end = offsets[i];
      const span = fragments.find((range) => range.startOffset <= start && range.endOffset >= end);
      if (!span) continue;
      // Structural delimiters alone are not evidence that a skipped expression ran.
      if (/[^\s()[\]{};,]/.test(code.slice(start, end))) codeCount = Math.max(codeCount, span.count);
      else triviaCount = Math.min(triviaCount, span.count);
    }
    if (codeCount !== -Infinity) counts[line] = codeCount;
    else if (triviaCount !== Infinity) counts[line] = triviaCount;
  }
  return counts;
}

// Merge per-process line projections: a line is covered when any single process covered
// it, and its count stays the largest single-process count. Summing would report a count
// no execution produced, so counts never accumulate across processes.
export function mergeLineCounts(projections) {
  let merged = [];
  for (const counts of projections) {
    if (merged.length === 0) { merged = counts.slice(); continue; }
    const limit = Math.min(merged.length, counts.length);
    for (let line = 1; line < limit; line += 1) {
      const count = counts[line];
      if (count === null) continue;
      const previous = merged[line];
      if (previous === null || previous === undefined || count > previous) merged[line] = count;
    }
  }
  return merged;
}

// Contiguous same-count line runs become one measured segment (non-overlapping, so a
// covered parent range can never mark an unexecuted child block as covered).
export function segmentsFromLineCounts(source, counts) {
  const lines = source.split('\n');
  const segments = [];
  let current = null;
  for (let line = 1; line < counts.length; line += 1) {
    const count = counts[line];
    if (count === null) { current = null; continue; }
    if (current && current.count === count) { current.endLine = line; continue; }
    current = { startLine: line, endLine: line, count };
    segments.push(current);
  }
  return segments.map((seg) => ({
    count: seg.count,
    start: { line: seg.startLine, column: 0 },
    end: { line: seg.endLine, column: Math.max(0, (lines[seg.endLine - 1] ?? '').length) },
  }));
}

// Istanbul-shaped view of the merged V8 line projection, clipped to non-overlapping
// segments. Each entry is a line projection, not an Istanbul statement.
export function buildCoverageFinal(merged) {
  const out = {};
  for (const [rel, file] of [...merged.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const starts = lineStartOffsets(file.source);
    const code = sourceWithoutComments(file.source);
    const projections = file.entries.map((entry) => lineCountsFromSpans(file.source, entry.ranges, starts, code));
    const segments = segmentsFromLineCounts(file.source, mergeLineCounts(projections));
    const statementMap = {};
    const s = {};
    segments.forEach((segment, index) => {
      statementMap[index] = { start: segment.start, end: segment.end };
      s[index] = segment.count;
    });
    out[file.path] = {
      path: file.path,
      statementMap,
      s,
      fnMap: {},
      f: {},
      branchMap: {},
      b: {},
      x_coverageSource: COVERAGE_SOURCE,
      x_coverageAnalysis: COVERAGE_ANALYSIS,
      x_processEntries: file.entries.length,
      x_spanCount: segments.length,
      x_rawRangeCount: file.entries.reduce((total, entry) => total + entry.ranges.length, 0),
    };
  }
  return out;
}

// Authoritative line totals from the native test reporter's LCOV, used only as a
// cross-check against the range-derived numbers (never converted into statements).
export function parseLcovLineTotals(text) {
  const totals = { byFile: {}, linesFound: 0, linesHit: 0 };
  let current = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('SF:')) { current = line.slice(3); totals.byFile[current] = { lf: 0, lh: 0 }; }
    else if (line.startsWith('LF:') && current) { totals.byFile[current].lf = Number(line.slice(3)); }
    else if (line.startsWith('LH:') && current) { totals.byFile[current].lh = Number(line.slice(3)); }
  }
  for (const entry of Object.values(totals.byFile)) { totals.linesFound += entry.lf; totals.linesHit += entry.lh; }
  totals.ratioPct = totals.linesFound === 0 ? null : Number(((totals.linesHit / totals.linesFound) * 100).toFixed(2));
  return totals;
}

export function summarize(coverageFinal, root) {
  const files = [];
  let spans = 0;
  let hitSpans = 0;
  for (const [path, entry] of Object.entries(coverageFinal)) {
    const total = entry.x_spanCount ?? 0;
    const hit = Object.values(entry.s).filter((n) => n > 0).length;
    spans += total;
    hitSpans += hit;
    files.push({ file: relative(root, path).split(sep).join('/'), spans: total, hitSpans: hit });
  }
  return {
    coverageSource: COVERAGE_SOURCE,
    coverageAnalysis: COVERAGE_ANALYSIS,
    files: files.length,
    spans,
    hitSpans,
    spanPct: spans === 0 ? null : Number(((hitSpans / spans) * 100).toFixed(2)),
    perFile: files,
  };
}

function packageDirectory(pkg) {
  return pkg === 'm0' ? '.' : join('packages', pkg);
}

export function testFilesFor(root, pkg) {
  const dirs = pkg === 'm0' ? [join('scripts', 'tests'), M0_SOURCE_DIRS[1]] : ['tests'];
  const testPattern = pkg === 'm0' ? /\.test\.mjs$/ : /\.test\.(mjs|cjs|js|ts|mts|cts)$/;
  return dirs.flatMap((dir) => {
    const path = resolve(root, packageDirectory(pkg), dir);
    if (!existsSync(path)) return [];
    return readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isFile() && testPattern.test(entry.name))
      .map((entry) => join(dir, entry.name))
      .sort();
  });
}

// Runs the selected test suite with native V8 block coverage enabled.
export function runPackage({ root, pkg, outDir, log = true }) {
  const pkgDir = resolve(root, packageDirectory(pkg));
  const tests = testFilesFor(root, pkg);
  if (tests.length === 0) return { pkg, status: 'no_tests', tests: [] };
  const v8Dir = resolve(outDir, 'v8');
  mkdirSync(v8Dir, { recursive: true });
  const lcov = resolve(outDir, pkg + '.lcov.info');
  const args = [
    '--experimental-test-coverage',
    '--test-reporter=spec', '--test-reporter-destination=stdout',
    '--test-reporter=lcov', '--test-reporter-destination=' + lcov,
    '--test', ...tests,
  ];
  const started = Date.now();
  let status = 'ok';
  let output = '';
  const env = { ...process.env, NODE_V8_COVERAGE: v8Dir };
  // Start a fresh runner when the collector itself is invoked from a Node test.
  delete env.NODE_TEST_CONTEXT;
  try {
    output = execFileSync(process.execPath, args, {
      cwd: pkgDir,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      env,
    });
  } catch (error) {
    status = 'failed';
    output = String(error.stdout ?? '') + String(error.stderr ?? '') + '\n' + error.message;
  }
  if (log) process.stderr.write('[' + pkg + '] ' + tests.length + ' test files, status=' + status + '\n');
  return { pkg, status, tests, lcov: existsSync(lcov) ? lcov : null, durationMs: Date.now() - started, tail: output.slice(-4000) };
}

export function lcovCrossCheckFor({ root, outDir, packages = DEFAULT_PACKAGES }) {
  const totals = { linesFound: 0, linesHit: 0, ratioPct: null, reports: [] };
  for (const pkg of packages) {
    const file = resolve(outDir, pkg + '.lcov.info');
    if (!existsSync(file)) continue;
    const parsed = parseLcovLineTotals(readFileSync(file, 'utf8'));
    // Native LCOV carries every loaded module (incl. node_modules); keep project scope only.
    let scopedFound = 0;
    let scopedHit = 0;
    for (const [sf, entry] of Object.entries(parsed.byFile)) {
      // LCOV SF: entries are relative to the package cwd the test run used.
      const rel = relative(root, resolve(root, packageDirectory(pkg), sf)).split(sep).join('/');
      if (!inScope(rel, packages)) continue;
      scopedFound += entry.lf;
      scopedHit += entry.lh;
    }
    totals.linesFound += scopedFound;
    totals.linesHit += scopedHit;
    totals.reports.push({ pkg, file: relative(process.cwd(), file), scopedLinesFound: scopedFound, scopedLinesHit: scopedHit });
  }
  totals.ratioPct = totals.linesFound === 0 ? null : Number(((totals.linesHit / totals.linesFound) * 100).toFixed(2));
  return totals;
}

export function convertV8Dir({ root, v8Dir, outFile, packages = DEFAULT_PACKAGES }) {
  const reports = readV8Reports(v8Dir);
  if (reports.length === 0) throw new Error('no NODE_V8_COVERAGE json under ' + v8Dir + ' — run the run subcommand first');
  const merged = mergeV8ProcessCoverage(reports, { root, packages });
  const coverageFinal = buildCoverageFinal(merged);
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, JSON.stringify(coverageFinal));
  return { coverageFinal, reports: reports.length, file: outFile };
}

const PROVENANCE = [
  'provenance: V8 line projection over NODE_V8_COVERAGE block ranges, computed per',
  'process entry and only then merged. Each child process that ran the package test',
  'files reports its own module entry, and a range is projected to lines inside that',
  'entry alone: V8 emits a nested range only when its count differs from the enclosing',
  'range, so a missing child range means the block ran as often as its parent in THAT',
  'process. Merging ranges across processes before projecting would let one process',
  'explicit zero-count block override another process covering the same lines.',
  'Line rules: ranges are half-open [startOffset, endOffset), so the last covered offset',
  'is endOffset - 1 and a range ending on a line start never claims that line; a line',
  'takes the maximum innermost interval count over its code, ignoring trivia when code',
  'is measured. Counts are never summed; across processes a line is covered when any single',
  'process covered it and keeps the largest single-process count. No count is invented',
  'and no count accumulates across processes.',
  'coverage-final.json is Istanbul-shaped only so scripts/changed-coverage.mjs can read',
  'it: statementMap holds line segments labelled x_coverageSource + x_coverageAnalysis,',
  'and each entry is NOT an Istanbul statement. LCOV stays human reference plus',
  'cross-check, and is refused as converter input.',
  '',
  'limits: (1) executable lines = every line any range touches, so blank, comment and',
  'closing-brace lines touched only by an enclosing executed range count as covered',
  '(upper bound on both numerator and denominator; compare summary.json lcovCrossCheck',
  'for the native line figure). Lines whose tightest range is an unexecuted inner block',
  'stay uncovered even when another statement on the same line ran (lower bound there,',
  'unlike LCOV any-statement-on-line).',
  '(2) V8 has no statement granularity, so this is line coverage only: a statement-level',
  'percentage cannot be derived honestly from this data. (3) Branch/function maps are',
  'empty, not invented. The report covers production modules loaded during the selected tests.',
].join('\n');

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.command) {
    console.log('usage: node scripts/node-coverage.mjs run --out DIR [--packages core,cli,create-ocf,m0] [--root DIR]');
    console.log('       node scripts/node-coverage.mjs convert --out DIR [--packages core,cli,create-ocf,m0] [--root DIR]');
    return opts.help ? 0 : 2;
  }
  const outDir = resolve(opts.out ?? resolve(opts.root, '.ocf', 'node-coverage-latest'));
  mkdirSync(outDir, { recursive: true });
  if (opts.command === 'run') {
    const runs = opts.packages.map((pkg) => runPackage({ root: opts.root, pkg, outDir, log: opts.log }));
    writeFileSync(resolve(outDir, 'runs.json'), JSON.stringify(runs, null, 2));
    const failed = runs.filter((r) => r.status === 'failed');
    const convert = convertV8Dir({ root: opts.root, v8Dir: resolve(outDir, 'v8'), outFile: resolve(outDir, 'coverage-final.json'), packages: opts.packages });
    const summary = summarize(convert.coverageFinal, opts.root);
    const lcovCrossCheck = lcovCrossCheckFor({ root: opts.root, outDir, packages: opts.packages });
    writeFileSync(resolve(outDir, 'summary.json'), JSON.stringify({ ...summary, lcovCrossCheck, runs, provenance: PROVENANCE }, null, 2));
    writeFileSync(resolve(outDir, 'PROVENANCE.txt'), PROVENANCE + '\n');
    console.log('coverage-final.json: ' + convert.file);
    console.log('reports merged: ' + convert.reports + '  files: ' + summary.files + '  segments hit: ' + summary.hitSpans + '/' + summary.spans + ' (' + summary.spanPct + '%)');
    console.log('native lcov line cross-check: ' + lcovCrossCheck.linesHit + '/' + lcovCrossCheck.linesFound + ' (' + lcovCrossCheck.ratioPct + '%)');
    for (const run of runs) console.log('  ' + run.pkg + ': ' + run.status + ' (' + run.tests.length + ' test files)');
    return failed.length === 0 ? 0 : 1;
  }
  const convert = convertV8Dir({ root: opts.root, v8Dir: resolve(outDir, 'v8'), outFile: resolve(outDir, 'coverage-final.json'), packages: opts.packages });
  const summary = summarize(convert.coverageFinal, opts.root);
  writeFileSync(resolve(outDir, 'summary.json'), JSON.stringify({ ...summary, lcovCrossCheck: lcovCrossCheckFor({ root: opts.root, outDir, packages: opts.packages }), provenance: PROVENANCE }, null, 2));
  writeFileSync(resolve(outDir, 'PROVENANCE.txt'), PROVENANCE + '\n');
  console.log('coverage-final.json: ' + convert.file + '  files: ' + summary.files);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = main(); }
  catch (error) { console.error('node-coverage: ' + error.message); process.exitCode = 2; }
}
