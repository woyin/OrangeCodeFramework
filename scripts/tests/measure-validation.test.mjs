import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import {
  aggregateNavigation,
  checkComparability,
  entryAssets,
  measureScriptedNavigation,
  mergeArmGroup,
  readLabInp,
  RUN_COUNTS,
  startLabInp,
} from '../../benchmarks/analysis/frontend-measure.mjs';

test('entry assets decode escaped URLs and ignore links without resources', () => {
  const html = `
    <script type="module">import('./lazy.js')</script>
    <script SRC=/assets/main.js?build=1&amp;channel=stable></script>
    <link rel="modulepreload" href="">
    <link rel="icon" href="/favicon.svg">
    <link REL='alternate stylesheet' HREF='/assets/main.css?build=1&amp;theme=light'>
  `;
  assert.deepEqual(entryAssets(html), {
    scripts: ['/assets/main.js?build=1&channel=stable'],
    modulePreloads: [],
    stylesheets: ['/assets/main.css?build=1&theme=light'],
  });
});

test('split receipts in different directories require a real dist path association', () => {
  const files = ['.ocf/archive/size.json', '.ocf/arm-b/navigate.json'];
  const navigate = { arm: 'B', measurements: { navigation: aggregateNavigation({}) } };
  const size = { arm: 'B', mode: ' SIZE ', protocol: { distDir: '.ocf/arm-b/build/dist' } };
  const { receipt, check } = mergeArmGroup({ receipts: [size, navigate], files });
  assert.equal(check.ok, true);
  assert.match(check.detail, /distDir .* is inside/);
  assert.deepEqual(receipt.protocol.sources, { navigate: files[1], size: files[0] });
  assert.equal(receipt.measurements.navigation, navigate.measurements.navigation);
  assert.equal(receipt.measurements.assets, null);

  const otherBuild = { ...size, protocol: { distDir: '.ocf/arm-b-copy/build/dist' } };
  const refused = mergeArmGroup({ receipts: [otherBuild, navigate], files });
  assert.equal(refused.receipt, null);
  assert.equal(refused.check.ok, false);
  assert.match(refused.check.detail, /no path association/);
});

test('a receipt declaring only a cold run count fails sample comparability', () => {
  const checks = checkComparability({
    baseline: { arm: 'B', protocol: { runs: RUN_COUNTS } },
    treatment: { arm: 'E', protocol: { runs: { cold: RUN_COUNTS.cold } } },
  });
  const samples = checks.find(({ id }) => id === 'samples');
  assert.equal(samples.ok, false);
  assert.match(samples.detail, /treatment warm run count missing/);
});

test('aggregation keeps an absent cache group and an unobserved INP distinguishable', () => {
  const { cold, warm, runs } = aggregateNavigation({ cold: [{}] });
  assert.deepEqual(runs, { cold: 1, warm: 0, warmup: 0 });
  assert.deepEqual(cold.inpMs.samples, [null]);
  assert.deepEqual(warm.inpMs.samples, []);
  for (const cache of [cold, warm]) {
    assert.equal(cache.inpMs.count, 0);
    assert.equal(cache.inpMs.p50, null);
    assert.deepEqual(cache.a11y, { imagesMissingAlt: null, interactiveWithoutName: null });
  }
});

test('unsupported Event Timing leaves INP empty and the next observer can finish without interaction', () => {
  const window = { __ocfPerf: {} };
  const run = (fn, PerformanceObserver) => runInNewContext(`(${fn.toString()})()`, { window, PerformanceObserver });
  class UnsupportedObserver {
    observe() { throw new TypeError('event entry type is not supported'); }
  }
  assert.equal(run(startLabInp, UnsupportedObserver), false);
  assert.equal(run(readLabInp), null);

  let disconnected = false;
  class EmptyObserver {
    observe() {}
    takeRecords() { return []; }
    disconnect() { disconnected = true; }
  }
  assert.equal(run(startLabInp, EmptyObserver), true);
  assert.equal(run(readLabInp), null);
  assert.equal(disconnected, true);
  assert.equal('finishInp' in window.__ocfPerf, false);
});

test('a failed navigation wait does not contaminate the next sample on the same page', async () => {
  const navigationError = 'network did not become idle';
  let shouldFail = true;
  const page = Object.assign(new EventEmitter(), {
    url: () => 'http://127.0.0.1/list',
    async click() {},
    async waitForLoadState(state) {
      assert.equal(state, 'networkidle');
      if (shouldFail) throw navigationError;
    },
    async waitForFunction() {
      if (shouldFail) throw new Error('content probe timed out');
    },
  });
  const action = { selector: 'main a' };
  const failed = await measureScriptedNavigation(page, action);
  assert.equal(failed.ms, null);
  assert.equal(failed.diagnostics.failure, navigationError);
  assert.equal(failed.diagnostics.contentVisibleMs, null);

  shouldFail = false;
  const next = await measureScriptedNavigation(page, action);
  assert.ok(Number.isFinite(next.ms));
  assert.equal(next.diagnostics.failure, null);
  assert.equal(next.diagnostics.contentVisible, true);
  for (const event of ['response', 'framenavigated']) assert.equal(page.listenerCount(event), 0);
});
