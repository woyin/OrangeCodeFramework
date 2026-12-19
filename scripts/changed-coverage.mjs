#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { extname, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

// Use the workspace's pinned compilers even when --root points to another repo.
const ts = createRequire(new URL('../packages/core/package.json', import.meta.url))('typescript');
const requireView = createRequire(new URL('../packages/orangeview/package.json', import.meta.url));
const { parse: parseVue, NodeTypes } = createRequire(requireView.resolve('vue/package.json'))('@vue/compiler-dom');

const CODE_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.vue']);

export function parseArgs(argv) {
  const opts = { root: process.cwd(), min: 95, reports: [], json: false, includeTests: false, base: null, head: null, verifyDirections: false,
    changedOnlyExtensions: [...CODE_EXTS] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') opts.root = resolve(argv[++i]);
    else if (arg === '--min') opts.min = Number(argv[++i]);
    else if (arg === '--report') opts.reports.push(resolve(argv[++i]));
    else if (arg === '--json') opts.json = true;
    else if (arg === '--include-tests') opts.includeTests = true;
    else if (arg === '--base' || arg === '--head') {
      const revision = argv[++i];
      if (!revision?.trim() || revision.startsWith('-')) throw new Error(arg + ' requires a revision');
      opts[arg.slice(2)] = revision;
    }
    else if (arg === '--verify-directions') opts.verifyDirections = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error('unknown argument: ' + arg);
  }
  if (opts.head !== null && opts.base === null) throw new Error('--head requires --base');
  if (opts.verifyDirections && opts.base === null) throw new Error('--verify-directions requires --base');
  return opts;
}

// Returns Map<relativePath, Set<addedLine>> from a unified diff (-U0 preferred).
export function parseUnifiedDiff(diffText) {
  return parseUnifiedDiffSides(diffText).added;
}

// Both sides of a unified diff, keyed by repository path. Removed lines keep their
// old-side number so a forward diff and its reverse can be compared line for line
// instead of by count. A `+++ /dev/null` header still belongs to its `diff --git`
// section, otherwise a deletion would silently lose every removed line.
export function parseUnifiedDiffSides(diffText) {
  const added = new Map();
  const removed = new Map();
  const ensure = (file) => {
    if (!added.has(file)) { added.set(file, new Set()); removed.set(file, new Set()); }
  };
  let current = null;
  let previous = null;
  let oldRemaining = 0;
  let newRemaining = 0;
  let oldLine = 0;
  let newLine = 0;
  for (const line of diffText.split('\n')) {
    if (oldRemaining || newRemaining) {
      const marker = line[0];
      if (marker === '\\') continue;
      if (marker === '-') {
        if (previous) removed.get(previous).add(oldLine);
        oldRemaining -= 1;
        oldLine += 1;
        continue;
      }
      if (marker === '+') {
        if (current) added.get(current).add(newLine);
        newRemaining -= 1;
        newLine += 1;
        continue;
      }
      if (marker === ' ') {
        oldRemaining -= 1;
        newRemaining -= 1;
        oldLine += 1;
        newLine += 1;
        continue;
      }
    }
    oldRemaining = 0;
    newRemaining = 0;
    if (line.startsWith('diff --git ')) {
      previous = null;
      current = null;
      continue;
    }
    if (line.startsWith('--- ')) {
      const raw = line.slice(4).replace(/\t$/, '');
      previous = raw === '/dev/null' ? null : raw.replace(/^a\//, '');
      if (previous) ensure(previous);
      continue;
    }
    if (line.startsWith('+++ ')) {
      const raw = line.slice(4).replace(/\t$/, '');
      current = raw === '/dev/null' ? null : raw.replace(/^b\//, '');
      if (current) ensure(current);
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunk) continue;
    oldLine = Number(hunk[1]);
    oldRemaining = Number(hunk[2] ?? 1);
    newLine = Number(hunk[3]);
    newRemaining = Number(hunk[4] ?? 1);
  }
  return { added, removed };
}

function git(root, args, input) {
  return execFileSync('git', ['-C', root, ...args], { input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

// Changed added lines for tracked files; every line of untracked files is new.
// Test/spec/declaration files are not coverage targets; keep only product code.
const NON_TARGET = [/\.test\.[cm]?[jt]sx?$/, /\.spec\.[cm]?[jt]sx?$/, /\.pw\.[cm]?[jt]sx?$/, /\.d\.[cm]?ts$/, /(^|\/)tests?\//, /(^|\/)__tests__\//];

export function isCoverageTarget(file) {
  return !NON_TARGET.some((re) => re.test(file));
}

export function collectChangedLines(root, exts = CODE_EXTS, includeTests = false) {
  let base = 'HEAD';
  try { git(root, ['rev-parse', '--verify', '--quiet', base]); }
  catch (error) {
    if (error.status !== 1) throw error;
    base = git(root, ['hash-object', '-t', 'tree', '--stdin'], '').trim();
  }
  const changed = parseUnifiedDiff(git(root, ['-c', 'core.quotePath=false', 'diff', '-U0', '--no-color', base, '--']));
  const untracked = git(root, ['ls-files', '-z', '--others', '--exclude-standard'])
    .split('\0').filter(Boolean)
    .filter((file) => exts.has(extname(file)))
    .filter((file) => includeTests || isCoverageTarget(file));
  for (const file of untracked) {
    if (!existsSync(resolve(root, file))) continue;
    const text = readFileSync(resolve(root, file), 'utf8');
    const lines = text.split('\n');
    if (lines.at(-1) === '') lines.pop();
    changed.set(file, new Set(lines.map((_, i) => i + 1)));
  }
  for (const file of [...changed.keys()]) {
    if (!changed.get(file).size || !exts.has(extname(file)) || (!includeTests && !isCoverageTarget(file))) changed.delete(file);
  }
  return changed;
}

function commitOf(root, revision, label) {
  try {
    return git(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', revision + '^{commit}']).trim();
  } catch (error) {
    if (error.status === 1) throw new Error('unknown ' + label + ' revision: ' + revision);
    throw error;
  }
}

// A measured range is committed history: revisions resolve to SHAs once, so a moving
// ref cannot change meaning mid-run, and the head commit time stamps source freshness.
export function resolveRange(root, { base, head = 'HEAD' } = {}) {
  if (!base) throw new Error('resolveRange requires a base revision');
  const baseSha = commitOf(root, base, 'base');
  const headSha = commitOf(root, head, 'head');
  if (baseSha === headSha) throw new Error('empty revision range: ' + base + '..' + head);
  const headTimeMs = Number(git(root, ['log', '-1', '--format=%ct', headSha]).trim()) * 1000;
  return { base: baseSha, head: headSha, headTimeMs };
}

// Added lines between two commits. Untracked and working-tree-only edits never enter a
// range measurement, so a concurrent change cannot inflate or shrink the denominator.
export function collectRangeChangedLines(root, { base, head, exts = CODE_EXTS, includeTests = false } = {}) {
  const range = resolveRange(root, { base, head });
  const diff = git(root, ['-c', 'core.quotePath=false', 'diff', '-U0', '--no-color', range.base, range.head, '--']);
  const changed = parseUnifiedDiff(diff);
  for (const file of [...changed.keys()]) {
    if (!changed.get(file).size || !exts.has(extname(file)) || (!includeTests && !isCoverageTarget(file))) changed.delete(file);
  }
  return { changed, range };
}

// Fail closed when a measured file no longer matches the measured commit: mixing one
// commit's line numbers with another commit's source would silently mis-map every hit.
export function assertCommittedSources(root, headSha, files) {
  const mismatched = [];
  for (const file of files) {
    const committed = git(root, ['show', headSha + ':' + file]);
    const path = resolve(root, file);
    if (!existsSync(path) || readFileSync(path, 'utf8') !== committed) mismatched.push(file);
  }
  if (mismatched.length) {
    throw new Error('working tree differs from ' + headSha + ' for measured files; refusing to mix committed and uncommitted sources: '
      + mismatched.join(', '));
  }
}

// Committed bytes plus the HEAD commit timestamp as the report-freshness baseline.
export function committedSource(root, range) {
  return {
    read: (file) => git(root, ['show', range.head + ':' + file]),
    mtimeMs: () => range.headTimeMs,
  };
}

function sameLines(left, right) {
  if (left.size !== right.size) return false;
  for (const line of left) if (!right.has(line)) return false;
  return true;
}

// A forward diff and its reverse describe one change from opposite sides. Comparing the
// line sets (not counts) catches a parser that drops a hunk in either direction.
export function compareDiffDirections(forward, reverse) {
  const files = [...new Set([...forward.added.keys(), ...forward.removed.keys(), ...reverse.added.keys(), ...reverse.removed.keys()])].sort();
  const mismatches = [];
  let addedLines = 0;
  let removedLines = 0;
  for (const file of files) {
    const forwardAdded = forward.added.get(file) ?? new Set();
    const forwardRemoved = forward.removed.get(file) ?? new Set();
    const reverseAdded = reverse.added.get(file) ?? new Set();
    const reverseRemoved = reverse.removed.get(file) ?? new Set();
    addedLines += forwardAdded.size;
    removedLines += forwardRemoved.size;
    if (!sameLines(forwardAdded, reverseRemoved) || !sameLines(forwardRemoved, reverseAdded)) {
      mismatches.push({
        file,
        forwardAdded: [...forwardAdded].sort((a, b) => a - b),
        reverseRemoved: [...reverseRemoved].sort((a, b) => a - b),
        forwardRemoved: [...forwardRemoved].sort((a, b) => a - b),
        reverseAdded: [...reverseAdded].sort((a, b) => a - b),
      });
    }
  }
  return { files: files.length, addedLines, removedLines, symmetric: mismatches.length === 0, mismatches };
}

export function verifyDiffDirections(root, { base, head }) {
  const range = resolveRange(root, { base, head });
  const forward = parseUnifiedDiffSides(git(root, ['-c', 'core.quotePath=false', 'diff', '-U0', '--no-color', range.base, range.head, '--']));
  const reverse = parseUnifiedDiffSides(git(root, ['-c', 'core.quotePath=false', 'diff', '-U0', '--no-color', range.head, range.base, '--']));
  return { base: range.base, head: range.head, ...compareDiffDirections(forward, reverse) };
}

function normalize(path, root) {
  return path.startsWith(root + sep) ? path.slice(root.length + 1) : path;
}

export function discoverReports(root) {
  const out = [];
  const glob = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSyncSafe(dir)) {
      const full = resolve(dir, entry);
      let st;
      try { st = statSync(full); } catch { continue; }
      if (st.isDirectory()) glob(full);
      else if (entry === 'coverage-final.json') out.push(full);
    }
  };
  glob(resolve(root, 'packages'));
  const ocf = resolve(root, '.ocf');
  if (existsSync(ocf)) {
    for (const entry of readdirSyncSafe(ocf)) {
      if (entry.startsWith('changed-cov')) glob(resolve(ocf, entry));
    }
  }
  return out;
}

function readdirSyncSafe(dir) {
  try { return readdirSync(dir); } catch { return []; }
}

export function loadCoverage(reportPaths, root) {
  const byFile = new Map();
  const candidatesByFile = new Map();
  const reports = [];
  for (const reportPath of [...new Set(reportPaths.map((path) => resolve(path)))].sort()) {
    if (!existsSync(reportPath)) { reports.push({ path: reportPath, status: 'missing' }); continue; }
    const raw = JSON.parse(readFileSync(reportPath, 'utf8'));
    const reportMtime = statSync(reportPath).mtimeMs;
    const report = normalize(reportPath, root);
    reports.push({ path: report, status: 'loaded', mtimeMs: reportMtime });
    for (const [key, entry] of Object.entries(raw)) {
      if (!entry || !entry.statementMap) continue;
      // Git reports repository paths with forward slashes on every platform.
      const rel = normalize(resolve(root, key), root).split(sep).join('/');
      const info = { report, reportMtime, entry };
      if (!candidatesByFile.has(rel)) candidatesByFile.set(rel, []);
      candidatesByFile.get(rel).push(info);
      if (!byFile.has(rel) || reportMtime > byFile.get(rel).reportMtime) byFile.set(rel, info);
    }
  }
  return { byFile, reports, candidatesByFile };
}

function isErasedTypeStatement(node) {
  return ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)
    || (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly)
    || (ts.isImportEqualsDeclaration(node) && node.isTypeOnly)
    || (ts.isExportDeclaration(node) && (node.isTypeOnly
      || (!node.moduleSpecifier && node.exportClause && ts.isNamedExports(node.exportClause)
        && node.exportClause.elements.every((element) => element.isTypeOnly))));
}

function isExplicitReExport(node) {
  return ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)
    && node.exportClause && ts.isNamedExports(node.exportClause) && node.exportClause.elements.length > 0;
}

function scriptTokens(source) {
  const spans = [];
  const pending = [source];
  while (pending.length) {
    const node = pending.pop();
    if (ts.isJSDoc(node) || node.kind === ts.SyntaxKind.EndOfFileToken) continue;
    const children = node.getChildren(source);
    if (children.length) pending.push(...children.toReversed());
    else {
      const start = node.getStart(source);
      if (start < node.end) spans.push([start, node.end]);
    }
  }
  return spans;
}

function vueWithoutComments(text, file) {
  const edits = [];
  let invalid = false;
  const pending = [parseVue(text, { parseMode: 'sfc', comments: true, onError: () => { invalid = true; } })];
  if (invalid) return text;
  while (pending.length) {
    const node = pending.pop();
    if (node.type === NodeTypes.COMMENT) {
      edits.push([node.loc.start.offset, node.loc.end.offset]);
    } else if (node.tag === 'script' && node.children.length === 1 && node.children[0].type === NodeTypes.TEXT) {
      const { source, start, end } = node.children[0].loc;
      const lang = node.props.find((prop) => prop.name === 'lang')?.value?.content ?? 'js';
      if (!['js', 'jsx', 'ts', 'tsx'].includes(lang)) continue;
      const script = ts.createSourceFile(`${file}.${lang}`, source, ts.ScriptTarget.Latest);
      if (script.parseDiagnostics.length) continue;
      let cursor = start.offset;
      for (const [from, to] of scriptTokens(script)) {
        edits.push([cursor, start.offset + from]);
        cursor = start.offset + to;
      }
      edits.push([cursor, end.offset]);
    } else if (Array.isArray(node.children)) pending.push(...node.children);
  }
  let cursor = 0;
  const chunks = [];
  for (const [from, to] of edits.sort((a, b) => a[0] - b[0])) {
    chunks.push(text.slice(cursor, from), text.slice(from, to).replace(/[^\r\n]/g, ' '));
    cursor = to;
  }
  chunks.push(text.slice(cursor));
  return chunks.join('');
}

function inspectSource(file, text) {
  if (extname(file) !== '.vue') {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
    if (!source.parseDiagnostics.length) {
      const typeOnly = /\.[cm]?tsx?$/.test(file) && source.statements.length > 0
        && source.statements.every(isErasedTypeStatement);
      const content = new Set();
      for (const [start, end] of scriptTokens(source)) {
        const first = source.getLineAndCharacterOfPosition(start).line + 1;
        const last = source.getLineAndCharacterOfPosition(end - 1).line + 1;
        for (let line = first; line <= last; line += 1) content.add(line);
      }
      const explicitReExports = source.statements.length > 0 && source.statements.every(isExplicitReExport);
      return { typeOnly, explicitReExports, hasContent: (line) => content.has(line) };
    }
  }
  const lines = (extname(file) === '.vue' ? vueWithoutComments(text, file) : text).split('\n');
  return { typeOnly: false, hasContent: (line) => lines[line - 1]?.trim() !== '' };
}

// The denominator is changed, non-trivia lines intersecting a fresh statement
// range. Broad V8 ranges may still include syntax with no independent execution.
// Unmapped source lines are reported separately because an absent mapping does
// not prove either execution or a zero hit. Explicit zero hits stay measured.
export function computeChangedCoverage({ root, changed, coverage, min = 95, sourceProvider = null }) {
  const files = [];
  const typeOnly = [];
  const triviaOnly = [];
  const noLocalInstrumentationPoints = [];
  const unmeasured = [];
  let coveredLines = 0;
  let measurableLines = 0;
  for (const [file, lines] of [...changed.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (lines.size === 0) continue;
    const sourceFile = resolve(root, file);
    let sourceMtime;
    let explicitReExports = false;
    let eligible = [...lines].sort((a, b) => a - b);
    const text = sourceProvider ? sourceProvider.read(file) : existsSync(sourceFile) ? readFileSync(sourceFile, 'utf8') : null;
    if (text !== null) {
      sourceMtime = sourceProvider ? sourceProvider.mtimeMs(file) : statSync(sourceFile).mtimeMs;
      const source = inspectSource(file, text);
      if (source.typeOnly) { typeOnly.push({ file, changedLines: lines.size }); continue; }
      explicitReExports = source.explicitReExports;
      eligible = eligible.filter(source.hasContent);
      if (!eligible.length) { triviaOnly.push({ file, changedLines: lines.size }); continue; }
    }
    const info = coverage.byFile.get(file);
    const candidates = coverage.candidatesByFile?.get(file) ?? (info ? [info] : []);
    const fresh = candidates.filter(({ reportMtime }) => sourceMtime <= reportMtime);
    const unprojected = { file, changedLines: eligible.length };
    if (!candidates.length) { unmeasured.push({ ...unprojected, reason: 'no_coverage_entry' }); continue; }
    if (!fresh.length) { unmeasured.push({ ...unprojected, reason: 'stale_report', report: info?.report }); continue; }

    if (explicitReExports && fresh.every(({ entry: { statementMap } }) =>
      statementMap && typeof statementMap === 'object' && !Array.isArray(statementMap)
      && Object.keys(statementMap).length === 0)) {
      noLocalInstrumentationPoints.push(unprojected);
      continue;
    }

    const measured = new Map();
    const contributing = new Set();
    let hasStatements = false;
    // Merge valid hits as a union. Any fresh positive hit covers the line.
    for (const { report, entry } of fresh) {
      const statements = Object.entries(entry.statementMap);
      hasStatements ||= statements.length > 0;
      for (const [id, { start, end }] of statements) {
        const count = entry.s?.[id];
        if (!Number.isFinite(count) || count < 0) continue;
        const hit = count > 0;
        for (const line of eligible) {
          if (line < start.line) continue;
          if (line > end.line) break;
          measured.set(line, measured.get(line) || hit);
          contributing.add(report);
        }
      }
    }
    if (!measured.size) {
      unmeasured.push({ ...unprojected, reason: hasStatements ? 'no_changed_statements' : 'empty_statement_map' });
      continue;
    }
    const missingLines = eligible.filter((line) => measured.get(line) === false);
    const unmappedLines = eligible.filter((line) => !measured.has(line));
    const covered = measured.size - missingLines.length;
    const reports = [...contributing].sort();
    coveredLines += covered;
    measurableLines += measured.size;
    files.push({ file, report: reports[0], reports, measurable: measured.size, covered, missingLines, unmappedLines });
  }
  const ratio = measurableLines === 0 ? null : (coveredLines / measurableLines) * 100;
  const status = unmeasured.length > 0 ? 'not_measured' : ratio === null ? 'not_measured' : ratio >= min ? 'pass' : 'below_threshold';
  return { min, measured: { coveredLines, measurableLines, ratioPct: ratio === null ? null : Number(ratio.toFixed(2)) }, status, files, typeOnly, triviaOnly,
    noLocalInstrumentationPoints,
    ...(noLocalInstrumentationPoints.length ? { noLocalInstrumentationPointsNote: 'Module dependencies are not verified by this classification.' } : {}),
    unmeasured, reports: coverage.reports };
}

export function requiredCommands(unmeasured) {
  const byArea = new Map();
  for (const item of unmeasured) {
    const pkg = item.file.startsWith('packages/') ? item.file.split('/')[1] : null;
    const area = pkg ? 'packages/' + pkg : item.file.split('/')[0];
    if (!byArea.has(area)) byArea.set(area, []);
    byArea.get(area).push(item.file);
  }
  const commands = [];
  for (const [area, files] of byArea) {
    if (area.startsWith('packages/')) {
      commands.push({ area, command: 'corepack pnpm --filter @orangecode/' + area.slice('packages/'.length) + ' coverage', note: 'requires a coverage script producing coverage/coverage-final.json', files: files.length });
    } else {
      commands.push({ area, command: 'provide an Istanbul-format coverage report (coverage-final.json) covering these files', note: 'no report discovered', files: files.length });
    }
  }
  return commands;
}

function renderText(result) {
  const lines = [];
  lines.push('changed-line coverage (non-trivia lines mapped by fresh reports)');
  lines.push('status: ' + result.status + '  threshold: ' + result.min + '%');
  if (result.range) lines.push('range: ' + result.range.base + '..' + result.range.head + ' (committed sources only)');
  if (result.directionVerification) {
    const d = result.directionVerification;
    lines.push('diff directions: ' + (d.symmetric ? 'symmetric' : 'MISMATCH') + ' across ' + d.files + ' files (+' + d.addedLines + '/-' + d.removedLines + ')');
  }
  const m = result.measured;
  lines.push('measured: ' + m.coveredLines + '/' + m.measurableLines + ' lines' + (m.ratioPct === null ? '' : ' = ' + m.ratioPct + '%'));
  lines.push('reports: ' + (result.reports.map((r) => r.path + ' (' + r.status + ')').join(', ') || 'none'));
  for (const f of result.files) {
    lines.push('  ' + f.file + ': ' + f.covered + '/' + f.measurable
      + (f.missingLines.length ? ' zero-hit lines ' + f.missingLines.join(',') : '')
      + (f.unmappedLines.length ? ' unmapped lines ' + f.unmappedLines.join(',') : ''));
  }
  for (const [label, excluded] of [['type-only modules', result.typeOnly], ['blank/comment-only changes', result.triviaOnly]]) {
    if (excluded.length) lines.push(label + ':');
    for (const item of excluded) lines.push('  ' + item.file + ' (' + item.changedLines + ' changed lines)');
  }
  if (result.noLocalInstrumentationPoints.length) {
    lines.push('no local instrumentation points (' + result.noLocalInstrumentationPointsNote + '):');
    for (const item of result.noLocalInstrumentationPoints) {
      lines.push('  ' + item.file + ' (' + item.changedLines + ' changed lines)');
    }
  }
  if (result.unmeasured.length) {
    lines.push('unmeasured changed files (NOT passing):');
    for (const u of result.unmeasured) lines.push('  ' + u.file + ': ' + u.reason + ' (' + u.changedLines + ' changed lines)');
  }
  return lines.join('\n');
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('usage: node scripts/changed-coverage.mjs [--root DIR] [--report FILE]... [--min 95] [--json]');
    console.log('       node scripts/changed-coverage.mjs --base REV [--head REV] [--verify-directions] [--report FILE]... [--json]');
    console.log('       --base/--head measure committed history only; --verify-directions cross-checks the diff both ways.');
    return 0;
  }
  const exts = new Set(opts.changedOnlyExtensions);
  const collected = opts.base
    ? collectRangeChangedLines(opts.root, { base: opts.base, head: opts.head ?? 'HEAD', exts, includeTests: opts.includeTests })
    : { changed: collectChangedLines(opts.root, exts, opts.includeTests), range: null };
  const changed = collected.changed;
  if (collected.range) assertCommittedSources(opts.root, collected.range.head, [...changed.keys()]);
  const reportPaths = opts.reports.length ? opts.reports : discoverReports(opts.root);
  const coverage = loadCoverage(reportPaths, opts.root);
  const result = computeChangedCoverage({ root: opts.root, changed, coverage, min: opts.min,
    sourceProvider: collected.range ? committedSource(opts.root, collected.range) : null });
  const directionVerification = opts.verifyDirections
    ? verifyDiffDirections(opts.root, { base: collected.range.base, head: collected.range.head })
    : undefined;
  const output = { ...result, range: collected.range, directionVerification, changedFiles: changed.size, commands: requiredCommands(result.unmeasured) };
  if (opts.json) console.log(JSON.stringify(output, null, 2));
  else {
    console.log(renderText(output));
    if (output.commands.length) {
      console.log('needed commands (not run here to avoid a full coverage re-run):');
      for (const c of output.commands) console.log('  ' + c.command + '  # ' + c.note + ', ' + c.files + ' file(s)');
    }
  }
  if (directionVerification && !directionVerification.symmetric) return 2;
  return result.status === 'pass' ? 0 : result.status === 'below_threshold' ? 1 : 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = main(); }
  catch (error) { console.error('changed-coverage: ' + error.message); process.exitCode = 2; }
}
