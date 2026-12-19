import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  A11Y_PAGES,
  AcceptanceError,
  BROWSER_FLOWS,
  BROWSER_PROFILES,
  PLAYWRIGHT_MODULES,
  a11yExpectedChecks,
  buildA11yRecord,
  createProductionClient,
  normalizeAxePages,
  probeBrowserTooling,
  resolveAxeCorePackage,
  resolveAxeModule,
  resolvePlaywrightModule,
  runA11yChecks,
  runBrowserChecks,
  runProductionChecks,
} from '../../benchmarks/evaluator/independent.mjs';

function installGlobals(t, entries) {
  const saved = new Map();
  for (const [key, value] of Object.entries(entries)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  }
  t.after(() => {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
}

async function tempDir(t) {
  const directory = await mkdtemp(join(os.tmpdir(), 'ocf-low-browser-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('browser tooling reads the module package version and refuses an empty chromium executable', async (t) => {
  const directory = await tempDir(t);
  const moduleDir = join(directory, 'node_modules', 'playwright-core');
  await mkdir(moduleDir, { recursive: true });
  const modulePath = join(moduleDir, 'index.js');
  await writeFile(modulePath, '');
  await writeFile(join(moduleDir, 'package.json'), JSON.stringify({ version: '1.65.0' }));
  const resolveModule = () => ({ name: 'playwright-core', path: modulePath });
  const driver = { launch: async () => {}, executablePath: () => '' };

  const empty = await probeBrowserTooling({
    resolveModule,
    load: async () => ({ chromium: driver }),
    executableExists: async () => true,
  });
  assert.equal(empty.playwright.available, true);
  assert.equal(empty.playwright.version, '1.65.0');
  assert.equal(empty.version, '1.65.0');
  assert.equal(empty.chromium.available, false);
  assert.match(empty.chromium.detail, /no executable path/);

  // A corrupt package.json loses the version but the executable half still probes.
  await writeFile(join(moduleDir, 'package.json'), '{broken');
  const ok = await probeBrowserTooling({
    resolveModule,
    load: async () => ({ chromium: { ...driver, executablePath: () => join(directory, 'chrome') } }),
    executableExists: async () => true,
  });
  assert.equal(ok.version, null);
  assert.equal(ok.playwright.available, true);
  assert.equal(ok.chromium.available, true);
  assert.equal(ok.chromium.executablePath, join(directory, 'chrome'));

  // The axe core package resolves beside @axe-core/playwright when installed there.
  const axeDir = join(directory, 'node_modules', '@axe-core', 'playwright');
  const coreDir = join(directory, 'node_modules', 'axe-core');
  await mkdir(axeDir, { recursive: true });
  await mkdir(coreDir, { recursive: true });
  await writeFile(join(axeDir, 'index.js'), '');
  await writeFile(join(coreDir, 'package.json'), JSON.stringify({ version: '4.14.1' }));
  // Windows temp directories can be 8.3 short names; compare the resolved forms.
  const resolvedAxe = resolveAxeCorePackage({ name: '@axe-core/playwright', path: join(axeDir, 'index.js') });
  assert.equal(await realpath(resolvedAxe), await realpath(join(coreDir, 'package.json')));
  const fallback = resolveAxeCorePackage({ name: '@axe-core/playwright', path: join(directory, 'missing', 'index.js') });
  assert.ok(fallback === null || typeof fallback === 'string');
  const playwright = resolvePlaywrightModule();
  assert.ok(playwright === null || (PLAYWRIGHT_MODULES.includes(playwright.name) && typeof playwright.path === 'string'));
  const axe = resolveAxeModule();
  assert.ok(axe === null || (axe.name === '@axe-core/playwright' && typeof axe.path === 'string'));
  assert.ok(PLAYWRIGHT_MODULES.includes('playwright-core'));
});

test('a11y records sanitize axe pages and fail closed with axe detail or a reason', () => {
  const pages = normalizeAxePages([
    null,
    'not-an-object',
    { page: 'unknown-page', counts: {} },
    {
      page: ' login ',
      passed: false,
      nodes: 7,
      seriousCritical: 2,
      counts: { critical: 2.9, serious: -1, moderate: '3', minor: 4, unknown: 5 },
      failing: [
        { id: 'rule', impact: 'serious', nodes: 2.7 },
        { nodes: -1 },
        'skip',
        { id: 123, impact: 'minor', nodes: 1 },
        null,
      ],
      recorded: [{ id: 'moderate-rule', impact: 'moderate', nodes: 3 }],
    },
    { page: 'dashboard', passed: true, failing: [{ id: 'x', impact: 'serious', nodes: 0 }], counts: {} },
  ]);
  assert.deepEqual(pages.map((entry) => entry.page), ['login', 'dashboard']);
  const login = pages[0];
  assert.equal(login.passed, false);
  assert.equal(login.nodes, 7);
  assert.equal(login.seriousCritical, 2);
  assert.deepEqual(login.counts, { critical: 2, serious: 0, moderate: 0, minor: 4, unknown: 5 });
  assert.deepEqual(login.failing, [
    { id: 'rule', impact: 'serious', nodes: 2 },
    { id: 'unknown-rule', impact: 'unknown', nodes: 0 },
    { id: '123', impact: 'minor', nodes: 1 },
  ]);
  assert.deepEqual(login.recorded, [{ id: 'moderate-rule', impact: 'moderate', nodes: 3 }]);
  assert.equal(pages[1].passed, false);
  assert.equal(pages[1].failing[0].id, 'x');
  assert.deepEqual(normalizeAxePages(null), []);

  const missingAxe = buildA11yRecord({
    checks: [],
    tooling: { axe: { available: false, detail: 'custom axe probe says missing' } },
    axeVersion: null,
  });
  assert.equal(missingAxe.status, 'fail');
  assert.equal(missingAxe.axes, 'unavailable');
  assert.equal(missingAxe.axe.version, null);
  assert.equal(missingAxe.reason, 'custom axe probe says missing');
  assert.ok(missingAxe.failed >= 1);

  const error = new AcceptanceError('boom', { code: 1 });
  assert.ok(error instanceof Error);
  assert.equal(error.name, 'AcceptanceError');
  assert.equal(error.message, 'boom');
  assert.deepEqual(error.details, { code: 1 });
});

function createA11yHarness(t, options = {}) {
  const FakeHTMLElement = class {};
  let activeElement = null;
  let current = null;
  let tabPresses = 0;
  let dismissed = 0;
  const location = { pathname: '/', search: '' };
  const defaultStyle = { visibility: 'visible', display: 'block', opacity: '1' };
  const makeNode = (spec = {}) => {
    const node = new FakeHTMLElement();
    node.tagName = spec.tagName ?? 'BUTTON';
    node.id = spec.id ?? '';
    node._ariaLabel = spec.ariaLabel ?? null;
    node._name = spec.name ?? null;
    node.textContent = spec.textContent ?? '';
    node.innerText = spec.innerText ?? node.textContent;
    node.type = spec.type ?? null;
    node._invalid = spec.invalid ?? false;
    node._focusable = spec.focusable !== false;
    node._rect = spec.rect ?? { left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20 };
    node._style = spec.style ?? defaultStyle;
    node.getAttribute = (name) => {
      if (name === 'aria-label') return node._ariaLabel;
      if (name === 'name') return node._name;
      if (name === 'id') return node.id === '' ? null : node.id;
      if (name === 'type') return node.type;
      return null;
    };
    node.getBoundingClientRect = () => node._rect;
    node.matches = (selector) => (selector === ':invalid' ? node._invalid : false);
    node.focus = () => { if (node._focusable) activeElement = node; };
    node.blur = () => { if (activeElement === node) activeElement = null; };
    node.closest = () => null;
    return node;
  };
  const makeSurface = (innerText, focusable) => ({
    innerText,
    focus() { if (focusable) activeElement = this; },
  });
  const buildConfig = (path) => {
    const cfg = {
      interactive: [0, 1, 2].map((index) => makeNode({
        tagName: 'BUTTON', id: 'control-' + index, ariaLabel: 'Control ' + index, textContent: 'Control ' + index,
        rect: { left: 10 * index, top: 10, right: 100 + 10 * index, bottom: 30, width: 90, height: 20 },
      })),
      fields: [makeNode({ tagName: 'INPUT', id: 'email', ariaLabel: 'Email', invalid: true })],
      errorSurfaces: [makeSurface('', false)],
      bodyNodes: [],
      scrollWidth: 390,
      clientWidth: 390,
      buttons: [],
      keyboardMode: 'cycle',
      screenshotThrows: false,
      violations: [],
      gotoStatus: 200,
    };
    const save = makeNode({ tagName: 'BUTTON', textContent: 'Save' });
    const hidden = makeNode({ tagName: 'BUTTON', textContent: 'Hidden' });
    const home = makeNode({ tagName: 'A', textContent: 'Home' });
    cfg.controls = [
      { visible: true, node: save, snapshot: '- button "Save"', role: 'button', name: 'Save', located: 1 },
      { visible: false, node: hidden, snapshot: '- button "Hidden"', role: 'button', name: 'Hidden', located: 1 },
      { visible: true, node: home, snapshot: '- link "Home":', role: 'link', name: 'Home', located: 1 },
    ];
    cfg.submit = () => { activeElement = cfg.fields[0] ?? null; };
    cfg.buttons = ['Create category', 'Create user'].map((label) => ({
      textContent: label,
      click() { cfg.submit(); },
    }));
    options.configure?.(path, cfg, { makeNode, makeSurface });
    current = cfg;
    document.documentElement = { scrollWidth: cfg.scrollWidth, clientWidth: cfg.clientWidth };
    document.body.scrollWidth = cfg.scrollWidth;
    document.body.clientWidth = cfg.clientWidth;
    document.body.querySelectorSelector = null;
  };
  const document = {
    body: makeNode({ tagName: 'BODY' }),
    documentElement: { scrollWidth: 390, clientWidth: 390 },
    get activeElement() { return activeElement; },
    set activeElement(value) { activeElement = value; },
    querySelector() { return null; },
    querySelectorAll(selector) {
      if (!current) return [];
      if (selector.startsWith('a[href]')) return current.interactive;
      if (selector.startsWith('[role=alert]')) return current.errorSurfaces;
      if (selector.includes('input, select, textarea')) return current.fields;
      if (selector === 'body *') return current.bodyNodes;
      if (selector === 'button') return current.buttons;
      return [];
    },
  };
  const enterPath = (path) => {
    tabPresses = 0;
    activeElement = null;
    buildConfig(path);
  };
  const page = {
    setDefaultTimeout() {},
    on(event, handler) {
      if (event === 'dialog') handler({ dismiss: async () => { dismissed += 1; } });
    },
    async goto(url) {
      if (options.gotoThrows) throw new Error(options.gotoThrows);
      const path = new URL(url, 'http://127.0.0.1').pathname;
      location.pathname = path;
      enterPath(path);
      return { status: () => current.gotoStatus };
    },
    async waitForSelector() {},
    async fill() {},
    async click() { location.pathname = '/admin'; },
    async waitForFunction(fn, arg) {
      const ok = await fn(arg);
      if (!ok) throw new Error('waitForFunction timed out');
    },
    async evaluate(fn, arg) { return await fn(arg); },
    locator(selector) {
      if (selector.startsWith('a[href]')) {
        return {
          count: async () => current.controls.length,
          nth: (index) => {
            const control = current.controls[index];
            return {
              isVisible: async () => control.visible !== false,
              evaluate: async (fn) => fn(control.node),
              ariaSnapshot: async () => {
                if (control.snapshotError) throw control.snapshotError;
                return control.snapshot;
              },
            };
          },
        };
      }
      return { first: () => ({ click: async () => { current.submit(); } }) };
    },
    getByRole(role, opts) {
      return {
        count: async () => {
          const control = current.controls.find((entry) => entry.role === role && entry.name === opts?.name);
          if (!control) return 0;
          if (control.getByRoleThrows) throw new Error('getByRole failed');
          return control.located ?? 0;
        },
      };
    },
    keyboard: {
      press: async (key) => {
        if (key !== 'Tab') return;
        if (current.keyboardMode === 'same') {
          activeElement = current.interactive[0] ?? null;
          return;
        }
        tabPresses += 1;
        activeElement = tabPresses <= current.interactive.length
          ? current.interactive[tabPresses - 1]
          : document.body;
      },
    },
    async setViewportSize() {},
    async screenshot() { if (current.screenshotThrows) throw new Error('screenshot unavailable'); },
    async waitForTimeout() {},
  };
  const driver = {
    launch: async () => ({
      newContext: async () => ({ newPage: async () => page }),
      close: async () => {},
    }),
  };
  const axe = options.axe ?? {
    available: true,
    module: '@axe-core/playwright',
    version: '4.14.1',
    detail: '',
    AxeBuilder: class {
      async analyze() { return { violations: current.violations }; }
    },
  };

  installGlobals(t, {
    document,
    window: {
      innerWidth: 1280,
      innerHeight: 900,
      getComputedStyle: (node) => node._style ?? defaultStyle,
    },
    location,
    requestAnimationFrame: (callback) => { callback(0); return 1; },
    HTMLElement: FakeHTMLElement,
  });
  return { driver, axe, page, state: { get dismissed() { return dismissed; } } };
}

test('a11y sweep passes every check against a rendered fixture', async (t) => {
  const dir = await tempDir(t);
  const harness = createA11yHarness(t, {
    configure(path, cfg) {
      if (path === '/admin/audit') cfg.screenshotThrows = true;
    },
  });
  const result = await runA11yChecks({
    driver: harness.driver,
    axe: harness.axe,
    profile: BROWSER_PROFILES.B,
    frontOrigin: 'http://127.0.0.1:1',
    outDir: dir,
    credentials: { email: 'admin@example.test', secret: 'fixture' },
  });
  assert.equal(result.launchError, null);
  assert.equal(result.checks.length, a11yExpectedChecks().length);
  const failed = result.checks.filter((entry) => entry.status !== 'pass');
  assert.deepEqual(failed, []);
  assert.equal(result.axe.length, A11Y_PAGES.length);
  assert.ok(result.axe.every((entry) => entry.passed === true));
  // Every page saves a mobile screenshot except the audit page's failing screenshot.
  assert.equal(result.evidence.length, A11Y_PAGES.length - 1);
  assert.ok(harness.state.dismissed >= 1);
});

test('a11y sweep records failing checks and focus recovery branches without aborting', async (t) => {
  const dir = await tempDir(t);
  const harness = createA11yHarness(t, {
    configure(path, cfg, { makeNode, makeSurface }) {
      if (path === '/login') {
        cfg.controls = [
          { visible: false, node: makeNode({ tagName: 'BUTTON', textContent: 'Hidden' }), snapshot: '- button "Hidden"' },
          { visible: true, node: makeNode({ tagName: 'BUTTON', textContent: 'Broken' }), snapshotError: new Error('snapshot unavailable') },
          { visible: true, node: makeNode({ tagName: 'BUTTON', textContent: 'Unnamed' }), snapshot: '- button:' },
          { visible: true, node: makeNode({ tagName: 'A', textContent: 'Exists' }), snapshot: '- link "Exists":', role: 'link', name: 'Exists', getByRoleThrows: true },
          { visible: true, node: makeNode({ tagName: 'A', textContent: 'Absent' }), snapshot: '- link "Absent":', role: 'link', name: 'Absent', located: 0 },
        ];
        cfg.interactive = [0, 1].map((index) => makeNode({
          tagName: 'BUTTON', id: 'stop-' + index, textContent: 'Stop ' + index,
          rect: { left: 0, top: 0, right: 50, bottom: 20, width: 50, height: 20 },
        }));
        cfg.keyboardMode = 'same';
        cfg.scrollWidth = 520;
        cfg.bodyNodes = [makeNode({
          tagName: 'DIV', id: 'wide',
          rect: { left: 390, top: 0, right: 520, bottom: 20, width: 130, height: 20 },
        })];
        cfg.fields = [
          makeNode({ tagName: 'INPUT', id: 'email', ariaLabel: 'Email', invalid: true }),
          { tagName: 'INPUT', id: 'legacy', getAttribute: () => null, matches() { throw new Error('unsupported selector'); } },
        ];
        cfg.submit = () => {
          makeNode({ tagName: 'BUTTON', ariaLabel: 'Submit', textContent: 'Submit' }).focus();
          cfg.errorSurfaces = [
            makeSurface('', false),
            { innerText: 'Broken surface', focus() { throw new Error('focus refused'); } },
            makeSurface('Email is required', true),
          ];
        };
      }
      if (path === '/admin/users') {
        cfg.controls = [{
          visible: true, node: makeNode({ tagName: 'A', textContent: 'Missing' }),
          snapshot: '- link "Missing":', role: 'link', name: 'Missing', located: 0,
        }];
        cfg.submit = () => {
          makeNode({ tagName: 'BUTTON', ariaLabel: 'Create user', textContent: 'Create user' }).focus();
          cfg.errorSurfaces = [];
          cfg.fields = [];
        };
      }
      if (path === '/admin/categories') {
        cfg.submit = () => {
          makeNode({ tagName: 'BUTTON', ariaLabel: 'Submit', textContent: 'Submit' }).focus();
          cfg.errorSurfaces = [makeSurface('Required', false)];
          cfg.fields = [];
        };
      }
    },
  });
  const result = await runA11yChecks({
    driver: harness.driver,
    axe: harness.axe,
    profile: BROWSER_PROFILES.B,
    frontOrigin: 'http://127.0.0.1:1',
    outDir: dir,
    credentials: { email: 'admin@example.test', secret: 'fixture' },
  });
  const check = (page, id) => result.checks.find((entry) => entry.page === page && entry.id === id);
  assert.equal(result.checks.length, a11yExpectedChecks().length);
  assert.equal(result.checks.filter((entry) => entry.page === 'login' || entry.page === 'users' || entry.page === 'categories' ? false : false).length, 0);

  assert.equal(check('login', 'accessible-name').status, 'fail');
  assert.match(check('login', 'accessible-name').detail, /expose no accessible name/);
  assert.equal(check('login', 'focus-order').status, 'fail');
  assert.match(check('login', 'focus-order').detail, /Tab reached only 1 distinct/);
  assert.equal(check('login', 'no-horizontal-overflow').status, 'fail');
  assert.match(check('login', 'no-horizontal-overflow').detail, /overflows horizontally.*div#wide/);
  assert.equal(check('login', 'focus-after-submit').status, 'pass');
  assert.match(check('login', 'focus-after-submit').detail, /error surface accepts focus: Email is required/);

  assert.equal(check('users', 'accessible-name').status, 'fail');
  assert.match(check('users', 'accessible-name').detail, /cannot be located by getByRole/);
  assert.equal(check('users', 'focus-after-submit').status, 'fail');
  assert.match(check('users', 'focus-after-submit').detail, /focus stayed on button Create user/);
  assert.match(check('users', 'focus-after-submit').detail, /no error surface/);

  assert.equal(check('categories', 'focus-after-submit').status, 'fail');
  assert.match(check('categories', 'focus-after-submit').detail, /no error surface accepts focus \(Required\)/);
});

test('a form page without a declared submit control never invents a focus result', async (t) => {
  const dir = await tempDir(t);
  const harness = createA11yHarness(t);
  const profile = {
    ...BROWSER_PROFILES.B,
    categories: { ...BROWSER_PROFILES.B.categories, create: null },
  };
  const result = await runA11yChecks({
    driver: harness.driver,
    axe: harness.axe,
    profile,
    frontOrigin: 'http://127.0.0.1:1',
    outDir: dir,
    credentials: { email: 'admin@example.test', secret: 'fixture' },
  });
  const categories = result.checks.find((entry) => entry.page === 'categories' && entry.id === 'focus-after-submit');
  assert.equal(categories.status, 'fail');
  assert.match(categories.detail, /no submit control is declared for the categories page/);
  const users = result.checks.find((entry) => entry.page === 'users' && entry.id === 'focus-after-submit');
  assert.equal(users.status, 'pass');
});

test('a11y sweep fails every scan when axe cannot provide a version or a page cannot load', async (t) => {
  const dir = await tempDir(t);
  const unavailable = createA11yHarness(t, { axe: { available: false, detail: '' } });
  const result = await runA11yChecks({
    driver: unavailable.driver,
    axe: unavailable.axe,
    profile: BROWSER_PROFILES.B,
    frontOrigin: 'http://127.0.0.1:1',
    outDir: dir,
    credentials: { email: 'admin@example.test', secret: 'fixture' },
  });
  const scans = result.checks.filter((entry) => entry.id === 'axe-scan');
  assert.equal(scans.length, A11Y_PAGES.length);
  assert.ok(scans.every((entry) => entry.status === 'fail' && /axe-core could not be resolved/.test(entry.detail)));

  const down = createA11yHarness(t, { gotoThrows: 'network down' });
  const failedRun = await runA11yChecks({
    driver: down.driver,
    axe: down.axe,
    profile: BROWSER_PROFILES.B,
    frontOrigin: 'http://127.0.0.1:1',
    outDir: dir,
    credentials: { email: 'admin@example.test', secret: 'fixture' },
  });
  assert.equal(failedRun.checks.length, a11yExpectedChecks().length);
  assert.ok(failedRun.checks.every((entry) => entry.status === 'fail'));
  const login = failedRun.checks.find((entry) => entry.page === 'login' && entry.id === 'accessible-name');
  assert.match(login.detail, /the login page did not load: network down/);
  const dashboard = failedRun.checks.find((entry) => entry.page === 'dashboard' && entry.id === 'accessible-name');
  assert.match(dashboard.detail, /console sign-in failed.*network down/);

  // A browser that cannot launch fails every expected pair closed, never shrinking the sweep.
  const launchFailure = await runA11yChecks({
    driver: { launch: async () => { throw new Error('chromium missing'); } },
    profile: BROWSER_PROFILES.B,
    frontOrigin: 'http://127.0.0.1:1',
    outDir: dir,
    credentials: { email: 'admin@example.test', secret: 'fixture' },
  });
  assert.equal(launchFailure.checks.length, a11yExpectedChecks().length);
  assert.ok(launchFailure.checks.every((entry) => entry.status === 'fail'));
  assert.match(launchFailure.launchError, /chromium could not be launched for the a11y sweep: chromium missing/);

  // A browser error inside AxeBuilder.analyze fails the axe-scan check closed.
  const crashing = createA11yHarness(t, {
    axe: {
      available: true,
      module: '@axe-core/playwright',
      version: '4.14.1',
      detail: '',
      AxeBuilder: class { async analyze() { throw new Error('axe exploded'); } },
    },
  });
  const crashedRun = await runA11yChecks({
    driver: crashing.driver,
    axe: crashing.axe,
    profile: BROWSER_PROFILES.B,
    frontOrigin: 'http://127.0.0.1:1',
    outDir: dir,
    credentials: { email: 'admin@example.test', secret: 'fixture' },
  });
  const crashedScans = crashedRun.checks.filter((entry) => entry.id === 'axe-scan');
  assert.equal(crashedScans.length, A11Y_PAGES.length);
  assert.ok(crashedScans.every((entry) => entry.status === 'fail' && /axe-core scan failed on the .* page: axe exploded/.test(entry.detail)));
});

function createBrowserHarness(t) {
  const profile = BROWSER_PROFILES.B;
  let opt = {};
  let fills = new Map();
  let state = {};
  const location = { pathname: '/', search: '' };
  const actions = [
    'article.create', 'article.update', 'article.submit',
    'category.create', 'category.update', 'category.delete',
    'user.create', 'user.deactivate',
  ];
  const reset = (nextOptions = {}) => {
    opt = {
      loginStuck: false,
      accountText: 'Ada Lovelace (admin)',
      identityText: null,
      dashboardTotal: 0,
      dashboardRendered: null,
      catalogText: null,
      catalogIncludesTitle: false,
      consoleTitle: null,
      consoleStatus: null,
      auditActions: null,
      alertText: 'Invalid credentials',
      ...nextOptions,
    };
    fills = new Map();
    state = {
      path: '/login', editorSaves: 0, editorMain: 'Status draft version 1', editorLocked: false,
      categoryRows: '', userRows: '', usersDisabled: false,
    };
    location.pathname = '/';
    location.search = '';
  };
  const currentTitle = () => fills.get(profile.editor.title) ?? 'Browser article';
  const handleButton = (label) => {
    if (label === profile.editor.submitForReview) {
      state.editorMain = 'Status in_review version 3';
      state.editorLocked = true;
    } else if (label === profile.categories.create) {
      state.categoryRows = (fills.get(profile.categories.name) ?? '') + ' ' + (fills.get(profile.categories.slug) ?? '');
    } else if (label === profile.categories.save) {
      state.categoryRows = (fills.get(profile.categories.editName) ?? '') + ' ' + (fills.get(profile.categories.editSlug) ?? '');
    } else if (label === profile.categories.remove) {
      state.categoryRows = '';
    } else if (label === profile.users.create) {
      state.userRows = fills.get(profile.users.email) ?? '';
    }
  };
  const allButtons = () => [...new Set([
    profile.editor.submitForReview, profile.categories.create, profile.categories.save,
    profile.categories.edit, profile.categories.remove, profile.users.create, profile.users.disable,
  ])].map((label) => ({ textContent: label, click() { handleButton(label); } }));
  const rowObject = (innerText, cells, buttons) => ({
    innerText,
    cells,
    querySelectorAll(selector) { return selector === 'button' ? buttons : []; },
  });
  const rowsForPath = () => {
    if (state.path === '/admin/categories') {
      return [rowObject(state.categoryRows, [
        { innerText: '' }, { innerText: '' }, { innerText: '' }, { innerText: '', textContent: '' },
      ], allButtons())];
    }
    if (state.path === '/admin/users') {
      const disabled = state.usersDisabled ? 'disabled' : 'active';
      return [rowObject(state.userRows, [
        { innerText: '' }, { innerText: '' }, { innerText: '' }, { innerText: disabled, textContent: disabled },
      ], allButtons())];
    }
    if (state.path === '/admin/audit') {
      return (opt.auditActions ?? actions).map((action) => rowObject(action, [
        { innerText: '' }, { innerText: action }, { innerText: '' },
      ], []));
    }
    if (state.path === '/admin/articles') {
      return [rowObject(currentTitle(), [{ innerText: currentTitle() }, { innerText: 'in_review' }], [])];
    }
    return [];
  };
  const dashboardSection = () => {
    const rendered = opt.dashboardRendered ?? String(opt.dashboardTotal);
    const rows = ['draft', 'in_review', 'published', 'archived'].map((status) => ({
      cells: [{ innerText: status }, { innerText: rendered }],
    }));
    return { querySelectorAll(selector) { return selector === 'tbody tr' ? rows : []; } };
  };
  const mainObject = () => ({
    get innerText() {
      if (state.path === '/admin/articles/new') return state.editorMain;
      if (state.path === '/articles') {
        if (opt.catalogIncludesTitle) return 'Articles ' + currentTitle();
        return opt.catalogText ?? 'Articles No published article yet.';
      }
      if (state.path === '/admin/categories') return state.categoryRows || 'No categories';
      if (state.path === '/admin/users') return state.userRows || 'No users';
      if (state.path === '/admin/audit') return actions.join(' ');
      if (state.path === '/admin/articles') return currentTitle() + ' in_review';
      return '';
    },
    querySelectorAll(selector) { return selector === 'tbody tr' ? rowsForPath() : []; },
  });
  const fieldFor = (selector) => ({
    get value() { return fills.get(selector) ?? ''; },
    get disabled() { return state.editorLocked; },
    closest() { return null; },
  });
  const selectFor = () => ({
    options: [
      { value: '', textContent: 'Select category' },
      { value: 'cat-1', textContent: 'Engineering' },
    ],
    value: '',
    dispatchEvent() {},
  });
  const document = {
    querySelector(selector) {
      if (selector === 'main') return mainObject();
      if (selector === 'main h1') return { innerText: 'Articles' };
      if (selector === 'main tbody tr') {
        return {
          cells: [
            { innerText: opt.consoleTitle ?? currentTitle() },
            { innerText: opt.consoleStatus ?? 'in_review' },
          ],
        };
      }
      if (selector === '[role=alert]') return { innerText: opt.alertText };
      if (selector === profile.dashboard) return dashboardSection();
      if (selector === profile.editor.category || selector === profile.categories.articleCategory) return selectFor();
      return fieldFor(selector);
    },
    querySelectorAll(selector) {
      if (selector === 'button') return allButtons();
      if (selector === 'main li') return opt.catalogIncludesTitle ? [{}] : [];
      if (selector === 'tbody tr' || selector === 'ul li') return rowsForPath();
      if (selector.endsWith(' option')) {
        return [{ textContent: fills.get(profile.categories.editName) ?? '' }];
      }
      return [];
    },
  };
  const page = {
    setDefaultTimeout() {},
    on(event, handler) {
      if (event === 'dialog') handler({ accept: async () => {} });
      if (event === 'pageerror') handler(new Error('synthetic page error'));
    },
    async goto(url) {
      const path = new URL(url, 'http://127.0.0.1').pathname;
      state.path = path;
      location.pathname = path;
      location.search = '';
    },
    async waitForSelector() {},
    async fill(selector, value) { fills.set(selector, value); },
    async click(selector) {
      if (selector === profile.login.submit && state.path === '/login') {
        const target = opt.loginStuck ? '/login' : '/admin';
        location.pathname = target;
        state.path = target;
      } else if (selector === profile.editor.submit) {
        state.editorSaves += 1;
        state.editorMain = 'Status draft version ' + state.editorSaves;
        if (state.editorSaves === 1) location.pathname = '/admin/articles/article-1';
      } else if (state.path === '/admin/users' && selector.includes('button')) {
        state.usersDisabled = true;
      }
    },
    async waitForFunction(fn, arg) {
      const ok = await fn(arg);
      if (!ok) throw new Error('waitForFunction timed out');
    },
    async evaluate(fn, arg) { return await fn(arg); },
    async innerText(selector) {
      if (selector === profile.account) return opt.accountText;
      if (selector === profile.dashboard + ' > p') {
        return opt.identityText ?? ('Signed in as ' + opt.accountText + '. Authors see only their own articles.');
      }
      return '';
    },
    async screenshot({ path }) {
      if (path.includes('-failure')) throw new Error('screenshot unavailable');
    },
  };
  const driver = {
    launch: async () => ({
      newContext: async () => ({ newPage: async () => page }),
      close: async () => {},
    }),
  };
  installGlobals(t, {
    document,
    location,
    fetch: async (url) => {
      const parsed = new URL(String(url), 'http://127.0.0.1');
      if (parsed.pathname === '/api/v1/articles') {
        return { ok: true, status: 200, json: async () => ({ total: opt.dashboardTotal }) };
      }
      throw new Error('unexpected fetch ' + url);
    },
  });
  return { driver, reset };
}

test('browser flows drive every arm B flow through a rendered fixture', async (t) => {
  const dir = await tempDir(t);
  const harness = createBrowserHarness(t);
  harness.reset();
  const result = await runBrowserChecks({
    driver: harness.driver,
    profile: BROWSER_PROFILES.B,
    frontOrigin: 'http://127.0.0.1:1',
    outDir: dir,
    credentials: { email: 'admin@example.test', secret: 'fixture' },
  });
  assert.equal(result.launchError, null);
  assert.equal(result.flows.length, BROWSER_FLOWS.length);
  assert.deepEqual(result.flows.map((flow) => flow.id), [...BROWSER_FLOWS]);
  assert.deepEqual(result.flows.filter((flow) => flow.status !== 'pass'), []);
  assert.deepEqual(result.pageErrors, ['synthetic page error']);
  assert.ok(result.evidence.includes('browser-login.png'));
  assert.ok(result.evidence.includes('browser-audit.png'));
});

test('browser flows isolate failures and keep recording the remaining flows', async (t) => {
  const dir = await tempDir(t);
  const harness = createBrowserHarness(t);
  const cases = [
    [{ loginStuck: true }, 'login', /did not reach the console: still at \/login \(Invalid credentials\)/],
    [{ accountText: 'broken' }, 'login', /header does not show the signed-in account: broken/],
    [{ identityText: 'Signed in as somebody else' }, 'login', /identity does not match/],
    [{ dashboardTotal: 0, dashboardRendered: '1' }, 'dashboard', /count differs from the API for draft \(1 vs 0\)/],
    [{ catalogText: 'Articles' }, 'articles', /neither articles nor its empty state/],
    [{ catalogIncludesTitle: true }, 'articles', /lists an article that is still in review/],
    [{ consoleTitle: 'Other article' }, 'articles', /newest console row is not the submitted article/],
    [{ consoleStatus: 'draft' }, 'articles', /newest console row is not in review/],
    [{ auditActions: ['article.create'] }, 'audit', /does not list article\.update/],
  ];
  for (const [options, flowId, pattern] of cases) {
    harness.reset(options);
    const result = await runBrowserChecks({
      driver: harness.driver,
      profile: BROWSER_PROFILES.B,
      frontOrigin: 'http://127.0.0.1:1',
      outDir: dir,
      credentials: { email: 'admin@example.test', secret: 'fixture' },
    });
    assert.equal(result.flows.length, BROWSER_FLOWS.length);
    const failed = result.flows.filter((flow) => flow.status !== 'pass');
    assert.deepEqual(failed.map((flow) => flow.id), [flowId]);
    assert.match(failed[0].detail, pattern);
    assert.ok(!result.evidence.includes('browser-' + flowId + '-failure.png'));
  }
});

test('a browser launch failure fails every flow closed', async () => {
  const result = await runBrowserChecks({
    driver: { launch: async () => { throw new Error('no chromium binary'); } },
    profile: BROWSER_PROFILES.B,
    frontOrigin: 'http://127.0.0.1:1',
    outDir: os.tmpdir(),
    credentials: { email: 'admin@example.test', secret: 'fixture' },
  });
  assert.match(result.launchError, /chromium could not be launched: no chromium binary/);
  assert.deepEqual(result.flows.map((flow) => flow.id), [...BROWSER_FLOWS]);
  assert.ok(result.flows.every((flow) => flow.status === 'fail' && /no chromium binary/.test(flow.detail)));
  assert.deepEqual(result.evidence, []);
  assert.deepEqual(result.pageErrors, []);
});

test('production client handles login csrf, categories, articles, audit and API failures', async (t) => {
  const calls = [];
  let queue = [
    // login with duplicate and malformed cookies
    () => ({ ok: true, status: 200, headers: { getSetCookie: () => ['session=alpha; HttpOnly', 'bogus', 'session=beta; Path=/'], get: () => null }, text: async () => JSON.stringify({ csrfToken: 'csrf-123', user: { id: 'admin-1' } }) }),
    // ensureCategory reads an empty list then creates one
    () => ({ ok: true, status: 200, headers: { getSetCookie: () => [], get: () => null }, text: async () => JSON.stringify({ items: [] }) }),
    () => ({ ok: true, status: 201, headers: { getSetCookie: () => [], get: () => null }, text: async () => JSON.stringify({ id: 'cat-1' }) }),
    // create article, read article, audit with and without total
    () => ({ ok: true, status: 201, headers: { getSetCookie: () => [], get: () => null }, text: async () => JSON.stringify({ id: 'art/1' }) }),
    () => ({ ok: true, status: 200, headers: { getSetCookie: () => [], get: () => null }, text: async () => JSON.stringify({ id: 'art/1', version: 1 }) }),
    () => ({ ok: true, status: 200, headers: { getSetCookie: () => [], get: () => null }, text: async () => JSON.stringify({ items: [{ id: 'e1' }], total: 9 }) }),
    () => ({ ok: true, status: 200, headers: { getSetCookie: () => [], get: () => null }, text: async () => JSON.stringify({ items: [{ id: 'e1' }] }) }),
    // error responses and invalid JSON with legacy set-cookie header
    () => ({ ok: false, status: 403, headers: { getSetCookie: () => [], get: () => null }, text: async () => JSON.stringify({ detail: 'forbidden' }) }),
    () => ({ ok: false, status: 502, headers: { getSetCookie: () => [], get: () => null }, text: async () => 'bad gateway body' }),
    () => ({ ok: true, status: 200, headers: { get: (name) => (name === 'set-cookie' ? 'legacy=gamma; Path=/' : null) }, text: async () => 'not json' }),
    () => ({ ok: true, status: 200, headers: { getSetCookie: () => [], get: () => null }, text: async () => JSON.stringify({ items: [] }) }),
  ];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url, method: options.method, headers: options.headers, body: options.body });
    const next = queue.shift();
    if (!next) throw new Error('unexpected fetch ' + url);
    return next();
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const client = createProductionClient({
    origin: 'http://127.0.0.1:9/',
    timeoutMs: 1000,
    credentials: { admin: { email: 'admin@example.test', password: 'fixture-secret' } },
  });
  assert.equal(client.base, 'http://127.0.0.1:9/api/v1');
  assert.deepEqual(await client.login(), { id: 'admin-1' });
  assert.equal(calls[0].url, 'http://127.0.0.1:9/api/v1/auth/login');
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].body), { email: 'admin@example.test', password: 'fixture-secret' });
  assert.equal(calls[0].headers.cookie, undefined);
  assert.equal(calls[0].headers['x-csrf-token'], undefined);

  assert.deepEqual(await client.ensureCategory({ marker: 'm1' }), { id: 'cat-1' });
  assert.equal(calls[1].method, 'GET');
  assert.equal(calls[1].url, 'http://127.0.0.1:9/api/v1/categories');
  assert.equal(calls[1].headers.cookie, 'session=beta');
  assert.equal(calls[2].method, 'POST');
  assert.equal(calls[2].url, 'http://127.0.0.1:9/api/v1/categories');
  assert.equal(calls[2].headers.cookie, 'session=beta');
  assert.equal(calls[2].headers['x-csrf-token'], 'csrf-123');
  assert.equal(calls[2].headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[2].body), { name: 'Production m1', slug: 'production-m1' });

  assert.deepEqual(await client.createArticle({ title: 'T' }), { id: 'art/1' });
  assert.deepEqual(await client.article('art/1'), { id: 'art/1', version: 1 });
  assert.equal(calls[4].url, 'http://127.0.0.1:9/api/v1/articles/art%2F1');
  assert.deepEqual(await client.audit({ pageSize: 7 }), { items: [{ id: 'e1' }], total: 9 });
  assert.equal(calls[5].url, 'http://127.0.0.1:9/api/v1/audit?pageSize=7');
  assert.deepEqual(await client.audit(), { items: [{ id: 'e1' }], total: 1 });

  await assert.rejects(() => client.categories(), /GET \/categories -> 403 \{"detail":"forbidden"\}/);
  await assert.rejects(() => client.categories(), /GET \/categories -> 502 bad gateway body/);
  assert.deepEqual(await client.categories(), []);
  assert.deepEqual(await client.categories(), []);
  assert.equal(calls[10].headers.cookie, 'session=beta; legacy=gamma');

  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { getSetCookie: () => [], get: () => null },
    text: async () => JSON.stringify({ user: { id: 'admin' } }),
  });
  await assert.rejects(() => client.login(), /login admin returned no CSRF token/);
  await assert.rejects(() => createProductionClient({ origin: 'http://127.0.0.1:9' }).login('ghost'), /no credentials for role ghost/);
});

test('restart evidence fails closed per branch without inventing a pass', async () => {
  const dist = {
    path: 'frontend/dist',
    files: ['index.html'],
    contents: { 'index.html': '<script type="module" src="/assets/index-ABC123.js"></script>' },
  };
  const binary = {
    sha256: 'a'.repeat(64),
    bytes: Buffer.from('example.com/arm-b/cmd/server'),
    settings: 'example.com/arm-b\n\tbuild\t-trimpath=true',
  };
  const run = (client, restart = async () => {}) => runProductionChecks({
    dist, binary, workspacePaths: [], client, restart, marker: 'm1',
  });
  const base = {
    login: async () => ({ id: 'admin' }),
    ensureCategory: async () => ({ id: 'cat-1' }),
    createArticle: async () => ({ id: 'art-1', slug: 's', version: 1 }),
    article: async () => ({ id: 'art-1', slug: 's', version: 1 }),
    audit: async () => ({ items: [{ id: 'e1', action: 'article.create', targetId: 'art-1' }], total: 1 }),
  };
  const restartResult = (result) => result.results.filter((entry) => entry.id.startsWith('restart-'));

  const creation = await run({ ...base, createArticle: async () => { throw new Error('create failed'); } });
  assert.deepEqual(restartResult(creation).map((entry) => entry.status), ['fail', 'fail']);
  assert.ok(restartResult(creation).every((entry) => /creating the restart article failed: create failed/.test(entry.detail)));

  let auditCalls = 0;
  const noBeforeAudit = await run({
    ...base,
    audit: async () => {
      auditCalls += 1;
      if (auditCalls === 1) throw new Error('audit down');
      return { items: [], total: 0 };
    },
  });
  assert.match(restartResult(noBeforeAudit)[1].detail, /audit trail could not be read before the restart: audit down/);

  const noEvent = await run({ ...base, audit: async () => ({ items: [], total: 0 }) });
  assert.equal(restartResult(noEvent)[1].status, 'fail');
  assert.match(restartResult(noEvent)[1].detail, /no article\.create audit record existed before the restart/);

  let articleCalls = 0;
  let afterAuditCalls = 0;
  const missingAfter = await run({
    ...base,
    article: async () => {
      articleCalls += 1;
      return articleCalls === 1 ? { id: 'art-1', slug: 's', version: 1 } : null;
    },
    audit: async () => {
      afterAuditCalls += 1;
      if (afterAuditCalls === 1) return { items: [{ id: 'e1', action: 'article.create', targetId: 'art-1' }], total: 1 };
      throw new Error('audit after down');
    },
  });
  assert.match(restartResult(missingAfter)[0].detail, /article is not readable after the restart/);
  assert.match(restartResult(missingAfter)[1].detail, /reading the audit trail after the restart failed: audit after down/);
});

test('production checks fail closed when probing the restart client throws', async () => {
  const dist = {
    path: 'frontend/dist',
    files: ['index.html'],
    contents: { 'index.html': '<script type="module" src="/assets/index-ABC123.js"></script>' },
  };
  const binary = {
    sha256: 'a'.repeat(64),
    bytes: Buffer.from('example.com/arm-b/cmd/server'),
    settings: 'example.com/arm-b\n\tbuild\t-trimpath=true',
  };
  const client = { get createArticle() { throw new Error('client probe exploded'); } };
  const result = await runProductionChecks({
    dist,
    binary,
    workspacePaths: [],
    client,
    restart: async () => {},
    marker: 'm1',
  });
  const restart = result.results.filter((entry) => entry.id.startsWith('restart-'));
  assert.equal(restart.length, 2);
  for (const entry of restart) {
    assert.equal(entry.status, 'fail');
    assert.match(entry.detail, /the restart check failed: client probe exploded/);
  }
  assert.equal(result.results.find((entry) => entry.id === 'backend-trimpath').status, 'pass');
  assert.ok(result.results.filter((entry) => entry.id.startsWith('dist-')).every((entry) => entry.status === 'pass'));
});
