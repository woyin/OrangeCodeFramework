import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  FIXED_CONDITIONS,
  FRONTEND_GUARDRAILS,
  RUN_COUNTS,
  WARMUP_NAVIGATIONS,
  CONTENT_VISIBLE_SELECTORS,
  aggregateNavigation,
  startLabInp,
  readLabInp,
  buildNavigationPlan,
  createScriptedNavigationRecorder,
  buildReceipt,
  checkComparability,
  compareReceipts,
  entryAssets,
  evaluateGuardrails,
  executeNavigationPlan,
  resourcePath,
  summarizeScriptedDiagnostics,
  listUnmeasured,
  main,
  measureDist,
  measureScriptedNavigation,
  mergeArmGroup,
  percentile,
  resolveInitialChunks,
  staticSpecifiers,
  summarize,
} from '../../benchmarks/analysis/frontend-measure.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// Temporary artifacts stay inside the project .ocf directory.
async function withTempDir(fn) {
  await mkdir(path.join(repoRoot, '.ocf'), { recursive: true });
  const dir = await mkdtemp(path.join(repoRoot, '.ocf', 'frontend-measure-test-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function writeFixtureDist(dir) {
  const assets = path.join(dir, 'assets');
  await mkdir(assets, { recursive: true });
  await writeFile(path.join(dir, 'index.html'), [
    '<!doctype html><html><head>',
    '<link rel="stylesheet" href="/assets/index-abc.css">',
    '<link rel="modulepreload" href="/assets/vendor-abc.js">',
    '</head><body><div id="app"></div>',
    '<script type="module" crossorigin src="/assets/index-abc.js"></script>',
    '</body></html>',
  ].join(''));
  await writeFile(path.join(assets, 'index-abc.js'),
    "import { createApp } from './vendor-abc.js';\nimport './styles-side.js';\nexport const lazy = () => import('./lazy-abc.js');\ncreateApp();\n");
  await writeFile(path.join(assets, 'vendor-abc.js'), "export const createApp = () => 'ok';\nexport { helper } from './helper-abc.js';\n");
  await writeFile(path.join(assets, 'helper-abc.js'), 'export const helper = 1;\n');
  await writeFile(path.join(assets, 'styles-side.js'), 'export const side = true;\n');
  await writeFile(path.join(assets, 'lazy-abc.js'), "import './deep-lazy.js';\nexport const lazyValue = 2;\n");
  await writeFile(path.join(assets, 'deep-lazy.js'), 'export const deep = 3;\n');
  await writeFile(path.join(assets, 'index-abc.css'), 'body{margin:0}\n');
  return dir;
}

test('percentile and summarize report null for empty samples', () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([10], 95), 10);
  assert.equal(percentile([1, 2, 3, 4, 5], 50), 3);
  assert.equal(percentile([1, 2, 3, 4, 5], 95), 5);
  const empty = summarize([]);
  assert.deepEqual(empty, { count: 0, min: null, p50: null, p90: null, p95: null, max: null, iqr: null });
  const stats = summarize([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(stats.count, 10);
  assert.equal(stats.min, 1);
  assert.equal(stats.max, 10);
  assert.ok(stats.p50 >= 5 && stats.p50 <= 6);
  assert.ok(stats.p95 >= 10);
  assert.ok(stats.iqr > 0);
});

test('staticSpecifiers ignores dynamic imports', () => {
  const source = [
    "import { a } from './a.js';",
    "import './side.js';",
    "export { b } from './b.js';",
    "export * from './c.js';",
    "const lazy = () => import('./lazy.js');",
  ].join('\n');
  const specifiers = staticSpecifiers(source).sort();
  assert.deepEqual(specifiers, ['./a.js', './b.js', './c.js', './side.js']);
});

test('resolveInitialChunks follows the static closure only', () => {
  const sources = new Map([
    ['assets/index.js', "import './vendor.js';\nimport('./lazy.js');\n"],
    ['assets/vendor.js', "export { helper } from './helper.js';\n"],
    ['assets/helper.js', 'export const helper = 1;\n'],
  ]);
  const result = resolveInitialChunks({
    entryPaths: ['assets/index.js'],
    readSource: (rel) => {
      if (!sources.has(rel)) throw new Error('missing ' + rel);
      return sources.get(rel);
    },
  });
  assert.deepEqual(result.initial, ['assets/helper.js', 'assets/index.js', 'assets/vendor.js']);
  assert.deepEqual(result.unresolved, []);
  assert.ok(!result.initial.includes('assets/lazy.js'));
});

test('resolveInitialChunks records unreadable and escaping references', () => {
  const result = resolveInitialChunks({
    entryPaths: ['assets/index.js', 'assets/missing.js'],
    readSource: (rel) => {
      if (rel === 'assets/index.js') return "import '../outside.js';\n";
      throw new Error('missing ' + rel);
    },
  });
  // note: assets/../outside.js normalizes to the in-dist path outside.js
  assert.ok(result.unresolved.includes('assets/missing.js'));
  assert.ok(result.unresolved.includes('outside.js'));
});

test('entryAssets reads scripts, modulepreload and stylesheets in any attribute order', () => {
  const html = [
    '<link href="/assets/a.css" rel="stylesheet">',
    '<link rel="modulepreload" href="/assets/pre.js">',
    '<script type="module" src="/assets/main.js"></script>',
  ].join('');
  const entries = entryAssets(html);
  assert.deepEqual(entries.scripts, ['/assets/main.js']);
  assert.deepEqual(entries.stylesheets, ['/assets/a.css']);
  assert.deepEqual(entries.modulePreloads, ['/assets/pre.js']);
});

test('measureDist measures production weight and the initial closure', async () => {
  await withTempDir(async (dir) => {
    const dist = await writeFixtureDist(dir);
    const assets = await measureDist({ distDir: dist });
    const initialJsNames = assets.initialJs.files.map((file) => path.posix.basename(file)).sort();
    assert.deepEqual(initialJsNames, ['helper-abc.js', 'index-abc.js', 'styles-side.js', 'vendor-abc.js']);
    assert.ok(!assets.initialJs.files.some((file) => file.includes('lazy')));
    assert.ok(assets.initialJs.rawBytes > 0);
    assert.ok(assets.initialJs.gzipBytes > 0);
    assert.ok(assets.initialJs.brotliBytes > 0);
    assert.ok(assets.initialJs.brotliBytes <= assets.initialJs.rawBytes);
    assert.equal(assets.initialCss.files.length, 1);
    assert.ok(assets.totals.files >= 8);
    assert.ok(assets.totals.rawBytes >= assets.initialJs.rawBytes);
    assert.deepEqual(assets.unresolved, []);
    assert.equal(assets.entries.scripts[0], '/assets/index-abc.js');
  });
});

test('measureDist rejects a dist without index.html', async () => {
  await withTempDir(async (dir) => {
    await mkdir(path.join(dir, 'empty'), { recursive: true });
    await assert.rejects(() => measureDist({ distDir: path.join(dir, 'empty') }), (error) => error.code === 'dist_missing_html');
  });
});

test('buildNavigationPlan yields 10 cold and 10 warm runs plus warmup', () => {
  const plan = buildNavigationPlan();
  assert.equal(RUN_COUNTS.cold, 10);
  assert.equal(RUN_COUNTS.warm, 10);
  assert.equal(WARMUP_NAVIGATIONS, 1);
  assert.equal(plan.filter((step) => step.kind === 'cold').length, 10);
  assert.equal(plan.filter((step) => step.kind === 'warm').length, 10);
  assert.equal(plan.filter((step) => step.kind === 'warmup').length, 1);
  assert.deepEqual(plan[0], { kind: 'warmup', index: 1, cache: 'warm' });
  assert.deepEqual(plan.at(-1), { kind: 'warm', index: 10, cache: 'warm' });
});

test('executeNavigationPlan uses one fresh session per cold run and a shared warm session', async () => {
  const opened = [];
  const closed = [];
  let counter = 0;
  const plan = buildNavigationPlan({ cold: 2, warm: 2, warmup: 1 });
  const recorded = await executeNavigationPlan(plan, {
    openSession: async ({ cache }) => {
      const id = ++counter;
      opened.push({ cache, id });
      return {
        navigate: async () => ({ loadMs: id * 10, scriptedNavigationMs: id }),
        close: async () => { closed.push(id); },
      };
    },
  });
  assert.equal(opened.filter((session) => session.cache === 'cold').length, 2);
  assert.equal(opened.filter((session) => session.cache === 'warm').length, 1);
  assert.equal(closed.length, 3);
  assert.equal(recorded.warmup.length, 1);
  assert.equal(recorded.cold.length, 2);
  assert.equal(recorded.warm.length, 2);
  assert.equal(recorded.cold[0].cache, 'cold');
  assert.equal(recorded.warm[0].cache, 'warm');
  // warmup sample is excluded from the recorded warm block
  assert.deepEqual(recorded.warm.map((row) => row.index), [1, 2]);
  assert.equal(recorded.warmup[0].index, 1);
  assert.equal(recorded.warmup[0].cache, 'warm');
});

test('executeNavigationPlan closes sessions when a navigation fails', async () => {
  const closed = [];
  await assert.rejects(() => executeNavigationPlan(buildNavigationPlan({ cold: 1, warm: 1, warmup: 0 }), {
    openSession: async () => ({
      navigate: async () => { throw new Error('nav failed'); },
      close: async () => { closed.push('closed'); },
    }),
  }), /nav failed/);
  assert.ok(closed.length >= 1);
});

test('scripted navigation diagnostics separate click->URL, detail API, lazy chunk and content visibility', () => {
  let clock = 1000;
  const recorder = createScriptedNavigationRecorder({
    action: { selector: 'main a', expectUrlContains: '/articles/' },
    initialUrl: 'http://127.0.0.1:32892/articles',
    startedAt: 1000,
    now: () => clock,
  });
  // The list page was already loaded: only post-click responses are sampled.
  clock = 1040;
  // Another API call is API traffic, but not the detail document read.
  recorder.recordResponse({ url: 'http://127.0.0.1:32892/api/v1/public/categories', resourceType: 'fetch', status: 200 });
  clock = 1120;
  recorder.recordUrlChange();
  clock = 1205;
  recorder.recordResponse({
    url: 'http://127.0.0.1:32892/api/articles/release-notes?token=abc',
    resourceType: 'fetch',
    status: 200,
  });
  clock = 1260;
  recorder.recordResponse({
    url: 'http://127.0.0.1:32892/api/articles/release-notes?token=abc',
    resourceType: 'xhr',
    status: 500,
  });
  clock = 1335;
  recorder.recordResponse({ url: 'http://127.0.0.1:32892/assets/ArticleView-abc123.js', resourceType: 'script', status: 200 });
  clock = 1400;
  const sample = recorder.finish({ ms: 400, finalUrl: 'http://127.0.0.1:32892/articles/release-notes', contentVisible: true, contentVisibleMs: 1180 });

  assert.equal(sample.ms, 400);
  assert.equal(sample.urlChanged, true);
  assert.equal(sample.clickToUrlMs, 120);
  assert.deepEqual(sample.detailApi, { path: '/api/articles/release-notes', status: 200, ms: 205 });
  assert.equal(sample.detailApiCount, 2);
  assert.equal(sample.apiCount, 3);
  assert.deepEqual(sample.apiPaths, ['/api/v1/public/categories', '/api/articles/release-notes']);
  assert.deepEqual(sample.lazyChunk, { path: '/assets/ArticleView-abc123.js', status: 200, ms: 335 });
  assert.equal(sample.contentVisible, true);
  assert.equal(sample.contentVisibleMs, 1180);
  assert.equal(sample.contentVisibleSelector, 'main article h1');
  assert.ok(CONTENT_VISIBLE_SELECTORS.includes(sample.contentVisibleSelector));

  // No personal data leaves the recorder: only pathnames, never origin or query.
  const serialized = JSON.stringify(sample);
  assert.ok(!serialized.includes('token=abc'));
  assert.ok(!serialized.includes('127.0.0.1'));
});

test('scripted navigation diagnostics keep unknown phases null instead of zero', () => {
  let clock = 0;
  const recorder = createScriptedNavigationRecorder({ action: { selector: 'main a' }, initialUrl: '/a', startedAt: 0, now: () => clock });
  clock = 50;
  // A router can commit the URL without an observable frame navigation.
  const sample = recorder.finish({ ms: 90, finalUrl: '/b', contentVisible: false, contentVisibleMs: null, failure: 'timeout 15000ms exceeded' });
  assert.equal(sample.urlChanged, true);
  assert.equal(sample.clickToUrlMs, null);
  assert.equal(sample.detailApi, null);
  assert.equal(sample.lazyChunk, null);
  assert.equal(sample.contentVisible, false);
  assert.equal(sample.contentVisibleMs, null);
  assert.equal(sample.failure, 'timeout 15000ms exceeded');
});

test('summarizeScriptedDiagnostics reports per-sample phases and null medians without samples', () => {
  const empty = summarizeScriptedDiagnostics([]);
  assert.equal(empty.samples, 0);
  assert.equal(empty.clickToUrlMs.count, 0);
  assert.equal(empty.clickToUrlMs.p50, null);
  assert.deepEqual(empty.perSample, []);

  const summary = summarizeScriptedDiagnostics([
    { ms: 10, urlChanged: true, clickToUrlMs: 100, detailApi: { path: '/api/x', status: 200, ms: 150 }, detailApiCount: 1, lazyChunk: null, contentVisible: true, contentVisibleMs: 600 },
    { ms: 11, urlChanged: true, clickToUrlMs: 140, detailApi: { path: '/api/x', status: 200, ms: 190 }, detailApiCount: 1, lazyChunk: { path: '/assets/a.js', status: 200, ms: 170 }, contentVisible: false, contentVisibleMs: null },
    null,
  ]);
  assert.equal(summary.samples, 2);
  assert.equal(summary.urlChangedCount, 2);
  assert.equal(summary.clickToUrlMs.count, 2);
  assert.equal(summary.clickToUrlMs.p50, percentile([100, 140], 50));
  assert.equal(summary.detailApiSeenCount, 2);
  assert.deepEqual(summary.detailApiStatuses, [200]);
  assert.equal(summary.lazyChunkSeenCount, 1);
  assert.equal(summary.lazyChunkMs.p50, 170);
  assert.equal(summary.contentVisibleCount, 1);
  assert.equal(summary.contentVisibleMs.p50, 600);
  assert.equal(summary.perSample.length, 2);
});

// A fake Playwright page that reproduces the real client-side order: the
// router commits the URL synchronously on click, the detail document only
// answers afterwards, and the content becomes visible later still.
function createScriptedPage({
  contentDelayMs = 60, responseDelayMs = 5, clickError = null, visible = true,
} = {}) {
  const listeners = { response: new Set(), framenavigated: new Set() };
  const calls = { click: 0, waitForURL: 0, waitForFunction: 0, offs: [], probeSelectors: null, probeTimeout: null };
  const state = { url: 'http://127.0.0.1:4173/articles' };
  const detailResponse = {
    url: () => 'http://127.0.0.1:4173/api/v1/public/articles/release-notes?from=list',
    request: () => ({ resourceType: () => 'fetch' }),
    status: () => 200,
  };
  const emit = (event, value) => {
    for (const listener of [...listeners[event]]) listener(value);
  };
  return {
    calls,
    state,
    url: () => state.url,
    on(event, listener) { listeners[event].add(listener); },
    off(event, listener) { listeners[event].delete(listener); calls.offs.push(event); },
    listenerCount: (event) => listeners[event].size,
    async click() {
      calls.click += 1;
      if (clickError) throw clickError;
      state.url = 'http://127.0.0.1:4173/articles/release-notes';
      emit('framenavigated', {});
      setTimeout(() => emit('response', detailResponse), responseDelayMs);
    },
    async waitForURL() { calls.waitForURL += 1; },
    async waitForFunction(predicate, selectors, options) {
      calls.waitForFunction += 1;
      calls.probeSelectors = selectors;
      calls.probeTimeout = options?.timeout ?? null;
      await new Promise((resolve) => { setTimeout(resolve, contentDelayMs); });
      if (!visible) throw new Error('Timeout ' + (options?.timeout ?? 0) + 'ms exceeded.');
      return true;
    },
  };
}

test('measureScriptedNavigation records the detail document that answers after the URL changed', async () => {
  const page = createScriptedPage();
  const outcome = await measureScriptedNavigation(page, {
    selector: 'main a[href^="/articles/"]',
    expectUrlContains: '/articles/',
  });

  // Regression: the client-side detail fetch resolves after the metric's wait
  // signal, so a listener detached at that point loses the document.
  assert.equal(outcome.diagnostics.urlChanged, true);
  assert.notEqual(outcome.diagnostics.detailApi, null, 'detail API response was dropped');
  assert.equal(outcome.diagnostics.detailApi.path, '/api/v1/public/articles/release-notes');
  assert.equal(outcome.diagnostics.detailApi.status, 200);
  assert.equal(outcome.diagnostics.detailApiCount, 1);
  assert.equal(summarizeScriptedDiagnostics([outcome.diagnostics]).detailApiSeenCount, 1);

  // The metric endpoint is unchanged: click start -> configured wait signal.
  assert.ok(Number.isFinite(outcome.ms));
  assert.ok(outcome.ms < 40, 'metric must still end at the wait signal, got ' + outcome.ms);
  assert.equal(outcome.diagnostics.contentVisible, true);
  assert.ok(outcome.diagnostics.contentVisibleMs >= outcome.ms + 40,
    'content phase must be measured after the metric, got ' + outcome.diagnostics.contentVisibleMs);
  assert.deepEqual(page.calls.probeSelectors, ['main article h1']);

  // Listeners stay attached until the content is visible, then both are removed.
  assert.deepEqual([...page.calls.offs].sort(), ['framenavigated', 'response']);
  assert.equal(page.listenerCount('response'), 0);
  assert.equal(page.listenerCount('framenavigated'), 0);
});

test('measureScriptedNavigation removes its listeners when the click throws', async () => {
  const page = createScriptedPage({
    clickError: new Error('click timeout 15000ms exceeded'),
    visible: false,
    contentDelayMs: 5,
  });
  const outcome = await measureScriptedNavigation(page, { selector: 'main a', expectUrlContains: '/articles/' });

  assert.equal(outcome.ms, null);
  assert.match(outcome.diagnostics.failure, /click timeout 15000ms exceeded/);
  assert.equal(outcome.diagnostics.contentVisible, false);
  assert.equal(outcome.diagnostics.contentVisibleMs, null);
  assert.equal(outcome.diagnostics.detailApi, null);
  assert.deepEqual([...page.calls.offs].sort(), ['framenavigated', 'response']);
  assert.equal(page.listenerCount('response'), 0);
  assert.equal(page.listenerCount('framenavigated'), 0);
});

test('the detail visibility marker matches only rendered detail content on both arms', () => {
  // Arm B renders the list as <li><h2><a>… and arm E as <article><h2>…, so
  // 'main', 'main h1' and 'main article' all match the list that is still on
  // screen. The detail title is the first h1 inside the rendered detail
  // <article>; arm B's loading <article aria-busy> carries only a status <p>
  // and arm E's loading state renders no <article> at all.
  assert.deepEqual([...CONTENT_VISIBLE_SELECTORS], ['main article h1']);
  for (const stale of ['main', 'main h1', 'main article', 'article', 'h1', 'main p']) {
    assert.ok(!CONTENT_VISIBLE_SELECTORS.includes(stale), stale + ' also matches the article list or loading text');
  }
  const recorder = createScriptedNavigationRecorder({ action: {}, initialUrl: '/articles' });
  assert.equal(recorder.finish({}).contentVisibleSelector, 'main article h1');
});

test('resourcePath drops origin and query so diagnostics carry no personal values', () => {
  assert.equal(resourcePath('http://127.0.0.1:9/api/articles/x?token=abc'), '/api/articles/x');
  assert.equal(resourcePath('/assets/Chunk-a1.js'), '/assets/Chunk-a1.js');
  assert.equal(resourcePath('not a url'), '/not%20a%20url');
});

test('lab INP uses Event Timing for the observed click and drains pending entries', () => {
  let deliver;
  let options;
  const window = { __ocfPerf: {} };
  const pending = [];
  class PerformanceObserver {
    constructor(callback) { deliver = (entries) => callback({ getEntries: () => entries }); }
    observe(value) { options = value; }
    takeRecords() { return pending; }
    disconnect() {}
  }
  const run = (fn) => runInNewContext('(' + fn.toString() + ')()', { window, PerformanceObserver });
  assert.equal(run(startLabInp), true);
  assert.equal(options.type, 'event');
  assert.equal(options.durationThreshold, 16);
  assert.equal(options.buffered, undefined);
  deliver([{ interactionId: 0, duration: 256 }, { interactionId: 7, duration: 24 }]);
  pending.push({ interactionId: 7, duration: 48 });
  assert.equal(run(readLabInp), 48);
  assert.equal(run(startLabInp), true);
  pending.length = 0;
  assert.equal(run(readLabInp), null);
  assert.equal(runInNewContext('(' + startLabInp.toString() + ')()', { window }), false);
  assert.equal(runInNewContext('(' + readLabInp.toString() + ')()', { window: {} }), null);
});

test('aggregateNavigation summarizes runs and keeps missing metrics null', () => {
  const recorded = {
    warmup: [{ loadMs: 1, inpMs: 96 }],
    cold: [
      { ttfbMs: 10, loadMs: 100, lcpMs: 200, inpMs: 24, a11y: { imagesMissingAlt: 2, interactiveWithoutName: 0 } },
      { ttfbMs: 20, loadMs: 300, lcpMs: 400, a11y: { imagesMissingAlt: 0, interactiveWithoutName: 1 } },
    ],
    warm: [{ ttfbMs: 5, loadMs: 80, lcpMs: 150, a11y: { imagesMissingAlt: 1, interactiveWithoutName: 0 } }],
  };
  const aggregate = aggregateNavigation(recorded);
  assert.deepEqual(aggregate.runs, { cold: 2, warm: 1, warmup: 1 });
  assert.equal(aggregate.cold.loadMs.max, 300);
  assert.equal(aggregate.cold.a11y.imagesMissingAlt, percentile([2, 0], 50));
  assert.equal(aggregate.cold.requestCount.count, 0);
  assert.equal(aggregate.cold.requestCount.p50, null);
  assert.equal(aggregate.cold.scriptedNavigationMs.p95, null);
  assert.equal(aggregate.warm.ttfbMs.p50, 5);
  assert.deepEqual(aggregate.cold.inpMs, { ...summarize([24]), samples: [24, null] });
  assert.deepEqual(aggregate.warm.inpMs, { ...summarize([]), samples: [null] });
});

test('per-sample diagnostics do not change the scripted navigation metric or its guardrail', () => {
  const rows = [1, 2, 3].map((id) => ({
    scriptedNavigationMs: id * 100,
    scriptedNavigation: {
      ms: id * 100, urlChanged: true, clickToUrlMs: id * 60,
      detailApi: { path: '/api/articles/x', status: 200, ms: id * 80 }, detailApiCount: 1,
      lazyChunk: null, contentVisible: true, contentVisibleMs: id * 120, failure: null,
    },
  }));
  const withDiagnostics = aggregateNavigation({ cold: rows, warm: [], warmup: [] });
  const withoutDiagnostics = aggregateNavigation({ cold: rows.map(({ scriptedNavigationMs }) => ({ scriptedNavigationMs })), warm: [], warmup: [] });
  assert.deepEqual(withDiagnostics.cold.scriptedNavigationMs, withoutDiagnostics.cold.scriptedNavigationMs);
  assert.equal(withDiagnostics.cold.scriptedNavigationMs.p95, 300);
  assert.equal(withDiagnostics.cold.diagnostics.samples, 3);
  assert.equal(withDiagnostics.cold.diagnostics.perSample.length, 3);
  assert.equal(withDiagnostics.cold.diagnostics.contentVisibleCount, 3);

  const gate = (diagnostics) => evaluateGuardrails({
    baseline: { measurements: { assets: { initialJs: { gzipBytes: 100 } }, navigation: { cold: { scriptedNavigationMs: { p95: 100 } } } } },
    treatment: { measurements: { assets: { initialJs: { gzipBytes: 100 } }, navigation: { cold: { scriptedNavigationMs: { p95: 105 }, diagnostics } } } },
  }).find((result) => result.id === 'scripted-navigation-p95');
  const baselineGate = gate(undefined);
  assert.deepEqual(gate(withDiagnostics.cold.diagnostics), baselineGate);
  assert.equal(baselineGate.verdict, 'pass');
});

test('listUnmeasured names missing items instead of zero-filling them', () => {
  const measurements = {
    assets: { initialJs: { gzipBytes: 100, brotliBytes: 80 } },
    navigation: {
      cold: { ttfbMs: { p50: 1 }, lcpMs: { p50: 2 }, loadMs: { p95: 3 }, jsHeapUsedBytes: { p50: 4 }, a11y: { imagesMissingAlt: 0 }, scriptedNavigationMs: { p95: null } },
      warm: { lcpMs: { p50: 2 }, loadMs: { p95: 3 }, scriptedNavigationMs: { p95: 9 } },
    },
  };
  const missing = listUnmeasured(measurements);
  assert.deepEqual(missing, ['scripted navigation p95 (cold)', 'lab INP (cold, p50)', 'lab INP (warm, p50)']);
  assert.equal(listUnmeasured({ assets: { initialJs: {} }, navigation: null }).length, 13);
});

test('buildReceipt derives measured / partial / not_run status', () => {
  const full = {
    assets: { initialJs: { gzipBytes: 1, brotliBytes: 1 } },
    navigation: {
      cold: { ttfbMs: { p50: 1 }, lcpMs: { p50: 1 }, loadMs: { p95: 1 }, jsHeapUsedBytes: { p50: 1 }, a11y: { imagesMissingAlt: 0 }, scriptedNavigationMs: { p95: 1 }, inpMs: { p50: 24 } },
      warm: { lcpMs: { p50: 1 }, loadMs: { p95: 1 }, scriptedNavigationMs: { p95: 1 }, inpMs: { p50: 24 } },
    },
  };
  const measured = buildReceipt({ arm: 'B', mode: 'navigate', measurements: full, protocol: {} });
  assert.equal(measured.status, 'measured');
  assert.equal(measured.experimentStatus, 'measured');
  assert.deepEqual(measured.unmeasured, []);
  assert.equal(measured.kind, 'frontend-runtime-receipt');

  const partial = buildReceipt({ arm: 'E', mode: 'size', measurements: { assets: full.assets, navigation: null }, protocol: {} });
  assert.equal(partial.status, 'partial');
  assert.ok(partial.unmeasured.length > 0);

  const notRun = buildReceipt({ arm: 'E', mode: 'navigate', measurements: { assets: null, navigation: null }, protocol: {} });
  assert.equal(notRun.status, 'not_run');
  assert.equal(notRun.experimentStatus, 'not_run');
  assert.equal(notRun.unmeasured.length, 13);
});

// Merged receipt: one file carrying both the size block and the navigation
// block, as produced by combining `size` and `navigate` runs for one arm.
function mergedReceipt({
  arm,
  gzipBytes = 1000,
  scriptedP95 = 100,
  warmLcpP95 = 500,
  runs = { cold: RUN_COUNTS.cold, warm: RUN_COUNTS.warm, warmup: WARMUP_NAVIGATIONS },
  conditions = FIXED_CONDITIONS,
} = {}) {
  const runBlock = runs === null ? {} : { runs };
  return {
    schemaVersion: '1.0',
    kind: 'frontend-runtime-receipt',
    command: 'frontend-measure',
    mode: 'navigate',
    status: 'measured',
    arm,
    protocol: {
      spec: '02-experiment#6',
      url: 'http://127.0.0.1:4173/articles',
      plan: buildNavigationPlan(),
      ...(conditions === null ? {} : { conditions }),
      ...runBlock,
    },
    measurements: {
      assets: gzipBytes === null ? null : {
        initialJs: {
          files: ['assets/index-abc.js'],
          rawBytes: gzipBytes * 3,
          gzipBytes,
          brotliBytes: Math.round(gzipBytes * 0.8),
        },
        initialCss: { files: ['assets/index-abc.css'], rawBytes: 100, gzipBytes: 50, brotliBytes: 45 },
      },
      navigation: {
        ...(runs === null ? {} : { runs }),
        cold: {
          scriptedNavigationMs: { count: 10, p50: scriptedP95, p95: scriptedP95 },
          lcpMs: { count: 10, p50: 400, p95: 900 },
        },
        warm: {
          scriptedNavigationMs: { count: 10, p50: scriptedP95, p95: scriptedP95 },
          lcpMs: { count: 10, p50: warmLcpP95, p95: warmLcpP95 },
        },
      },
    },
  };
}

test('evaluateGuardrails evaluates exactly the two §7 guardrails', () => {
  assert.deepEqual(FRONTEND_GUARDRAILS.map((item) => item.id), ['initial-js-gzip', 'scripted-navigation-p95']);
  assert.deepEqual(FRONTEND_GUARDRAILS.map((item) => item.limitPct), [15, 10]);

  const pass = evaluateGuardrails({
    baseline: mergedReceipt({ arm: 'B' }),
    // warm LCP regresses 10x: it is reported, never gated
    treatment: mergedReceipt({ arm: 'E', gzipBytes: 1100, scriptedP95: 105, warmLcpP95: 5000 }),
  });
  assert.deepEqual(pass.map((item) => item.id), ['initial-js-gzip', 'scripted-navigation-p95']);
  assert.deepEqual(pass.map((item) => item.verdict), ['pass', 'pass']);
  assert.equal(pass[0].deltaPct, 10);
  assert.equal(pass[0].limitPct, 15);
  assert.ok(!pass.some((item) => item.id.includes('lcp')));

  const fail = evaluateGuardrails({
    baseline: mergedReceipt({ arm: 'B' }),
    treatment: mergedReceipt({ arm: 'E', gzipBytes: 1200, scriptedP95: 120 }),
  });
  assert.deepEqual(fail.map((item) => item.verdict), ['fail', 'fail']);
});

test('evaluateGuardrails never passes a required value that is unknown', () => {
  const base = mergedReceipt({ arm: 'B' });
  const noGzip = mergedReceipt({ arm: 'E', gzipBytes: null });
  const noWarmLcpOnly = mergedReceipt({ arm: 'E', warmLcpP95: 9999 });
  const zeroBaseline = mergedReceipt({ arm: 'B', gzipBytes: 0 });

  const missingTreatment = evaluateGuardrails({ baseline: base, treatment: noGzip });
  assert.equal(missingTreatment[0].verdict, 'not_evaluated');
  assert.equal(missingTreatment[0].treatment, null);
  assert.match(missingTreatment[0].reason, /assets\.initialJs\.gzipBytes/);
  assert.equal(missingTreatment[1].verdict, 'pass');

  const missingBoth = evaluateGuardrails({ baseline: { measurements: {} }, treatment: { measurements: {} } });
  assert.ok(missingBoth.every((item) => item.verdict === 'not_evaluated'));

  const undefinedDelta = evaluateGuardrails({ baseline: zeroBaseline, treatment: base });
  assert.equal(undefinedDelta[0].verdict, 'not_evaluated');
  assert.match(undefinedDelta[0].reason, /not positive/);

  // an unevaluable LCP never blocks, because it is not a §7 guardrail
  const lcpOnly = evaluateGuardrails({ baseline: { measurements: { navigation: { warm: { lcpMs: { p95: 100 } } } } }, treatment: noWarmLcpOnly });
  assert.ok(lcpOnly.every((item) => item.verdict === 'not_evaluated'));
});

test('checkComparability verifies arms, fixed conditions and sample counts', () => {
  const base = mergedReceipt({ arm: 'B' });
  const treat = mergedReceipt({ arm: 'E' });

  const ok = checkComparability({ baseline: base, treatment: treat });
  assert.deepEqual(ok.map((check) => check.id), ['arms', 'conditions', 'samples']);
  assert.deepEqual(ok.map((check) => check.ok), [true, true, true]);

  const sameArm = checkComparability({ baseline: base, treatment: mergedReceipt({ arm: 'B' }) });
  assert.equal(sameArm[0].ok, false);
  assert.match(sameArm[0].detail, /same arm B/);

  const wrongArm = checkComparability({ baseline: base, treatment: mergedReceipt({ arm: 'A' }) });
  assert.equal(wrongArm[0].ok, false);
  assert.match(wrongArm[0].detail, /expected E/);

  const noArm = checkComparability({ baseline: { measurements: {} }, treatment: { measurements: {} } });
  assert.equal(noArm[0].ok, false);
  assert.match(noArm[0].detail, /baseline arm is missing/);

  const otherConditions = mergedReceipt({ arm: 'E', conditions: { ...FIXED_CONDITIONS, cpuThrottleRate: 1 } });
  const mismatch = checkComparability({ baseline: base, treatment: otherConditions });
  assert.equal(mismatch[1].ok, false);
  assert.match(mismatch[1].detail, /conditions differ/);

  const noConditions = checkComparability({ baseline: mergedReceipt({ arm: 'B', conditions: null }), treatment: mergedReceipt({ arm: 'E', conditions: null }) });
  assert.equal(noConditions[1].ok, false);
  assert.match(noConditions[1].detail, /unknown/);

  const fewRuns = checkComparability({ baseline: base, treatment: mergedReceipt({ arm: 'E', runs: { cold: 5, warm: 10, warmup: 1 } }) });
  assert.equal(fewRuns[2].ok, false);
  assert.match(fewRuns[2].detail, /cold runs 5 < required 10/);

  const noRuns = checkComparability({ baseline: base, treatment: mergedReceipt({ arm: 'E', runs: null }) });
  assert.equal(noRuns[2].ok, false);
  assert.match(noRuns[2].detail, /run counts missing/);
});

test('compareReceipts passes only when both guardrails are known and within limits', () => {
  const base = mergedReceipt({ arm: 'B' });

  const pass = compareReceipts({ baseline: base, treatment: mergedReceipt({ arm: 'E', gzipBytes: 1100, scriptedP95: 105 }) });
  assert.equal(pass.status, 'pass');
  assert.equal(pass.exitCode, 0);
  assert.deepEqual(pass.missing, []);
  assert.equal(pass.comparability.ok, true);

  const overGzip = compareReceipts({ baseline: base, treatment: mergedReceipt({ arm: 'E', gzipBytes: 1200, scriptedP95: 100 }) });
  assert.equal(overGzip.status, 'fail');
  assert.equal(overGzip.exitCode, 1);

  const overNav = compareReceipts({ baseline: base, treatment: mergedReceipt({ arm: 'E', gzipBytes: 1000, scriptedP95: 111 }) });
  assert.equal(overNav.status, 'fail');
  assert.equal(overNav.exitCode, 1);

  // regression: one required item missing must never yield an overall pass
  const missingGzip = compareReceipts({ baseline: base, treatment: mergedReceipt({ arm: 'E', gzipBytes: null }) });
  assert.equal(missingGzip.status, 'incomplete');
  assert.equal(missingGzip.exitCode, 3);
  assert.deepEqual(missingGzip.missing, ['initial-js-gzip']);

  const missingNav = compareReceipts({ baseline: base, treatment: mergedReceipt({ arm: 'E', scriptedP95: null }) });
  assert.equal(missingNav.status, 'incomplete');
  assert.equal(missingNav.exitCode, 3);
  assert.deepEqual(missingNav.missing, ['scripted-navigation-p95']);

  const missingBaselineNav = compareReceipts({ baseline: mergedReceipt({ arm: 'B', scriptedP95: null }), treatment: mergedReceipt({ arm: 'E' }) });
  assert.equal(missingBaselineNav.status, 'incomplete');
  assert.equal(missingBaselineNav.exitCode, 3);

  // numbers alone are not enough: unverified arms / conditions / samples cannot pass
  const sameArm = compareReceipts({ baseline: base, treatment: mergedReceipt({ arm: 'B' }) });
  assert.equal(sameArm.status, 'incomplete');
  assert.equal(sameArm.exitCode, 3);

  const wrongConditions = compareReceipts({
    baseline: base,
    treatment: mergedReceipt({ arm: 'E', conditions: { ...FIXED_CONDITIONS, network: { ...FIXED_CONDITIONS.network, downloadKbps: 4000 } } }),
  });
  assert.equal(wrongConditions.status, 'incomplete');
  assert.equal(wrongConditions.exitCode, 3);

  const shortSample = compareReceipts({ baseline: base, treatment: mergedReceipt({ arm: 'E', runs: { cold: 3, warm: 10, warmup: 1 } }) });
  assert.equal(shortSample.status, 'incomplete');
  assert.equal(shortSample.exitCode, 3);

  const nothing = compareReceipts({ baseline: { arm: 'B', measurements: { assets: null, navigation: null } }, treatment: { arm: 'E', measurements: { assets: null, navigation: null } } });
  assert.equal(nothing.status, 'not_run');
  assert.equal(nothing.exitCode, 3);
  assert.equal(nothing.guardrails.length, 2);
});

function capture() {
  const lines = [];
  return { lines, io: { stdout: (text) => lines.push(text) } };
}

test('CLI size mode emits a receipt and writes it only when --out is given', async () => {
  await withTempDir(async (dir) => {
    const dist = await writeFixtureDist(path.join(dir, 'dist'));
    const out = path.join(dir, 'receipts', 'size-b.json');
    const captured = capture();
    const code = await main(['size', '--arm', 'B', '--dist', dist, '--json', '--out', out], captured.io);
    assert.equal(code, 0);
    const receipt = JSON.parse(await readFile(out, 'utf8'));
    assert.equal(receipt.arm, 'B');
    assert.equal(receipt.mode, 'size');
    assert.equal(receipt.status, 'partial');
    assert.ok(receipt.measurements.assets.initialJs.gzipBytes > 0);
    assert.equal(receipt.measurements.navigation, null);
    assert.ok(receipt.unmeasured.includes('warm LCP (p50)'));
    assert.equal(JSON.parse(captured.lines[0]).kind, 'frontend-runtime-receipt');
  });
});

test('CLI size mode prints a human report without writing files', async () => {
  await withTempDir(async (dir) => {
    const dist = await writeFixtureDist(path.join(dir, 'dist'));
    const captured = capture();
    const code = await main(['size', '--arm', 'E', '--dist', dist], captured.io);
    assert.equal(code, 0);
    assert.match(captured.lines[0], /frontend asset weight - arm E/);
    assert.match(captured.lines.join('\n'), /initial JS/);
    assert.match(captured.lines.join('\n'), /not obtained/);
  });
});

test('CLI plan mode prints fixed conditions and the 10+10 plan', async () => {
  const captured = capture();
  const code = await main(['plan', '--json'], captured.io);
  assert.equal(code, 0);
  const payload = JSON.parse(captured.lines[0]);
  assert.equal(payload.plan.length, 21);
  assert.equal(payload.runs.cold, 10);
  assert.equal(payload.conditions.network.name, 'fixed-3g');
  assert.equal(payload.conditions.cpuThrottleRate, 4);
});

test('CLI rejects usage errors with exit code 2', async () => {
  const cases = [
    ['size'],
    ['size', '--arm', 'B'],
    ['compare', '--baseline', 'x'],
    ['navigate', '--arm', 'B'],
    ['navigate', '--arm', 'B', '--url', 'http://127.0.0.1:1/', '--cold', '0'],
    ['bogus'],
  ];
  const noArgs = capture();
  assert.equal(await main([], noArgs.io), 2);
  assert.match(noArgs.lines[0], /Usage:/);
  for (const argv of cases) {
    await assert.rejects(() => main(argv, capture().io), (error) => error.code === 'usage', 'expected usage error for ' + JSON.stringify(argv));
  }
});

test('CLI compare mode evaluates merged size+navigate receipts', async () => {
  await withTempDir(async (dir) => {
    const write = async (name, payload) => {
      const file = path.join(dir, name);
      await writeFile(file, JSON.stringify(payload), 'utf8');
      return file;
    };
    const basePath = await write('base.json', mergedReceipt({ arm: 'B' }));
    const passPath = await write('pass.json', mergedReceipt({ arm: 'E', gzipBytes: 1100, scriptedP95: 105 }));
    const failPath = await write('fail.json', mergedReceipt({ arm: 'E', gzipBytes: 2000, scriptedP95: 105 }));
    const lcpOnlyPath = await write('lcp.json', mergedReceipt({ arm: 'E', gzipBytes: 1100, scriptedP95: 105, warmLcpP95: 5000 }));
    const missingGzipPath = await write('missing-gzip.json', mergedReceipt({ arm: 'E', gzipBytes: null, scriptedP95: 105 }));
    const emptyPath = await write('empty.json', { arm: 'E', status: 'not_run', measurements: { assets: null, navigation: null } });

    const passCaptured = capture();
    assert.equal(await main(['compare', '--baseline', basePath, '--treatment', passPath, '--json'], passCaptured.io), 0);
    const passPayload = JSON.parse(passCaptured.lines[0]);
    assert.equal(passPayload.kind, 'frontend-guardrail-receipt');
    assert.equal(passPayload.status, 'pass');
    assert.deepEqual(passPayload.guardrails.map((item) => item.id), ['initial-js-gzip', 'scripted-navigation-p95']);
    assert.equal(passPayload.comparability.ok, true);

    // a big warm-LCP regression is not a §7 guardrail
    assert.equal(await main(['compare', '--baseline', basePath, '--treatment', lcpOnlyPath, '--json'], capture().io), 0);

    assert.equal(await main(['compare', '--baseline', basePath, '--treatment', failPath, '--json'], capture().io), 1);

    // a missing required value can never be reported as pass
    const missingCaptured = capture();
    assert.equal(await main(['compare', '--baseline', basePath, '--treatment', missingGzipPath, '--json'], missingCaptured.io), 3);
    const missingPayload = JSON.parse(missingCaptured.lines[0]);
    assert.equal(missingPayload.status, 'incomplete');
    assert.deepEqual(missingPayload.missing, ['initial-js-gzip']);

    assert.equal(await main(['compare', '--baseline', basePath, '--treatment', emptyPath, '--json'], capture().io), 3);

    // arm expectations can be overridden for non-B/E pairs
    const humanCaptured = capture();
    assert.equal(await main(['compare', '--baseline', basePath, '--treatment', passPath], humanCaptured.io), 0);
    assert.match(humanCaptured.lines.join('\n'), /comparability/);
    assert.equal(await main(['compare', '--baseline', basePath, '--treatment', passPath, '--treatment-arm', 'A', '--json'], capture().io), 3);
  });
});
// Split receipts: one arm measured as two files (navigate + size), the real
// shape a preview-server run produces.
function navigateReceipt({
  arm,
  scriptedP95 = 100,
  runs = { cold: RUN_COUNTS.cold, warm: RUN_COUNTS.warm, warmup: WARMUP_NAVIGATIONS },
  coldCount = RUN_COUNTS.cold,
  conditions = FIXED_CONDITIONS,
} = {}) {
  return {
    schemaVersion: '1.0',
    kind: 'frontend-runtime-receipt',
    command: 'frontend-measure',
    mode: 'navigate',
    status: 'partial',
    arm,
    protocol: {
      spec: '02-experiment#6',
      url: 'http://127.0.0.1:4173/articles',
      plan: buildNavigationPlan(),
      ...(conditions === null ? {} : { conditions }),
      ...(runs === null ? {} : { runs }),
    },
    measurements: {
      assets: null,
      navigation: {
        ...(runs === null ? {} : { runs }),
        cold: {
          scriptedNavigationMs: { count: coldCount, p50: scriptedP95, p95: scriptedP95 },
          lcpMs: { count: coldCount, p50: 400, p95: 900 },
        },
        warm: {
          scriptedNavigationMs: { count: RUN_COUNTS.warm, p50: scriptedP95, p95: scriptedP95 },
          lcpMs: { count: RUN_COUNTS.warm, p50: 500, p95: 500 },
        },
      },
    },
  };
}

function sizeReceipt({ arm, gzipBytes = 1000, distDir = null, sources = null } = {}) {
  return {
    schemaVersion: '1.0',
    kind: 'frontend-runtime-receipt',
    command: 'frontend-measure',
    mode: 'size',
    status: 'partial',
    arm,
    protocol: {
      spec: '02-experiment#6',
      ...(distDir === null ? {} : { distDir }),
      html: 'index.html',
      ...(sources === null ? {} : { sources }),
    },
    measurements: {
      assets: {
        initialJs: {
          files: ['assets/index-abc.js'],
          rawBytes: gzipBytes * 3,
          gzipBytes,
          brotliBytes: Math.round(gzipBytes * 0.8),
        },
        initialCss: { files: ['assets/index-abc.css'], rawBytes: 100, gzipBytes: 50, brotliBytes: 45 },
      },
      navigation: null,
    },
  };
}

const armDir = (arm) => path.join(repoRoot, '.ocf', 'nav-group-test', arm);

test('mergeArmGroup merges one arm split over navigate + size receipts', () => {
  const navigate = navigateReceipt({ arm: 'B', scriptedP95: 111 });
  const size = sizeReceipt({ arm: 'B', gzipBytes: 1000, distDir: path.join(armDir('arm-b'), 'build', 'dist') });
  const files = [path.join(armDir('arm-b'), 'navigate.json'), path.join(armDir('arm-b'), 'size.json')];
  const { receipt, check } = mergeArmGroup({ receipts: [navigate, size], files });
  assert.equal(check.ok, true);
  assert.match(check.detail, /group arm B/);
  assert.equal(receipt.arm, 'B');
  assert.equal(receipt.measurements.assets.initialJs.gzipBytes, 1000);
  assert.equal(receipt.measurements.navigation.cold.scriptedNavigationMs.p95, 111);
  assert.deepEqual(receipt.protocol.runs, { cold: 10, warm: 10, warmup: 1 });
  assert.deepEqual(receipt.protocol.conditions, FIXED_CONDITIONS);
  assert.deepEqual(receipt.protocol.sources, { navigate: files[0], size: files[1] });
});

test('mergeArmGroup refuses a group it cannot prove and never merges it', () => {
  const files = [path.join(armDir('arm-b'), 'navigate.json'), path.join(armDir('arm-b'), 'size.json')];

  const mixed = mergeArmGroup({
    receipts: [navigateReceipt({ arm: 'B' }), sizeReceipt({ arm: 'E', distDir: path.join(armDir('arm-b'), 'dist') })],
    files,
  });
  assert.equal(mixed.check.ok, false);
  assert.equal(mixed.receipt, null);
  assert.match(mixed.check.detail, /group mixes arms navigate=B, size=E/);

  const twice = mergeArmGroup({ receipts: [navigateReceipt({ arm: 'B' }), navigateReceipt({ arm: 'B' })], files });
  assert.equal(twice.check.ok, false);
  assert.match(twice.check.detail, /two navigate receipts/);

  const missingArm = mergeArmGroup({ receipts: [navigateReceipt({ arm: 'B' }), sizeReceipt({ arm: '' })], files });
  assert.equal(missingArm.check.ok, false);
  assert.match(missingArm.check.detail, /size receipt has no arm/);

  // a dist outside the receipt directory proves nothing without an explicit source
  const strayFiles = [path.join(armDir('arm-b'), 'navigate.json'), path.join(armDir('elsewhere'), 'size.json')];
  const unlinked = mergeArmGroup({
    receipts: [navigateReceipt({ arm: 'B' }), sizeReceipt({ arm: 'B', distDir: path.join(repoRoot, 'dist') })],
    files: strayFiles,
  });
  assert.equal(unlinked.check.ok, false);
  assert.match(unlinked.check.detail, /no path association/);

  // ... but an explicit sources declaration does
  const declared = mergeArmGroup({
    receipts: [
      navigateReceipt({ arm: 'B' }),
      sizeReceipt({ arm: 'B', distDir: path.join(repoRoot, 'dist'), sources: { navigate: strayFiles[0] } }),
    ],
    files: strayFiles,
  });
  assert.equal(declared.check.ok, true);
  assert.match(declared.check.detail, /explicit sources declaration/);
});

test('compareReceipts accepts one arm split over navigate + size receipts', () => {
  const split = (arm, options) => {
    const files = [path.join(armDir(arm), 'navigate.json'), path.join(armDir(arm), 'size.json')];
    return { docs: [navigateReceipt({ arm, ...options }), sizeReceipt({ arm, ...options, distDir: path.join(armDir(arm), 'build', 'dist') })], files };
  };
  const baseline = split('B');
  const treatment = split('E', { gzipBytes: 1100, scriptedP95: 105 });
  const baselineNavigation = baseline.docs[0].measurements.navigation;
  const treatmentNavigation = treatment.docs[0].measurements.navigation;
  baselineNavigation.cold.inpMs = { count: 5, p50: 24 };
  baselineNavigation.warm.inpMs = { count: 7, p50: 24 };
  treatmentNavigation.cold.inpMs = { count: 3, p50: 24 };
  treatmentNavigation.warm.inpMs = { count: 6, p50: 24 };

  const pass = compareReceipts({
    baseline: baseline.docs, baselineFiles: baseline.files,
    treatment: treatment.docs, treatmentFiles: treatment.files,
  });
  assert.equal(pass.status, 'pass');
  assert.equal(pass.exitCode, 0);
  assert.equal(pass.comparability.ok, true);
  assert.deepEqual(
    [baselineNavigation.cold, baselineNavigation.warm, treatmentNavigation.cold, treatmentNavigation.warm]
      .map(({ inpMs }) => inpMs.count),
    [5, 7, 3, 6],
  );
  assert.deepEqual(pass.comparability.checks.map((check) => check.id),
    ['arms', 'conditions', 'samples', 'sources-baseline', 'sources-treatment']);
  assert.deepEqual(pass.guardrails.map((item) => [item.id, item.verdict]), [['initial-js-gzip', 'pass'], ['scripted-navigation-p95', 'pass']]);

  const overNav = split('E', { gzipBytes: 1000, scriptedP95: 200 });
  const failed = compareReceipts({
    baseline: baseline.docs, baselineFiles: baseline.files,
    treatment: overNav.docs, treatmentFiles: overNav.files,
  });
  assert.equal(failed.status, 'fail');
  assert.equal(failed.exitCode, 1);
});

test('compareReceipts refuses split receipts that are incomplete or incompatible', () => {
  const files = (arm) => [path.join(armDir(arm), 'navigate.json'), path.join(armDir(arm), 'size.json')];
  const baseDocs = [navigateReceipt({ arm: 'B' }), sizeReceipt({ arm: 'B', distDir: path.join(armDir('arm-b'), 'dist') })];

  // a navigate-only side keeps the arm but has no asset weight: never a pass
  const navigateOnly = compareReceipts({
    baseline: baseDocs, baselineFiles: files('arm-b'),
    treatment: [navigateReceipt({ arm: 'E' })], treatmentFiles: files('arm-e'),
  });
  assert.equal(navigateOnly.status, 'incomplete');
  assert.equal(navigateOnly.exitCode, 3);
  assert.deepEqual(navigateOnly.missing, ['initial-js-gzip']);

  // declared 10 runs but only 5 recorded samples is not a full sample
  const shortSamples = compareReceipts({
    baseline: baseDocs, baselineFiles: files('arm-b'),
    treatment: [navigateReceipt({ arm: 'E', coldCount: 5 }), sizeReceipt({ arm: 'E', distDir: path.join(armDir('arm-e'), 'dist') })],
    treatmentFiles: files('arm-e'),
  });
  assert.equal(shortSamples.status, 'incomplete');
  assert.match(shortSamples.comparability.checks.find((check) => check.id === 'samples').detail, /treatment cold scriptedNavigationMs sample count 5 < required 10/);

  // different browser conditions cannot be compared
  const otherConditions = compareReceipts({
    baseline: baseDocs, baselineFiles: files('arm-b'),
    treatment: [
      navigateReceipt({ arm: 'E', conditions: { ...FIXED_CONDITIONS, cpuThrottleRate: 1 } }),
      sizeReceipt({ arm: 'E', distDir: path.join(armDir('arm-e'), 'dist') }),
    ],
    treatmentFiles: files('arm-e'),
  });
  assert.equal(otherConditions.status, 'incomplete');
  assert.match(otherConditions.comparability.checks.find((check) => check.id === 'conditions').detail, /conditions differ/);

  // a size receipt from another arm does not join the group
  const wrongGroup = compareReceipts({
    baseline: baseDocs, baselineFiles: files('arm-b'),
    treatment: [navigateReceipt({ arm: 'E' }), sizeReceipt({ arm: 'B', distDir: path.join(armDir('arm-e'), 'dist') })],
    treatmentFiles: files('arm-e'),
  });
  assert.equal(wrongGroup.status, 'incomplete');
  const sources = wrongGroup.comparability.checks.find((check) => check.id === 'sources-treatment');
  assert.equal(sources.ok, false);
  assert.match(sources.detail, /group mixes arms/);
});

test('CLI compare mode accepts the split receipts of one arm', async () => {
  await withTempDir(async (dir) => {
    const write = async (rel, payload) => {
      const file = path.join(dir, rel);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify(payload), 'utf8');
      return file;
    };
    const baseNavigate = await write('arm-b/navigate.json', navigateReceipt({ arm: 'B' }));
    const baseSize = await write('arm-b/size.json', sizeReceipt({ arm: 'B', gzipBytes: 1000, distDir: path.join(dir, 'arm-b', 'build', 'dist') }));
    const passNavigate = await write('arm-e/navigate.json', navigateReceipt({ arm: 'E', scriptedP95: 105 }));
    const passSize = await write('arm-e/size.json', sizeReceipt({ arm: 'E', gzipBytes: 1100, distDir: path.join(dir, 'arm-e', 'build', 'dist') }));
    const failSize = await write('arm-f/size.json', sizeReceipt({ arm: 'E', gzipBytes: 2000, distDir: path.join(dir, 'arm-e', 'build', 'dist') }));

    const captured = capture();
    const code = await main([
      'compare',
      '--baseline', baseNavigate + ',' + baseSize,
      '--treatment', passNavigate + ',' + passSize,
      '--json',
    ], captured.io);
    assert.equal(code, 0);
    const payload = JSON.parse(captured.lines[0]);
    assert.equal(payload.status, 'pass');
    assert.equal(payload.baseline.mode, 'combined');
    assert.deepEqual(payload.baseline.files, [baseNavigate, baseSize]);
    assert.equal(payload.baseline.arm, 'B');
    assert.equal(payload.comparability.ok, true);
    assert.deepEqual(payload.comparability.checks.map((check) => check.id),
      ['arms', 'conditions', 'samples', 'sources-baseline', 'sources-treatment']);

    // the same side may also be given as repeated flags
    const repeated = capture();
    assert.equal(await main(['compare', '--baseline', baseNavigate, '--baseline', baseSize, '--treatment', passNavigate, '--treatment', passSize, '--json'], repeated.io), 0);

    // a real regression on either guardrail still fails
    assert.equal(await main(['compare', '--baseline', baseNavigate + ',' + baseSize, '--treatment', passNavigate + ',' + failSize, '--json'], capture().io), 1);

    // human output names the proven group
    const human = capture();
    assert.equal(await main(['compare', '--baseline', baseNavigate + ',' + baseSize, '--treatment', passNavigate + ',' + passSize], human.io), 0);
    assert.match(human.lines.join('\n'), /sources-baseline: ok - group arm B/);

    // at most two receipts per side, and unreadable files are reported
    await assert.rejects(
      () => main(['compare', '--baseline', baseNavigate + ',' + baseSize + ',' + baseSize, '--treatment', passNavigate], capture().io),
      (error) => error.code === 'usage',
    );
    await assert.rejects(
      () => main(['compare', '--baseline', path.join(dir, 'missing.json'), '--treatment', passNavigate], capture().io),
      (error) => error.code === 'receipt_unreadable',
    );
  });
});

