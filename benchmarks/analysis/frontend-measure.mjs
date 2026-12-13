/**
 * Frontend production-runtime measurement (spec 02-experiment §6, M6).
 *
 * Measures the two frontend quantities that no backend load generator can
 * produce:
 *   1. production asset weight (raw / gzip / brotli, initial JS and CSS),
 *   2. real navigation metrics under fixed Playwright conditions
 *      (10 cold + 10 warm runs per arm) plus scripted action latency.
 *
 * Design rules:
 * - Measurement only: never builds an app, never mutates the repo, writes
 *   nothing unless --out is given explicitly.
 * - Unavailable measurements are null and named in `unmeasured`; a missing
 *   value is never reported as 0.
 * - Playwright is imported lazily, so tests and size mode need no browser.
 * - Exit codes: 0 measured, 1 guardrail/measurement failure, 2 usage error,
 *   3 not run (browser unavailable).
 */
import { brotliCompressSync, gzipSync, constants as zlibConstants } from 'node:zlib';
import { readFile, readdir, mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

export const RECEIPT_SCHEMA_VERSION = '1.0';
export const RECEIPT_KIND = 'frontend-runtime-receipt';

/** Fixed run counts from 02-experiment §6: 10 cold + 10 warm per arm. */
export const RUN_COUNTS = Object.freeze({ cold: 10, warm: 10 });
/** Warm-only priming navigations, excluded from recorded samples. */
export const WARMUP_NAVIGATIONS = 1;
/** Fixed browser conditions; changing any of these creates a new protocol. */
export const FIXED_CONDITIONS = Object.freeze({
  browser: 'chromium',
  headless: true,
  viewport: Object.freeze({ width: 1280, height: 800 }),
  deviceScaleFactor: 1,
  locale: 'en-US',
  timezoneId: 'UTC',
  reducedMotion: 'no-preference',
  cpuThrottleRate: 4,
  network: Object.freeze({ name: 'fixed-3g', latencyMs: 150, downloadKbps: 1600, uploadKbps: 750 }),
  settleMs: 500,
  navigationTimeoutMs: 60000,
});

/** Metrics §6 asks for, mapped to the receipt path holding them. */
export const REQUIRED_METRICS = Object.freeze({
  'assets.initialJs.gzipBytes': 'initial JS gzip bytes',
  'assets.initialJs.brotliBytes': 'initial JS brotli bytes',
  'navigation.cold.ttfbMs.p50': 'cold TTFB (p50)',
  'navigation.cold.lcpMs.p50': 'cold LCP (p50)',
  'navigation.cold.loadMs.p95': 'cold load (p95)',
  'navigation.warm.lcpMs.p50': 'warm LCP (p50)',
  'navigation.warm.loadMs.p95': 'warm load (p95)',
  'navigation.cold.jsHeapUsedBytes.p50': 'cold JS heap (p50)',
  'navigation.cold.a11y.imagesMissingAlt': 'images missing alt text',
  'navigation.cold.scriptedNavigationMs.p95': 'scripted navigation p95 (cold)',
  'navigation.warm.scriptedNavigationMs.p95': 'scripted navigation p95 (warm)',
  'navigation.cold.inpMs.p50': 'lab INP (cold, p50)',
  'navigation.warm.inpMs.p50': 'lab INP (warm, p50)',
});

const JS_EXT = /\.(m?js)$/i;

/** Parse the attributes of one HTML tag into a lower-cased map. */
function parseAttributes(tagText) {
  const attrs = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
  let match;
  while ((match = re.exec(tagText)) !== null) {
    attrs[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? '';
  }
  return attrs;
}

function decodeEntities(value) {
  return value.replace(/&amp;/g, '&');
}

/**
 * Extract static import / export-from specifiers, excluding dynamic imports.
 * A dynamic `import()` is not part of the initial payload, so counting it
 * would overstate initial JS.
 *
 * @param {string} source
 * @returns {string[]}
 */
export function staticSpecifiers(source) {
  const specifiers = [];
  const bare = /(?:^|[\n;}])\s*import\s*(?:[\w*{},\s$]+?from\s*)?["']([^"']+)["']/g;
  const reexport = /(?:^|[\n;}])\s*export\s*(?:\*|\{[^}]*\})\s*from\s*["']([^"']+)["']/g;
  for (const re of [bare, reexport]) {
    let match;
    while ((match = re.exec(source)) !== null) specifiers.push(match[1]);
  }
  return [...new Set(specifiers)];
}

/**
 * Resolve the statically imported closure of the entry chunks.
 * Only relative specifiers are followed and within the dist root.
 *
 * @param {{entryPaths: string[], readSource: (relPath: string) => string}} input
 * @returns {{initial: string[], unresolved: string[]}}
 */
export function resolveInitialChunks({ entryPaths, readSource }) {
  const seen = new Set();
  const unresolved = [];
  const queue = [...entryPaths];
  while (queue.length > 0) {
    const current = queue.shift();
    if (seen.has(current)) continue;
    seen.add(current);
    if (!JS_EXT.test(current)) continue;
    let source;
    try {
      source = readSource(current);
    } catch {
      unresolved.push(current);
      continue;
    }
    for (const specifier of staticSpecifiers(source)) {
      if (!specifier.startsWith('./') && !specifier.startsWith('../')) continue;
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(current), specifier));
      if (resolved.startsWith('..')) {
        unresolved.push(specifier);
        continue;
      }
      queue.push(resolved);
    }
  }
  return { initial: [...seen].sort(), unresolved: [...new Set(unresolved)].sort() };
}

/** Read the entry chunk and stylesheet references declared in index.html. */
export function entryAssets(html) {
  const scripts = [];
  const stylesheets = [];
  const modulePreloads = [];
  for (const tag of html.match(/<script\b[^>]*>/gi) ?? []) {
    const attrs = parseAttributes(tag);
    if (attrs.src) scripts.push(decodeEntities(attrs.src));
  }
  for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
    const attrs = parseAttributes(tag);
    const rels = (attrs.rel ?? '').toLowerCase().split(/\s+/);
    const href = attrs.href ? decodeEntities(attrs.href) : null;
    if (!href) continue;
    if (rels.includes('stylesheet')) stylesheets.push(href);
    else if (rels.includes('modulepreload')) modulePreloads.push(href);
  }
  return { scripts, stylesheets, modulePreloads };
}

function normalizeDistHref(href) {
  const withoutQuery = href.split('?')[0].split('#')[0];
  return path.posix.normalize(withoutQuery.replace(/^\/+/, ''));
}

function assetKind(relPath) {
  if (JS_EXT.test(relPath)) return 'js';
  if (/\.css$/i.test(relPath)) return 'css';
  if (/\.html?$/i.test(relPath)) return 'html';
  if (/\.(woff2?|ttf|otf)$/i.test(relPath)) return 'font';
  if (/\.(png|jpe?g|gif|svg|webp|avif|ico)$/i.test(relPath)) return 'image';
  return 'other';
}

async function walkFiles(root, prefix = '') {
  const entries = await readdir(path.join(root, prefix), { withFileTypes: true });
  const files = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? path.posix.join(prefix, entry.name) : entry.name;
    if (entry.isDirectory()) files.push(...(await walkFiles(root, rel)));
    else if (entry.isFile()) files.push(rel);
  }
  return files;
}

function sumBy(items, key) {
  return items.reduce((total, item) => total + (item[key] ?? 0), 0);
}

/** Error carrying a stable machine code for CLI exit mapping. */
export class MeasureError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'MeasureError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Measure a production `dist` directory.
 *
 * Gzip uses the highest level so the number is an upper bound on what a
 * production server emits; brotli uses max quality for the same reason.
 * "Initial" means index.html plus the static import closure of its entry
 * scripts and its stylesheets.
 *
 * @param {{distDir: string}} input
 * @returns {Promise<object>} asset summary; missing references stay listed
 */
export async function measureDist({ distDir }) {
  const htmlRel = 'index.html';
  const htmlPath = path.join(distDir, htmlRel);
  if (!existsSync(htmlPath)) {
    throw new MeasureError('dist_missing_html', 'missing ' + htmlRel + ' in ' + distDir, { distDir });
  }
  const relFiles = await walkFiles(distDir);
  const sources = new Map();
  for (const rel of relFiles) {
    if (JS_EXT.test(rel) || /\.html?$/i.test(rel)) {
      sources.set(rel, await readFile(path.join(distDir, rel), 'utf8'));
    }
  }
  const files = [];
  for (const rel of relFiles) {
    const buffer = await readFile(path.join(distDir, rel));
    files.push({
      path: rel,
      kind: assetKind(rel),
      rawBytes: buffer.length,
      gzipBytes: gzipSync(buffer, { level: zlibConstants.Z_BEST_COMPRESSION }).length,
      brotliBytes: brotliCompressSync(buffer, {
        params: { [zlibConstants.BROTLI_PARAM_QUALITY]: zlibConstants.BROTLI_MAX_QUALITY },
      }).length,
    });
  }
  const entries = entryAssets(sources.get(htmlRel) ?? '');
  const entryPaths = [...entries.scripts, ...entries.modulePreloads]
    .map(normalizeDistHref)
    .filter((rel) => rel.length > 0);
  const { initial, unresolved } = resolveInitialChunks({
    entryPaths,
    readSource: (rel) => {
      if (!sources.has(rel)) throw new Error('unreadable ' + rel);
      return sources.get(rel);
    },
  });
  const initialSet = new Set(initial);
  const stylesheetSet = new Set(entries.stylesheets.map(normalizeDistHref));
  const known = new Set(files.map((file) => file.path));
  const initialJsFiles = files.filter((file) => initialSet.has(file.path) && file.kind === 'js');
  const initialCssFiles = files.filter((file) => stylesheetSet.has(file.path) && file.kind === 'css');
  const missingInitial = [...initialSet].filter((rel) => !known.has(rel));
  return {
    distDir,
    html: htmlRel,
    entries,
    files,
    initialJs: {
      files: initialJsFiles.map((file) => file.path),
      rawBytes: sumBy(initialJsFiles, 'rawBytes'),
      gzipBytes: sumBy(initialJsFiles, 'gzipBytes'),
      brotliBytes: sumBy(initialJsFiles, 'brotliBytes'),
    },
    initialCss: {
      files: initialCssFiles.map((file) => file.path),
      rawBytes: sumBy(initialCssFiles, 'rawBytes'),
      gzipBytes: sumBy(initialCssFiles, 'gzipBytes'),
      brotliBytes: sumBy(initialCssFiles, 'brotliBytes'),
    },
    totals: {
      files: files.length,
      rawBytes: sumBy(files, 'rawBytes'),
      gzipBytes: sumBy(files, 'gzipBytes'),
      brotliBytes: sumBy(files, 'brotliBytes'),
    },
    unresolved: [...new Set([...unresolved, ...missingInitial])].sort(),
  };
}

/**
 * Nearest-rank percentile; null for an empty sample so callers never print 0
 * for "not measured".
 *
 * @param {number[]} values
 * @param {number} p percentile in (0, 100]
 * @returns {number|null}
 */
export function percentile(values, p) {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

/** Median / IQR / p90 summary per 02-experiment §5 reporting rules. */
export function summarize(values) {
  const clean = values.filter((value) => Number.isFinite(value));
  if (clean.length === 0) {
    return { count: 0, min: null, p50: null, p90: null, p95: null, max: null, iqr: null };
  }
  const p25 = percentile(clean, 25);
  const p75 = percentile(clean, 75);
  return {
    count: clean.length,
    min: Math.min(...clean),
    p50: percentile(clean, 50),
    p90: percentile(clean, 90),
    p95: percentile(clean, 95),
    max: Math.max(...clean),
    iqr: p25 === null || p75 === null ? null : Number((p75 - p25).toFixed(3)),
  };
}

/**
 * Deterministic navigation plan: warm priming first, then the cold block, then
 * the warm block. Fixed conditions are protocol, so the order is recorded
 * rather than randomized.
 *
 * @param {{cold?: number, warm?: number, warmup?: number}} [counts]
 */
export function buildNavigationPlan({ cold = RUN_COUNTS.cold, warm = RUN_COUNTS.warm, warmup = WARMUP_NAVIGATIONS } = {}) {
  const plan = [];
  for (let i = 0; i < warmup; i += 1) plan.push({ kind: 'warmup', index: i + 1, cache: 'warm' });
  for (let i = 0; i < cold; i += 1) plan.push({ kind: 'cold', index: i + 1, cache: 'cold' });
  for (let i = 0; i < warm; i += 1) plan.push({ kind: 'warm', index: i + 1, cache: 'warm' });
  return plan;
}

/**
 * Execute a navigation plan against an injected session factory.
 *
 * Cold runs get a fresh session each time; warm runs share one session after
 * its priming navigations. The factory shape keeps the runner testable
 * without a browser: `openSession({cache})` -> `{navigate(), close()}`.
 *
 * @param {Array<{kind: string, index: number, cache: string}>} plan
 * @param {{openSession: (options: {cache: string}) => Promise<{navigate: () => Promise<object>, close: () => Promise<void>}>}} hooks
 * @returns {Promise<{warmup: object[], cold: object[], warm: object[]}>}
 */
export async function executeNavigationPlan(plan, { openSession }) {
  const recorded = { warmup: [], cold: [], warm: [] };
  let warmSession = null;
  try {
    for (const step of plan) {
      if (step.cache === 'cold') {
        const session = await openSession({ cache: 'cold' });
        try {
          const metrics = await session.navigate();
          if (step.kind !== 'warmup') recorded.cold.push({ cache: 'cold', index: step.index, ...metrics });
        } finally {
          await session.close();
        }
        continue;
      }
      if (!warmSession) warmSession = await openSession({ cache: 'warm' });
      const metrics = await warmSession.navigate();
      if (step.kind === 'warmup') recorded.warmup.push({ cache: 'warm', index: step.index, ...metrics });
      else recorded.warm.push({ cache: 'warm', index: step.index, ...metrics });
    }
  } finally {
    if (warmSession) await warmSession.close();
  }
  return recorded;
}

const METRIC_KEYS = Object.freeze([
  'httpStatus', 'ttfbMs', 'dclMs', 'loadMs', 'fcpMs', 'lcpMs', 'cls',
  'requestCount', 'transferBytes', 'decodedBytes', 'jsTransferBytes', 'jsDecodedBytes',
  'longTaskCount', 'longTaskMs', 'jsHeapUsedBytes', 'scriptedNavigationMs',
]);

function column(rows, key) {
  return rows.map((row) => row[key]).filter((value) => Number.isFinite(value));
}

/**
 * Aggregate recorded runs into the median / IQR / p90 shape used in reports.
 * A metric absent from every run yields `count: 0` and null statistics.
 */
export function aggregateNavigation(recorded) {
  const aggregate = {};
  for (const cache of ['cold', 'warm']) {
    const rows = recorded[cache] ?? [];
    const stats = {};
    for (const key of METRIC_KEYS) stats[key] = summarize(column(rows, key));
    stats.inpMs = { ...summarize(column(rows, 'inpMs')), samples: rows.map((row) => Number.isFinite(row.inpMs) ? row.inpMs : null) };
    const a11yRows = rows.map((row) => row.a11y).filter(Boolean);
    stats.a11y = {
      imagesMissingAlt: a11yRows.length === 0 ? null : summarize(a11yRows.map((row) => row.imagesMissingAlt)).p50,
      interactiveWithoutName: a11yRows.length === 0 ? null : summarize(a11yRows.map((row) => row.interactiveWithoutName)).p50,
    };
    // Per-sample diagnostics for the scripted click, kept beside (never inside)
    // the metric so timing and thresholds are unchanged.
    stats.diagnostics = summarizeScriptedDiagnostics(rows.map((row) => row.scriptedNavigation));
    aggregate[cache] = stats;
  }
  aggregate.runs = {
    cold: (recorded.cold ?? []).length,
    warm: (recorded.warm ?? []).length,
    warmup: (recorded.warmup ?? []).length,
  };
  return aggregate;
}

function readPath(object, dotted) {
  return dotted.split('.').reduce((current, key) => (current == null ? undefined : current[key]), object);
}

/**
 * List required §6 frontend measurements that a receipt does not contain.
 * A listed item means "not obtained", not "zero".
 *
 * @param {object} measurements
 * @param {Record<string, string>} [required]
 * @returns {string[]}
 */
export function listUnmeasured(measurements, required = REQUIRED_METRICS) {
  const missing = [];
  for (const [dotted, label] of Object.entries(required)) {
    const value = readPath(measurements, dotted);
    if (value === null || value === undefined || (typeof value === 'number' && !Number.isFinite(value))) {
      missing.push(label);
    }
  }
  return missing;
}

/**
 * Build a receipt. `status` is derived, never asserted by the caller:
 * `not_run` when no measurement ran, `partial` when required items are absent,
 * `measured` otherwise.
 *
 * @param {{arm: string, mode: 'size'|'navigate', measurements: object, protocol: object, deviations?: string[], notes?: string[]}} input
 */
export function buildReceipt({ arm, mode, measurements, protocol, deviations = [], notes = [] }) {
  const unmeasured = listUnmeasured(measurements);
  const ran = measurements != null && (measurements.assets != null || measurements.navigation != null);
  const status = !ran ? 'not_run' : (unmeasured.length === 0 ? 'measured' : 'partial');
  return {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    kind: RECEIPT_KIND,
    command: 'frontend-measure',
    mode,
    status,
    experimentStatus: ran ? 'measured' : 'not_run',
    arm,
    protocol,
    measurements,
    unmeasured,
    deviations,
    notes,
    generatedAt: new Date().toISOString(),
  };
}

/**
 * The §7 frontend performance guardrails: exactly two, both mandatory.
 * gzip initial JS <= +15% regression, scripted p95 navigation <= +10%
 * regression. Any other frontend number (LCP, TTFB, heap) is reported by the
 * measurement receipts but is **not** a guardrail.
 */
export const FRONTEND_GUARDRAILS = Object.freeze([
  Object.freeze({
    id: 'initial-js-gzip',
    label: 'gzip initial JS bytes',
    limitPct: 15,
    metric: 'assets.initialJs.gzipBytes',
  }),
  Object.freeze({
    id: 'scripted-navigation-p95',
    label: 'scripted navigation p95 (cold, ms)',
    limitPct: 10,
    metric: 'navigation.cold.scriptedNavigationMs.p95',
  }),
]);

/** Spec-mandated arms for the frontend guardrails (treatment vs baseline). */
export const DEFAULT_ARMS = Object.freeze({ baseline: 'B', treatment: 'E' });

/**
 * Apply the §7 frontend performance guardrails (treatment vs baseline).
 *
 * A required value that is absent, non-finite or non-positive yields
 * `not_evaluated` with a named reason; it never yields `pass`.
 *
 * @param {{baseline: object, treatment: object}} input receipts
 * @returns {Array<{id: string, label: string, limitPct: number, metric: string,
 *   baseline: number|null, treatment: number|null, deltaPct: number|null,
 *   verdict: 'pass'|'fail'|'not_evaluated', reason: string|null}>}
 */
export function evaluateGuardrails({ baseline, treatment }) {
  const base = baseline?.measurements ?? {};
  const treat = treatment?.measurements ?? {};
  return FRONTEND_GUARDRAILS.map(({ id, label, limitPct, metric }) => {
    const baselineValue = readPath(base, metric);
    const treatmentValue = readPath(treat, metric);
    const item = {
      id,
      label,
      limitPct,
      metric,
      baseline: Number.isFinite(baselineValue) ? baselineValue : null,
      treatment: Number.isFinite(treatmentValue) ? treatmentValue : null,
      deltaPct: null,
      verdict: 'not_evaluated',
      reason: null,
    };
    const missingSides = [];
    if (!Number.isFinite(baselineValue)) missingSides.push('baseline');
    if (!Number.isFinite(treatmentValue)) missingSides.push('treatment');
    if (missingSides.length > 0) {
      item.reason = 'missing ' + metric + ' in ' + missingSides.join(' and ') + ' receipt; not judged, not passed';
      return item;
    }
    if (baselineValue <= 0) {
      item.reason = 'baseline ' + metric + ' is not positive (' + baselineValue + '); relative change is undefined';
      return item;
    }
    const deltaPct = Number((((treatmentValue - baselineValue) / baselineValue) * 100).toFixed(2));
    item.deltaPct = deltaPct;
    item.verdict = deltaPct <= limitPct ? 'pass' : 'fail';
    return item;
  });
}

/** Key-order-insensitive serialization, so condition maps compare by value. */
function stableStringify(value) {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  return '{' + Object.keys(value).sort()
    .map((key) => JSON.stringify(key) + ':' + stableStringify(value[key])).join(',') + '}';
}

/** Recorded run counts, preferring the aggregate and falling back to protocol. */
function runCountsOf(receipt) {
  return receipt?.measurements?.navigation?.runs ?? receipt?.protocol?.runs ?? null;
}

const RECEIPT_MODES = Object.freeze(['size', 'navigate']);

/** Declared sibling paths a receipt offers for the other half of its arm group. */
function declaredSources(receipt) {
  const raw = receipt?.sources ?? receipt?.protocol?.sources ?? null;
  const found = [];
  const collect = (value) => {
    if (typeof value === 'string') found.push(value);
    else if (value && typeof value === 'object') {
      if (typeof value.path === 'string') found.push(value.path);
      else for (const nested of Object.values(value)) collect(nested);
    }
  };
  collect(raw);
  return found;
}

function sameResolvedPath(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  return path.resolve(left) === path.resolve(right);
}

function isInsidePath(child, parent) {
  if (typeof child !== 'string' || typeof parent !== 'string') return false;
  const resolvedChild = path.resolve(child);
  const resolvedParent = path.resolve(parent);
  return resolvedChild === resolvedParent || resolvedChild.startsWith(resolvedParent + path.sep);
}

/**
 * Mode of a receipt: the declared \`mode\` when it names one of the two
 * measurement modes, otherwise inferred from the measurement block it carries.
 *
 * @param {object} receipt
 * @returns {'size'|'navigate'|null}
 */
export function receiptMode(receipt) {
  const declared = typeof receipt?.mode === 'string' ? receipt.mode.trim().toLowerCase() : null;
  if (RECEIPT_MODES.includes(declared)) return declared;
  const assets = receipt?.measurements?.assets != null;
  const navigation = receipt?.measurements?.navigation != null;
  if (assets && !navigation) return 'size';
  if (navigation && !assets) return 'navigate';
  return null;
}

/**
 * Merge the separate \`size\` and \`navigate\` receipts of one arm into the shape
 * the §7 guardrails read, after proving that they belong together: exactly one
 * receipt per mode, the same arm on both, and a path association (a dist
 * directory inside the receipt's arm directory, both files in one directory, or
 * an explicit \`sources\` declaration naming the sibling file).
 *
 * Any unproven or contradictory fact yields \`receipt: null\` plus an
 * \`ok: false\` check, so an unverified group can never be reported as passing.
 *
 * @param {{receipts: object|object[], files?: string[]}} input
 * @returns {{receipt: object|null, check: {id: string, ok: boolean, detail: string}}}
 */
export function mergeArmGroup({ receipts, files = [] }) {
  const list = Array.isArray(receipts) ? receipts : [receipts];
  const fileAt = (index) => (typeof files?.[index] === 'string' && files[index] !== '' ? files[index] : null);
  const problems = [];
  const byMode = new Map();
  if (list.length !== 2) problems.push('an arm group needs exactly one size and one navigate receipt, got ' + list.length);
  list.forEach((receipt, index) => {
    const mode = receiptMode(receipt);
    if (mode === null) {
      problems.push((fileAt(index) ?? '#' + (index + 1)) + ' is neither a size nor a navigate receipt');
      return;
    }
    if (byMode.has(mode)) problems.push('two ' + mode + ' receipts in one arm group');
    else byMode.set(mode, { receipt, file: fileAt(index) });
  });
  if (problems.length === 0 && byMode.size !== RECEIPT_MODES.length) {
    problems.push('missing ' + RECEIPT_MODES.filter((mode) => !byMode.has(mode)).join(' and ') + ' receipt');
  }
  const arms = [...byMode.entries()].map(([mode, entry]) => ({
    mode,
    arm: typeof entry.receipt?.arm === 'string' ? entry.receipt.arm.trim() : '',
  }));
  let detail = '';
  if (arms.length === RECEIPT_MODES.length) {
    const withoutArm = arms.filter((item) => item.arm === '');
    for (const item of withoutArm) problems.push(item.mode + ' receipt has no arm');
    if (withoutArm.length === 0) {
      if (arms.some((item) => item.arm !== arms[0].arm)) {
        problems.push('group mixes arms ' + arms.map((item) => item.mode + '=' + item.arm).join(', '));
      } else {
        detail = 'group arm ' + arms[0].arm;
      }
    }
    const navigate = byMode.get('navigate');
    const size = byMode.get('size');
    const declared = [...declaredSources(navigate.receipt), ...declaredSources(size.receipt)];
    const distDir = typeof size.receipt?.protocol?.distDir === 'string' ? size.receipt.protocol.distDir : null;
    const armDir = navigate.file ? path.dirname(navigate.file) : (size.file ? path.dirname(size.file) : null);
    const explicit = (navigate.file !== null && declared.some((entry) => sameResolvedPath(entry, navigate.file)))
      || (size.file !== null && declared.some((entry) => sameResolvedPath(entry, size.file)));
    const sameDirectory = navigate.file !== null && size.file !== null
      && sameResolvedPath(path.dirname(navigate.file), path.dirname(size.file));
    const distInside = distDir !== null && armDir !== null && isInsidePath(distDir, armDir);
    if (explicit) detail += '; an explicit sources declaration names the sibling receipt';
    else if (sameDirectory) detail += '; both receipts sit in ' + path.dirname(navigate.file);
    else if (distInside) detail += '; size distDir ' + distDir + ' is inside ' + armDir;
    else {
      problems.push('no path association: size distDir ' + (distDir ?? 'missing')
        + ' is outside the arm directory ' + (armDir ?? 'unknown') + ' and neither receipt declares sources');
    }
  }
  if (problems.length > 0) {
    return { receipt: null, check: { id: 'sources', ok: false, detail: problems.join('; ') } };
  }
  const navigateSide = byMode.get('navigate');
  const sizeSide = byMode.get('size');
  return {
    receipt: {
      ...navigateSide.receipt,
      arm: arms[0].arm,
      mode: 'combined',
      protocol: {
        ...(navigateSide.receipt?.protocol ?? {}),
        distDir: sizeSide.receipt?.protocol?.distDir ?? null,
        html: sizeSide.receipt?.protocol?.html ?? null,
        sources: { navigate: navigateSide.file, size: sizeSide.file },
      },
      measurements: {
        assets: sizeSide.receipt?.measurements?.assets ?? null,
        navigation: navigateSide.receipt?.measurements?.navigation ?? null,
      },
    },
    check: { id: 'sources', ok: true, detail: detail.replace(/^; /, '') },
  };
}

/** Resolve one comparison side: a single (merged) receipt, or a validated arm group. */
function resolveSide(receipts, files) {
  const list = Array.isArray(receipts) ? receipts : [receipts];
  if (list.length === 1) return { receipt: list[0], check: null };
  return mergeArmGroup({ receipts: list, files });
}


/**
 * Verify that two receipts may be compared at all: distinct spec arms,
 * identical fixed conditions and the §6 sample counts (10 cold + 10 warm).
 * An unknown fact is reported as `ok: false` with a named reason, because an
 * unverifiable comparison must never be reported as passing.
 *
 * @param {{baseline: object, treatment: object, baselineArm?: string, treatmentArm?: string}} input
 * @returns {Array<{id: string, ok: boolean, detail: string}>}
 */
export function checkComparability({
  baseline, treatment,
  baselineArm = DEFAULT_ARMS.baseline, treatmentArm = DEFAULT_ARMS.treatment,
}) {
  const checks = [];
  const armOf = (receipt) => (typeof receipt?.arm === 'string' && receipt.arm.trim() !== '' ? receipt.arm.trim() : null);
  const baseArm = armOf(baseline);
  const treatArm = armOf(treatment);
  const armProblems = [];
  if (baseArm === null) armProblems.push('baseline arm is missing');
  else if (baseArm !== baselineArm) armProblems.push('baseline arm ' + baseArm + ' != expected ' + baselineArm);
  if (treatArm === null) armProblems.push('treatment arm is missing');
  else if (treatArm !== treatmentArm) armProblems.push('treatment arm ' + treatArm + ' != expected ' + treatmentArm);
  if (baseArm !== null && treatArm !== null && baseArm === treatArm) {
    armProblems.push('baseline and treatment are the same arm ' + baseArm);
  }
  checks.push({
    id: 'arms',
    ok: armProblems.length === 0,
    detail: armProblems.length === 0
      ? 'baseline ' + baseArm + ' vs treatment ' + treatArm
      : armProblems.join('; '),
  });

  const baseConditions = baseline?.protocol?.conditions ?? null;
  const treatConditions = treatment?.protocol?.conditions ?? null;
  let conditionsOk = false;
  let conditionsDetail;
  if (baseConditions === null && treatConditions === null) {
    conditionsDetail = 'no fixed conditions recorded on either receipt; comparability unknown';
  } else if (baseConditions === null || treatConditions === null) {
    conditionsDetail = 'fixed conditions recorded on only one receipt; comparability unknown';
  } else if (stableStringify(baseConditions) === stableStringify(treatConditions)) {
    conditionsOk = true;
    conditionsDetail = 'identical fixed conditions';
  } else {
    conditionsDetail = 'conditions differ: baseline ' + stableStringify(baseConditions)
      + ' vs treatment ' + stableStringify(treatConditions);
  }
  checks.push({ id: 'conditions', ok: conditionsOk, detail: conditionsDetail });

  const sampleProblems = [];
  for (const [side, receipt] of [['baseline', baseline], ['treatment', treatment]]) {
    const runs = runCountsOf(receipt);
    if (runs === null || typeof runs !== 'object') {
      sampleProblems.push(side + ' run counts missing');
    } else {
      for (const block of ['cold', 'warm']) {
        const required = RUN_COUNTS[block];
        const actual = runs[block];
        if (!Number.isFinite(actual)) sampleProblems.push(side + ' ' + block + ' run count missing (required ' + required + ')');
        else if (actual < required) sampleProblems.push(side + ' ' + block + ' runs ' + actual + ' < required ' + required);
      }
    }
    // Declared run counts are not evidence; the recorded sample counts must cover them.
    for (const block of ['cold', 'warm']) {
      const stats = receipt?.measurements?.navigation?.[block];
      if (stats === null || typeof stats !== 'object') continue;
      const required = RUN_COUNTS[block];
      for (const [key, value] of Object.entries(stats)) {
        // §6 records INP where measurable, so its sample count can be lower than the run count.
        if (key === 'inpMs') continue;
        const count = value?.count;
        if (!Number.isFinite(count) || count <= 0 || count >= required) continue;
        sampleProblems.push(side + ' ' + block + ' ' + key + ' sample count ' + count + ' < required ' + required);
      }
    }
  }
  checks.push({
    id: 'samples',
    ok: sampleProblems.length === 0,
    detail: sampleProblems.length === 0
      ? 'cold ' + RUN_COUNTS.cold + ' + warm ' + RUN_COUNTS.warm + ' runs on both receipts'
      : sampleProblems.join('; '),
  });
  return checks;
}

/**
 * Compare two receipts against the §7 guardrails.
 *
 * `status`:
 *   - `pass`       both guardrails evaluated and within limits, preconditions verified,
 *   - `fail`       at least one guardrail exceeded its limit,
 *   - `incomplete` a required value or precondition is unknown (exit 3, never pass),
 *   - `not_run`    neither receipt carries any guardrail value.
 * Merged receipts (one file holding both the size and navigation blocks) are
 * fully supported: each guardrail reads its own measurement path. An arm may
 * also arrive as two receipts (one \`navigate\`, one \`size\`); they are merged only
 * after \`mergeArmGroup\` proves the group, otherwise the side stays unverified
 * and the comparison cannot pass.
 *
 * @param {{baseline: object, treatment: object, baselineArm?: string, treatmentArm?: string}} input
 */
export function compareReceipts({
  baseline, treatment,
  baselineArm = DEFAULT_ARMS.baseline, treatmentArm = DEFAULT_ARMS.treatment,
  baselineFiles = [], treatmentFiles = [],
}) {
  const baselineSide = resolveSide(baseline, baselineFiles);
  const treatmentSide = resolveSide(treatment, treatmentFiles);
  const checks = checkComparability({
    baseline: baselineSide.receipt,
    treatment: treatmentSide.receipt,
    baselineArm,
    treatmentArm,
  });
  if (baselineSide.check) checks.push({ ...baselineSide.check, id: 'sources-baseline' });
  if (treatmentSide.check) checks.push({ ...treatmentSide.check, id: 'sources-treatment' });
  const guardrails = evaluateGuardrails({ baseline: baselineSide.receipt, treatment: treatmentSide.receipt });
  const missing = guardrails.filter((item) => item.verdict === 'not_evaluated').map((item) => item.id);
  const failed = guardrails.filter((item) => item.verdict === 'fail');
  const allEvaluatedAndPassing = guardrails.every((item) => item.verdict === 'pass');
  const prerequisitesOk = checks.every((check) => check.ok === true);
  const anyValue = guardrails.some((item) => item.baseline !== null || item.treatment !== null);
  let status;
  if (failed.length > 0) status = 'fail';
  else if (allEvaluatedAndPassing && prerequisitesOk) status = 'pass';
  else if (!anyValue) status = 'not_run';
  else status = 'incomplete';
  const notes = [];
  if (missing.length > 0) notes.push('not evaluated (required, cannot pass): ' + missing.join(', '));
  if (!prerequisitesOk) {
    notes.push('comparability not verified: ' + checks.filter((check) => check.ok !== true).map((check) => check.id).join(', '));
  }
  const exitCode = status === 'fail' ? 1 : (status === 'pass' ? 0 : 3);
  return {
    status,
    exitCode,
    baselineArm,
    treatmentArm,
    comparability: { ok: prerequisitesOk, checks },
    guardrails,
    missing,
    notes,
  };
}

/* ---------------------------------------------------------------- */
/* Browser measurement (lazy Playwright import, never in tests)      */
/* ---------------------------------------------------------------- */

// Serialized into the page: records entries that exist only as observers.
function observerBootstrap() {
  const state = { lcp: 0, cls: 0, longTasks: [] };
  Object.defineProperty(window, '__ocfPerf', { value: state, configurable: true });
  const observe = (type, onEntries) => {
    try {
      new PerformanceObserver((list) => onEntries(list.getEntries())).observe({ type, buffered: true });
    } catch {
      /* unsupported entry type: metric stays null */
    }
  };
  observe('largest-contentful-paint', (entries) => {
    for (const entry of entries) state.lcp = Math.max(state.lcp, entry.startTime);
  });
  observe('layout-shift', (entries) => {
    for (const entry of entries) if (!entry.hadRecentInput) state.cls += entry.value;
  });
  observe('longtask', (entries) => {
    for (const entry of entries) state.longTasks.push(entry.duration);
  });
}

/** Observe Event Timing in the current document before the single Playwright click. */
export function startLabInp() {
  const perf = window.__ocfPerf;
  if (!perf) return false;
  let longest = null;
  const accumulate = (entries) => {
    for (const entry of entries) {
      if (entry.interactionId > 0 && Number.isFinite(entry.duration) && entry.duration > 0) {
        longest = Math.max(longest ?? 0, entry.duration);
      }
    }
  };
  try {
    const observer = new PerformanceObserver((list) => accumulate(list.getEntries()));
    observer.observe({ type: 'event', durationThreshold: 16 });
    perf.finishInp = () => {
      accumulate(observer.takeRecords());
      observer.disconnect();
      return longest;
    };
    return true;
  } catch {
    return false;
  }
}

/** Read pending and delivered entries from the click's document. */
export function readLabInp() {
  const perf = window.__ocfPerf;
  if (!perf?.finishInp) return null;
  const sample = perf.finishInp();
  delete perf.finishInp;
  return sample;
}

// Serialized into the page: reads real navigation and resource timing entries.
function collectPageMetrics() {
  const nav = performance.getEntriesByType('navigation')[0] ?? {};
  const paint = performance.getEntriesByType('paint') ?? [];
  const resources = performance.getEntriesByType('resource') ?? [];
  const positive = (value) => (Number.isFinite(value) && value > 0 ? value : null);
  const fcp = paint.find((entry) => entry.name === 'first-contentful-paint');
  let transferBytes = 0;
  let decodedBytes = 0;
  let jsTransferBytes = 0;
  let jsDecodedBytes = 0;
  for (const resource of resources) {
    transferBytes += resource.transferSize ?? 0;
    decodedBytes += resource.decodedBodySize ?? 0;
    if (resource.initiatorType === 'script' || /\.m?js(\?|$)/.test(resource.name)) {
      jsTransferBytes += resource.transferSize ?? 0;
      jsDecodedBytes += resource.decodedBodySize ?? 0;
    }
  }
  const perf = window.__ocfPerf ?? { lcp: 0, cls: 0, longTasks: [] };
  const interactiveWithoutName = [...document.querySelectorAll('button, [role="button"], a[href]')]
    .filter((element) => {
      const text = (element.getAttribute('aria-label') ?? element.textContent ?? '').trim();
      return text.length === 0 && !element.getAttribute('aria-labelledby');
    }).length;
  const imagesMissingAlt = [...document.images].filter((image) => !image.hasAttribute('alt')).length;
  return {
    ttfbMs: positive(nav.responseStart),
    dclMs: positive(nav.domContentLoadedEventEnd),
    loadMs: positive(nav.loadEventEnd),
    fcpMs: fcp ? fcp.startTime : null,
    lcpMs: perf.lcp > 0 ? perf.lcp : null,
    cls: Number.isFinite(perf.cls) ? perf.cls : null,
    requestCount: resources.length,
    transferBytes,
    decodedBytes,
    jsTransferBytes,
    jsDecodedBytes,
    longTaskCount: perf.longTasks.length,
    longTaskMs: perf.longTasks.reduce((total, duration) => total + duration, 0),
    a11y: { imagesMissingAlt, interactiveWithoutName },
    documentTitle: document.title,
    finalUrl: location.href,
  };
}

async function takeHeapMetrics(cdp) {
  try {
    const { metrics } = await cdp.send('Performance.getMetrics');
    const heap = metrics.find((entry) => entry.name === 'JSHeapUsedSize');
    return heap ? Math.round(heap.value) : null;
  } catch {
    return null;
  }
}

/**
 * Diagnostic-only phase marks for one scripted click sample.
 *
 * These never feed `scriptedNavigationMs` or any guardrail: the metric keeps
 * its original definition (click start -> configured wait signal) and the
 * diagnostics are passive observations taken around it. Resource URLs are
 * reduced to their pathname, so no origin, query string or personal value is
 * recorded. `null` means "not observed" and is never reported as zero.
 */
export const SCRIPTED_DIAGNOSTIC_VISIBILITY_MS = 5000;
/**
 * Content markers for the visibility phase, in priority order: the title of the
 * rendered detail article.
 *
 * Only detail content may match. The article list that is still on screen after
 * the click renders <li><h2><a>… on arm B and <article><h2>… on arm E, so
 * 'main', 'main h1' and 'main article' all report the *list* as visible
 * content. Neither detail loading state carries a title (arm B: <article
 * aria-busy> holding a status <p>; arm E: a bare status <p>), so an h1 inside
 * the detail <article> proves the real body is on screen and rules out both the
 * list and the "Loading …" placeholder.
 */
export const CONTENT_VISIBLE_SELECTORS = Object.freeze(['main article h1']);

/** Pathname of a resource URL, or '' when it cannot be parsed. */
export function resourcePath(rawUrl, base = 'http://127.0.0.1') {
  try {
    return new URL(String(rawUrl), base).pathname;
  } catch {
    return '';
  }
}

function isApiRequest(resourceType, path) {
  return (resourceType === 'fetch' || resourceType === 'xhr') && path.includes('/api/');
}

/**
 * A detail API call is the document read for the clicked article, not any
 * other API traffic the navigation may also trigger (categories, prefetch).
 */
function isDetailApiRequest(path) {
  return path.includes('/api/') && path.includes('/articles/');
}

/**
 * Pure per-sample recorder: the Playwright glue only forwards events, so the
 * classification is deterministic and testable without a browser.
 *
 * @param {{action?: object, initialUrl?: string|null, startedAt?: number, now?: () => number}} [input]
 */
export function createScriptedNavigationRecorder({ action = {}, initialUrl = null, startedAt = Date.now(), now = () => Date.now() } = {}) {
  const elapsed = () => Math.max(0, Math.round(now() - startedAt));
  const sample = {
    ms: null,
    urlChanged: false,
    clickToUrlMs: null,
    detailApi: null,
    detailApiCount: 0,
    apiCount: 0,
    apiPaths: [],
    lazyChunk: null,
    lazyChunkCount: 0,
    contentVisible: null,
    contentVisibleMs: null,
    contentVisibleSelector: action.expectSelector ?? action.contentSelector ?? CONTENT_VISIBLE_SELECTORS[0],
    failure: null,
  };
  return {
    recordUrlChange(at = elapsed()) {
      if (sample.clickToUrlMs === null) sample.clickToUrlMs = Math.max(0, Math.round(at));
    },
    recordResponse({ url, resourceType, status } = {}) {
      const resource = resourcePath(url);
      if (!resource) return;
      const code = Number.isFinite(status) ? status : null;
      if (isApiRequest(resourceType, resource)) {
        sample.apiCount += 1;
        if (!sample.apiPaths.includes(resource)) sample.apiPaths.push(resource);
        if (isDetailApiRequest(resource)) {
          sample.detailApiCount += 1;
          if (sample.detailApi === null) sample.detailApi = { path: resource, status: code, ms: elapsed() };
        }
        return;
      }
      // The initial bundle is already loaded before the click, so a script
      // response after it is a lazily fetched chunk.
      if (resourceType === 'script') {
        sample.lazyChunkCount += 1;
        if (sample.lazyChunk === null) sample.lazyChunk = { path: resource, status: code, ms: elapsed() };
      }
    },
    finish({ ms = null, finalUrl = null, contentVisible = null, contentVisibleMs = null, failure = null } = {}) {
      sample.ms = Number.isFinite(ms) ? ms : null;
      sample.failure = failure;
      sample.contentVisible = contentVisible;
      sample.contentVisibleMs = Number.isFinite(contentVisibleMs) ? Math.round(contentVisibleMs) : null;
      // A router can commit a URL without an observable frame navigation; the
      // final URL still proves the click reached its target, but the click-to-URL
      // duration stays null instead of being guessed.
      if (sample.clickToUrlMs === null && initialUrl !== null && finalUrl !== null && finalUrl !== initialUrl) {
        sample.urlChanged = true;
      }
      sample.urlChanged = sample.urlChanged || sample.clickToUrlMs !== null;
      return { ...sample };
    },
  };
}

/**
 * Summarize per-sample diagnostics: how many samples reached each phase, how
 * often it was seen, and the median duration of each observed phase.
 *
 * @param {Array<object|null|undefined>} samples
 */
export function summarizeScriptedDiagnostics(samples = []) {
  const clean = (samples ?? []).filter((sample) => sample && typeof sample === 'object').map((sample) => ({ ...sample }));
  const phase = (pick) => {
    const values = clean.map(pick).filter((value) => Number.isFinite(value));
    return { count: values.length, p50: percentile(values, 50) };
  };
  return {
    samples: clean.length,
    urlChangedCount: clean.filter((sample) => sample.urlChanged === true).length,
    clickToUrlMs: phase((sample) => sample.clickToUrlMs),
    detailApiSeenCount: clean.filter((sample) => sample.detailApi != null).length,
    detailApiMs: phase((sample) => (sample.detailApi == null ? null : sample.detailApi.ms)),
    detailApiStatuses: [...new Set(clean.map((sample) => sample.detailApi?.status).filter((value) => Number.isFinite(value)))],
    lazyChunkSeenCount: clean.filter((sample) => sample.lazyChunk != null).length,
    lazyChunkMs: phase((sample) => (sample.lazyChunk == null ? null : sample.lazyChunk.ms)),
    contentVisibleCount: clean.filter((sample) => sample.contentVisible === true).length,
    contentVisibleMs: phase((sample) => sample.contentVisibleMs),
    failureCount: clean.filter((sample) => sample.failure != null).length,
    perSample: clean,
  };
}

// Bounded, diagnostic-only visibility probe: it runs after the metric's wait
// signal, so it can delay the next sample but never the recorded value.
async function probeContentVisible(page, selectors, timeoutMs) {
  const startedAt = Date.now();
  try {
    await page.waitForFunction((list) => list.some((selector) => {
      const element = document.querySelector(selector);
      if (!element) return false;
      const style = window.getComputedStyle(element);
      const box = element.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden'
        && box.width > 0 && box.height > 0 && (element.textContent ?? '').trim().length > 0;
    }), selectors, { timeout: timeoutMs, polling: 100 });
    return { visible: true, ms: Date.now() - startedAt };
  } catch {
    return { visible: false, ms: null };
  }
}

export async function measureScriptedNavigation(page, action) {
  const timeout = action.timeoutMs ?? 15000;
  const initialUrl = page.url();
  const recorder = createScriptedNavigationRecorder({ action, initialUrl, startedAt: Date.now() });
  const onResponse = (response) => {
    try {
      recorder.recordResponse({
        url: response.url(),
        resourceType: response.request().resourceType(),
        status: response.status(),
      });
    } catch {
      // A response from a closing page must not disturb the sample.
    }
  };
  const onFrameNavigated = (frame) => {
    if (typeof page.mainFrame === 'function' && frame !== page.mainFrame()) return;
    recorder.recordUrlChange();
  };
  const selectors = action.expectSelector
    ? [action.expectSelector]
    : (action.contentSelectors ?? CONTENT_VISIBLE_SELECTORS);
  page.on('response', onResponse);
  page.on('framenavigated', onFrameNavigated);
  const started = Date.now();
  let ms = null;
  let failure = null;
  let probe = { visible: false, ms: null };
  try {
    try {
      await page.click(action.selector, { timeout });
      if (action.expectUrlContains) {
        await page.waitForURL((url) => url.toString().includes(action.expectUrlContains), { timeout });
      } else if (action.expectSelector) {
        await page.waitForSelector(action.expectSelector, { state: 'visible', timeout });
      } else {
        await page.waitForLoadState('networkidle', { timeout });
      }
      // The metric ends exactly here, at the configured wait signal; the
      // content phase below is diagnostic and never enters the recorded value.
      ms = Date.now() - started;
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    // The response listener stays attached until the detail content is really
    // visible. A client-side router commits its URL as soon as the route
    // resolves, while the detail document it renders is still in flight, so
    // detaching at the wait signal above dropped the very response that proves
    // the phase.
    probe = await probeContentVisible(page, selectors, Math.min(SCRIPTED_DIAGNOSTIC_VISIBILITY_MS, timeout));
  } finally {
    // Removed on every path (success, probe timeout, thrown error) so a failed
    // sample can never leak listeners into the next one.
    page.off('response', onResponse);
    page.off('framenavigated', onFrameNavigated);
  }
  const diagnostics = recorder.finish({
    ms,
    finalUrl: page.url(),
    contentVisible: probe.visible,
    contentVisibleMs: probe.ms === null || ms === null ? null : ms + probe.ms,
    failure,
  });
  return { ms, diagnostics };
}

async function openBrowserSession({ browser, url, cache, action, conditions }) {
  const context = await browser.newContext({
    viewport: conditions.viewport,
    deviceScaleFactor: conditions.deviceScaleFactor,
    locale: conditions.locale,
    timezoneId: conditions.timezoneId,
    reducedMotion: conditions.reducedMotion,
  });
  await context.addInitScript(observerBootstrap);
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: cache === 'cold' });
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: conditions.network.latencyMs,
    downloadThroughput: (conditions.network.downloadKbps * 1024) / 8,
    uploadThroughput: (conditions.network.uploadKbps * 1024) / 8,
  });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: conditions.cpuThrottleRate });
  await cdp.send('Performance.enable').catch(() => {});
  const navigate = async () => {
    const response = await page.goto(url, { waitUntil: 'load', timeout: conditions.navigationTimeoutMs });
    await page.waitForTimeout(conditions.settleMs);
    const metrics = await page.evaluate(collectPageMetrics);
    const jsHeapUsedBytes = await takeHeapMetrics(cdp);
    let scriptedNavigationMs = null;
    let scriptedNavigation = null;
    let inpMs = null;
    if (action) {
      const observingInp = await page.evaluate(startLabInp).catch(() => false);
      // Diagnostics never gate anything: a failing click still records what was
      // observed, and the metric stays null exactly as before.
      const outcome = await measureScriptedNavigation(page, action).catch(() => null);
      scriptedNavigationMs = outcome?.ms ?? null;
      scriptedNavigation = outcome?.diagnostics ?? null;
      if (observingInp) {
        // Give the next paint and observer delivery time after the existing action metric.
        inpMs = await page.waitForTimeout(conditions.settleMs)
          .then(() => page.evaluate(readLabInp)).catch(() => null);
      }
    }
    return {
      httpStatus: response ? response.status() : null, ...metrics, jsHeapUsedBytes,
      scriptedNavigationMs, scriptedNavigation, inpMs,
    };
  };
  return { navigate, close: () => context.close() };
}

/**
 * Measure one arm's frontend under the fixed §6 conditions.
 *
 * @param {{url: string, arm: string, cold?: number, warm?: number, warmup?: number,
 *   action?: {selector: string, expectUrlContains?: string, expectSelector?: string, timeoutMs?: number}|null,
 *   conditions?: typeof FIXED_CONDITIONS}} input
 * @returns {Promise<{receipt: object, recorded: object, aggregate: object}>}
 */
export async function measureNavigation({
  url, arm, cold = RUN_COUNTS.cold, warm = RUN_COUNTS.warm, warmup = WARMUP_NAVIGATIONS,
  action = null, conditions = FIXED_CONDITIONS,
}) {
  const playwright = await import('@playwright/test').catch(() => null);
  if (!playwright?.chromium) {
    throw new MeasureError('browser_unavailable',
      'Playwright chromium is unavailable; run pnpm install and pnpm exec playwright install chromium', { url });
  }
  const browser = await playwright.chromium.launch({ headless: conditions.headless });
  const plan = buildNavigationPlan({ cold, warm, warmup });
  let recorded;
  try {
    recorded = await executeNavigationPlan(plan, {
      openSession: ({ cache }) => openBrowserSession({ browser, url, cache, action, conditions }),
    });
  } finally {
    await browser.close();
  }
  const aggregate = aggregateNavigation(recorded);
  const allRuns = [...(recorded.cold ?? []), ...(recorded.warm ?? [])];
  const zeroTransfer = allRuns.filter((row) => row.decodedBytes > 0 && row.transferBytes === 0).length;
  const deviations = [];
  if (zeroTransfer > 0) {
    deviations.push('0 transferSize on ' + zeroTransfer + ' runs (cross-origin without Timing-Allow-Origin); decoded bytes used');
  }
  if (!action?.selector) deviations.push('scripted navigation latency not configured (--action-selector missing)');
  const receipt = buildReceipt({
    arm,
    mode: 'navigate',
    measurements: { assets: null, navigation: aggregate },
    protocol: { spec: '02-experiment#6', url, plan, conditions, cold, warm, warmup, action, runs: aggregate.runs },
    deviations,
    notes: [
      'LCP / CLS / long tasks read from buffered PerformanceObserver entries after load plus the settle window',
      'Lab INP is the longest Event Timing duration with a nonzero interactionId for the single scripted Playwright click. It covers that click only; field INP covers interactions over a real visit.',
      'Lab INP samples are null without a configured click or an eligible entry. Event Timing support, its 16 ms minimum observation threshold, the bounded settle window, and replacement of the click document limit what can be observed.',
      'scripted navigation diagnostics (click->URL, detail API, lazy chunk, content visible) are recorded per sample beside scriptedNavigationMs and never change its timing or the guardrails',
    ],
  });
  return { receipt, recorded, aggregate };
}

/* ---------------------------------------------------------------- */
/* CLI                                                               */
/* ---------------------------------------------------------------- */

export const USAGE = [
  'Usage:',
  '  node benchmarks/analysis/frontend-measure.mjs plan [--json]',
  '  node benchmarks/analysis/frontend-measure.mjs size --arm <A|B|E> --dist <dir> [--json] [--out <file>]',
  '  node benchmarks/analysis/frontend-measure.mjs navigate --arm <A|B|E> --url <url> [--cold 10] [--warm 10] [--warmup 1]',
  '      [--action-selector <css>] [--action-expect-url <text>] [--action-expect-selector <css>] [--json] [--out <file>]',
  '  node benchmarks/analysis/frontend-measure.mjs compare --baseline <receipt.json[,size.json]> --treatment <receipt.json[,size.json]>',
  '      [--baseline-arm B] [--treatment-arm E] [--json] [--out <file>]',
  '      one side may be a merged receipt or its separate navigate + size receipts (repeated or comma-separated)',
  '',
  'Exit codes: 0 measured/pass, 1 guardrail or measurement failure, 2 usage error, 3 not run.',
].join('\n');

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = { command, json: false };
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (!token.startsWith('--')) throw new MeasureError('usage', 'unexpected argument: ' + token);
    const key = token.slice(2);
    if (key === 'json') {
      options.json = true;
      continue;
    }
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) throw new MeasureError('usage', 'missing value for --' + key);
    i += 1;
    if (key === 'baseline' || key === 'treatment') {
      // one arm may be split over its navigate + size receipts, given as
      // repeated flags or as a comma-separated list
      const parts = value.split(',').map((item) => item.trim()).filter((item) => item !== '');
      const list = receiptFiles(options[key]).concat(parts);
      if (list.length > 2) throw new MeasureError('usage', '--' + key + ' accepts at most two receipts (navigate, size)');
      options[key] = list.length === 1 ? list[0] : list;
      continue;
    }
    options[key.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = value;
  }
  return options;
}

function positiveInt(value, fallback, name) {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new MeasureError('usage', '--' + name + ' must be a positive integer');
  return parsed;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return 'NA';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KiB';
  return (bytes / (1024 * 1024)).toFixed(2) + ' MiB';
}

function formatStats(stats) {
  if (!stats || stats.count === 0) return 'NA';
  return 'p50 ' + stats.p50.toFixed(1) + ' / p90 ' + stats.p90.toFixed(1) + ' / p95 ' + stats.p95.toFixed(1);
}

function humanSizeReport(receipt) {
  const assets = receipt.measurements.assets;
  const lines = [
    '# frontend asset weight - arm ' + receipt.arm,
    'status: ' + receipt.status + ' | dist: ' + assets.distDir,
    '',
    '| scope | raw | gzip | brotli |',
    '| --- | --- | --- | --- |',
    '| initial JS (' + assets.initialJs.files.length + ' files) | ' + formatBytes(assets.initialJs.rawBytes) + ' | ' + formatBytes(assets.initialJs.gzipBytes) + ' | ' + formatBytes(assets.initialJs.brotliBytes) + ' |',
    '| initial CSS (' + assets.initialCss.files.length + ' files) | ' + formatBytes(assets.initialCss.rawBytes) + ' | ' + formatBytes(assets.initialCss.gzipBytes) + ' | ' + formatBytes(assets.initialCss.brotliBytes) + ' |',
    '| all ' + assets.totals.files + ' files | ' + formatBytes(assets.totals.rawBytes) + ' | ' + formatBytes(assets.totals.gzipBytes) + ' | ' + formatBytes(assets.totals.brotliBytes) + ' |',
    '',
    '## initial JS chunks',
  ];
  for (const file of assets.files.filter((entry) => assets.initialJs.files.includes(entry.path))) {
    lines.push('- ' + file.path + ': raw ' + formatBytes(file.rawBytes) + ', gzip ' + formatBytes(file.gzipBytes) + ', brotli ' + formatBytes(file.brotliBytes));
  }
  if (assets.unresolved.length > 0) lines.push('', 'unresolved references: ' + assets.unresolved.join(', '));
  lines.push('', '## not obtained (' + receipt.unmeasured.length + ')');
  for (const item of receipt.unmeasured) lines.push('- ' + item);
  return lines.join('\n');
}

function humanNavigationReport(receipt) {
  const nav = receipt.measurements.navigation;
  const lines = [
    '# frontend navigation - arm ' + receipt.arm,
    'status: ' + receipt.status + ' | url: ' + receipt.protocol.url,
    'runs: cold ' + nav.runs.cold + ', warm ' + nav.runs.warm + ', warmup ' + nav.runs.warmup,
    '',
    '| metric | cold | warm |',
    '| --- | --- | --- |',
  ];
  for (const key of ['ttfbMs', 'fcpMs', 'lcpMs', 'dclMs', 'loadMs', 'scriptedNavigationMs', 'inpMs', 'jsHeapUsedBytes', 'longTaskMs']) {
    lines.push('| ' + key + ' | ' + formatStats(nav.cold[key]) + ' | ' + formatStats(nav.warm[key]) + ' |');
  }
  for (const cache of ['cold', 'warm']) {
    const diagnostics = nav[cache]?.diagnostics;
    if (!diagnostics || diagnostics.samples === 0) continue;
    lines.push('', '## ' + cache + ' scripted diagnostics (advisory, not gated)');
    lines.push('- samples ' + diagnostics.samples
      + ' | click->URL ' + diagnostics.urlChangedCount
      + ' | detail API ' + diagnostics.detailApiSeenCount
      + ' | lazy chunk ' + diagnostics.lazyChunkSeenCount
      + ' | content visible ' + diagnostics.contentVisibleCount
      + (diagnostics.failureCount ? ' | failures ' + diagnostics.failureCount : ''));
    lines.push('- p50 ms: click->URL ' + formatStats(diagnostics.clickToUrlMs)
      + ' | detail API ' + formatStats(diagnostics.detailApiMs)
      + ' | lazy chunk ' + formatStats(diagnostics.lazyChunkMs)
      + ' | content visible ' + formatStats(diagnostics.contentVisibleMs));
  }
  lines.push('', 'a11y: images missing alt ' + (nav.cold.a11y.imagesMissingAlt ?? 'NA')
    + ', interactive without name ' + (nav.cold.a11y.interactiveWithoutName ?? 'NA'));
  lines.push('', '## not obtained (' + receipt.unmeasured.length + ')');
  for (const item of receipt.unmeasured) lines.push('- ' + item);
  if (receipt.deviations.length > 0) {
    lines.push('', '## deviations');
    for (const item of receipt.deviations) lines.push('- ' + item);
  }
  return lines.join('\n');
}

/** Normalize one compare side (\`--baseline\`/\`--treatment\`) into a file list. */
function receiptFiles(value) {
  if (value === undefined) return [];
  return (Array.isArray(value) ? value : [value]).map((item) => String(item).trim()).filter((item) => item !== '');
}

/** Read one side's receipts; unreadable or invalid JSON is a named failure. */
async function readReceiptDocs(files) {
  return Promise.all(files.map(async (file) => {
    let text;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      throw new MeasureError('receipt_unreadable', 'cannot read receipt ' + file + ': ' + error.message, { file });
    }
    try {
      return JSON.parse(text);
    } catch (error) {
      throw new MeasureError('receipt_invalid', 'receipt ' + file + ' is not valid JSON: ' + error.message, { file });
    }
  }));
}

async function writeOut(outPath, payload) {
  await mkdir(path.dirname(path.resolve(outPath)), { recursive: true });
  await writeFile(outPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
}

/**
 * CLI entry point. Returns the process exit code instead of exiting so tests
 * can drive it without spawning a shell.
 *
 * @param {string[]} [argv]
 * @param {{stdout: (text: string) => void}} [io]
 */
export async function main(argv = process.argv.slice(2), io = { stdout: (text) => process.stdout.write(text + '\n') }) {
  const options = parseArgs(argv);
  if (!options.command || options.command === 'help') {
    io.stdout(USAGE);
    return 2;
  }
  if (options.command === 'plan') {
    const payload = {
      protocol: '02-experiment#6 frontend',
      conditions: FIXED_CONDITIONS,
      runs: RUN_COUNTS,
      warmup: WARMUP_NAVIGATIONS,
      plan: buildNavigationPlan(),
      requiredMetrics: REQUIRED_METRICS,
    };
    io.stdout(JSON.stringify(payload, null, 2));
    return 0;
  }
  if (options.command === 'size') {
    if (!options.arm || !options.dist) throw new MeasureError('usage', 'size requires --arm and --dist');
    const assets = await measureDist({ distDir: options.dist });
    const receipt = buildReceipt({
      arm: options.arm,
      mode: 'size',
      measurements: { assets, navigation: null },
      protocol: { spec: '02-experiment#6', distDir: options.dist, html: assets.html },
      deviations: ['navigation metrics need the navigate mode against a running preview server'],
    });
    if (options.out) await writeOut(options.out, receipt);
    io.stdout(options.json ? JSON.stringify(receipt, null, 2) : humanSizeReport(receipt));
    return 0;
  }
  if (options.command === 'navigate') {
    if (!options.arm || !options.url) throw new MeasureError('usage', 'navigate requires --arm and --url');
    const action = options.actionSelector
      ? {
        selector: options.actionSelector,
        expectUrlContains: options.actionExpectUrl ?? null,
        expectSelector: options.actionExpectSelector ?? null,
      }
      : null;
    try {
      const { receipt } = await measureNavigation({
        url: options.url,
        arm: options.arm,
        cold: positiveInt(options.cold, RUN_COUNTS.cold, 'cold'),
        warm: positiveInt(options.warm, RUN_COUNTS.warm, 'warm'),
        warmup: positiveInt(options.warmup, WARMUP_NAVIGATIONS, 'warmup'),
        action,
      });
      if (options.out) await writeOut(options.out, receipt);
      io.stdout(options.json ? JSON.stringify(receipt, null, 2) : humanNavigationReport(receipt));
      return 0;
    } catch (error) {
      if (error instanceof MeasureError && error.code === 'browser_unavailable') {
        const receipt = buildReceipt({
          arm: options.arm,
          mode: 'navigate',
          measurements: { assets: null, navigation: null },
          protocol: { spec: '02-experiment#6', url: options.url },
          deviations: [error.message],
          notes: ['NOT_RUN: browser missing; no numbers were produced'],
        });
        if (options.out) await writeOut(options.out, receipt);
        io.stdout(options.json ? JSON.stringify(receipt, null, 2) : 'NOT_RUN: ' + error.message);
        return 3;
      }
      throw error;
    }
  }
  if (options.command === 'compare') {
    const baselineFiles = receiptFiles(options.baseline);
    const treatmentFiles = receiptFiles(options.treatment);
    if (baselineFiles.length === 0 || treatmentFiles.length === 0) {
      throw new MeasureError('usage', 'compare requires --baseline and --treatment');
    }
    const [baselineDocs, treatmentDocs] = await Promise.all([
      readReceiptDocs(baselineFiles),
      readReceiptDocs(treatmentFiles),
    ]);
    const comparison = compareReceipts({
      baseline: baselineDocs,
      treatment: treatmentDocs,
      baselineFiles,
      treatmentFiles,
      baselineArm: options.baselineArm ?? DEFAULT_ARMS.baseline,
      treatmentArm: options.treatmentArm ?? DEFAULT_ARMS.treatment,
    });
    const side = (docs, files) => ({
      arm: docs.every((doc) => doc.arm === docs[0].arm) ? docs[0].arm ?? null : null,
      mode: docs.length === 1 ? docs[0].mode ?? null : 'combined',
      status: docs.map((doc) => doc.status ?? null).join('+') || null,
      file: files[0],
      files,
    });
    const payload = {
      schemaVersion: RECEIPT_SCHEMA_VERSION,
      kind: 'frontend-guardrail-receipt',
      command: 'compare',
      spec: '02-experiment#7',
      status: comparison.status,
      baseline: side(baselineDocs, baselineFiles),
      treatment: side(treatmentDocs, treatmentFiles),
      required: FRONTEND_GUARDRAILS.map(({ id, label, limitPct, metric }) => ({ id, label, limitPct, metric })),
      comparability: comparison.comparability,
      guardrails: comparison.guardrails,
      missing: comparison.missing,
      notes: comparison.notes,
    };
    if (options.out) await writeOut(options.out, payload);
    if (options.json) io.stdout(JSON.stringify(payload, null, 2));
    else {
      const lines = [
        '# frontend guardrails (treatment vs baseline)',
        'status: ' + comparison.status + ' | baseline ' + (payload.baseline.arm ?? 'NA') + ' vs treatment ' + (payload.treatment.arm ?? 'NA'),
        '',
        '| guardrail | baseline | treatment | delta % | limit % | verdict |',
        '| --- | --- | --- | --- | --- | --- |',
      ];
      for (const guardrail of comparison.guardrails) {
        lines.push('| ' + guardrail.label + ' | ' + (guardrail.baseline ?? 'NA') + ' | ' + (guardrail.treatment ?? 'NA')
          + ' | ' + (guardrail.deltaPct ?? 'NA') + ' | ' + guardrail.limitPct + ' | ' + guardrail.verdict + ' |');
      }
      lines.push('', '## comparability');
      for (const check of comparison.comparability.checks) {
        lines.push('- ' + check.id + ': ' + (check.ok === true ? 'ok' : 'not verified') + ' - ' + check.detail);
      }
      if (comparison.notes.length > 0) {
        lines.push('', '## notes');
        for (const note of comparison.notes) lines.push('- ' + note);
      }
      io.stdout(lines.join('\n'));
    }
    return comparison.exitCode;
  }
  throw new MeasureError('usage', 'unknown command: ' + options.command);
}

const isEntry = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntry) {
  main()
    .then((code) => process.exit(code))
    .catch((error) => {
      const code = error instanceof MeasureError && error.code === 'usage' ? 2 : 1;
      process.stderr.write(JSON.stringify({ kind: 'frontend-measure-error', code: error.code ?? 'error', message: error.message }, null, 2) + '\n');
      process.exit(code);
    });
}
