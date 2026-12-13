#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:http';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { DEFAULT_USERS } from '../benchmarks/evaluator/cms-suite.mjs';

export const root = fileURLToPath(new URL('../', import.meta.url)).replace(/[\\/]$/, '');
const workspace = join(root, '.ocf');
const requireWorkspace = createRequire(join(root, 'node_modules/.pnpm/node_modules/browser-coverage.cjs'));
const { convert } = requireWorkspace('ast-v8-to-istanbul');
const { createCoverageMap } = requireWorkspace('istanbul-lib-coverage');
const { mergeProcessCovs } = requireWorkspace('@bcoe/v8-coverage');
const { parse } = requireWorkspace('@babel/parser');

const scenarios = {
  b: {
    heading: 'Published articles', empty: 'No published article matches these filters.', login: 'Sign in to the editorial console',
    search: 'Search title or body', apply: 'Apply filters', detailBody: 'article .prose',
    admin: { categoryRows: 'tbody tr', categoryCreate: 'Create category', categoryEdit: 'Edit',
      categoryName: 'Category name', categorySlug: 'Category slug', userCredential: '#user-secret', login: 'Sign in', credential: 'Password', dashboard: 'Editorial console', articles: 'Articles',
      create: 'New article', body: 'Body (plain text)', save: 'Save changes', submit: 'submit', audit: 'Audit log' },
  },
  e: {
    heading: 'Article catalog', empty: 'No published article matches the filter.', login: 'Log in',
    search: 'Search', apply: 'Apply', detailBody: 'article .body',
    admin: { categoryRows: 'ul li', categoryCreate: 'Create', categoryEdit: 'Rename',
      categoryName: 'Name', categorySlug: 'Slug', userCredential: '#new-user-credential', login: 'Log in', credential: 'Credential', dashboard: 'Dashboard', articles: 'Article console',
      create: 'Create an article', body: 'Body', save: 'Save draft', submit: 'Submit for review', audit: 'Audit trail' },
  },
};

function inside(directory, path) {
  const child = relative(directory, path);
  return child !== '' && child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

async function sourcePaths(map, mapPath, sources) {
  return Promise.all(map.sources.map(async (source, index) => {
    if (!source) return null;
    const path = resolve(dirname(mapPath), map.sourceRoot ?? '', source);
    if (!inside(sources, path) || !/\.(vue|ts)$/.test(path) || /\.d\.ts$/.test(path)) return null;
    if (!inside(sources, await realpath(path)) || await readFile(path, 'utf8') !== map.sourcesContent?.[index]) {
      throw new Error(`Source map does not match the original file: ${path}`);
    }
    return path;
  }));
}

/** Accept only a literal loopback HTTP origin with an explicit TCP port. */
export function localApiPort(origin) {
  const match = typeof origin === 'string' && /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(origin);
  const port = Number(match && match[0] === origin ? match[1] : undefined);
  if (!Number.isInteger(port) || port > 65535) throw new Error('Expected --api http://127.0.0.1:PORT');
  return port;
}

/** Forward CMS requests directly over HTTP and refuse all upstream redirects. */
export function cmsPreviewProxy(port, send = request) {
  return (incoming, outgoing, next) => {
    if (!incoming.url?.startsWith('/api/v1/')) return next();
    const fail = (status) => {
      if (outgoing.headersSent) outgoing.destroy();
      else outgoing.writeHead(status).end();
    };
    const headers = {};
    // Preserve the browser-visible Host for the CMS login's same-origin check.
    for (const name of ['host', 'origin', 'cookie', 'content-type', 'content-length', 'x-csrf-token', 'if-match']) {
      if (incoming.headers[name] !== undefined) headers[name] = incoming.headers[name];
    }
    const upstream = send({ hostname: '127.0.0.1', port, agent: false, method: incoming.method,
      path: incoming.url, headers, timeout: 10_000 }, (response) => {
      if (response.statusCode >= 300 && response.statusCode < 400) {
        response.resume();
        return fail(502);
      }
      const responseHeaders = {};
      for (const name of ['content-type', 'set-cookie']) {
        if (response.headers[name] !== undefined) responseHeaders[name] = response.headers[name];
      }
      outgoing.writeHead(response.statusCode, responseHeaders);
      response.on('error', () => fail(502));
      response.pipe(outgoing);
    });
    upstream.on('error', () => fail(502));
    upstream.on('timeout', () => upstream.destroy(new Error('CMS request timed out')));
    outgoing.on('close', () => upstream.destroy());
    incoming.pipe(upstream);
  };
}

async function expectApi(page, method, path, action, query = null) {
  const [response] = await Promise.all([
    page.waitForResponse((candidate) => {
      const url = new URL(candidate.url());
      return candidate.request().method() === method && url.pathname === `/api/v1${path}` &&
        url.searchParams.get('q') === query;
    }),
    action(),
  ]);
  if (!response.ok()) throw new Error(`CMS ${method} ${path} returned HTTP ${response.status()}`);
  return response;
}

const named = (name) => ({ name, exact: true });

async function visitPublic(page, origin, scenario) {
  const path = '/public/articles';
  const response = await expectApi(page, 'GET', path, () => page.goto(`${origin}/articles`));
  const { items } = await response.json();
  const article = items.find(({ title, body }) => title.trim() && body.trim());
  if (!article) throw new Error('CMS public list requires a published article with a body');

  const main = page.getByRole('main');
  const link = main.getByRole('link', named(article.title)).and(page.locator(`a[href="/articles/${encodeURIComponent(article.slug)}"]`));
  await main.getByRole('heading', named(scenario.heading)).waitFor();
  await link.waitFor();
  const search = await expectApi(page, 'GET', path, async () => {
    await main.getByLabel(scenario.search, { exact: true }).fill(article.title);
    await main.getByRole('button', named(scenario.apply)).click();
  }, article.title);
  if (!(await search.json()).items.some(({ slug }) => slug === article.slug)) {
    throw new Error('CMS public search did not return the selected article');
  }

  const detail = await expectApi(page, 'GET', `${path}/${encodeURIComponent(article.slug)}`, () => link.click());
  const { slug, title, body } = await detail.json();
  if (slug !== article.slug || title !== article.title || typeof body !== 'string' || !body.trim()) {
    throw new Error('CMS public detail did not return the selected article with a body');
  }
  await main.getByRole('heading', { ...named(title), level: 1 }).waitFor();
  const renderedBody = main.locator(scenario.detailBody);
  await expect(renderedBody).toBeVisible();
  await expect(renderedBody).toHaveText(body, { useInnerText: true });
  await page.goBack();
  await page.waitForURL(`${origin}/articles`);
  await main.getByRole('heading', named(scenario.heading)).waitFor();
  await link.waitFor();
}

async function manageCategories(page, main, scenario, marker) {
  const form = main.locator('form');
  const rows = main.locator(scenario.categoryRows);
  const name = `Browser category ${marker}`;
  const slug = `browser-category-${marker}`;
  const renamed = `Renamed category ${marker}`;
  const renamedSlug = `renamed-category-${marker}`;
  await form.getByLabel('Name', { exact: true }).fill(name);
  await form.getByLabel('Slug', { exact: true }).fill(slug);
  const created = await expectApi(page, 'POST', '/categories', () => form.getByRole('button', named(scenario.categoryCreate)).click());
  const path = `/categories/${encodeURIComponent((await created.json()).id)}`;
  const createdRow = rows.filter({ hasText: name });
  await expect(createdRow).toContainText(slug);
  await createdRow.getByRole('button', named(scenario.categoryEdit)).click();

  const editing = rows.filter({ has: page.getByRole('button', named('Save')) });
  await editing.getByLabel(scenario.categoryName, { exact: true }).fill(renamed);
  await editing.getByLabel(scenario.categorySlug, { exact: true }).fill(renamedSlug);
  await expectApi(page, 'PUT', path, () => editing.getByRole('button', named('Save')).click());
  const renamedRow = rows.filter({ hasText: renamed });
  await expect(renamedRow).toContainText(renamedSlug);
  await expect(createdRow).toHaveCount(0);

  page.once('dialog', (dialog) => dialog.accept());
  await expectApi(page, 'DELETE', path, () => renamedRow.getByRole('button', named('Delete')).click());
  await expect(renamedRow).toHaveCount(0);
}

async function manageUsers(page, main, scenario, marker) {
  const form = main.locator('form');
  const email = `browser-coverage-${marker}@example.test`;
  await form.getByLabel('Email', { exact: true }).fill(email);
  await form.getByLabel('Display name', { exact: true }).fill('Browser coverage user');
  await form.getByLabel('Role', { exact: true }).selectOption('author');
  let created;
  try {
    await form.locator(scenario.userCredential).fill(randomUUID());
    created = await expectApi(page, 'POST', '/users', () => form.getByRole('button', named('Create user')).click());
  } catch {
    throw new Error('Synthetic CMS user creation failed');
  }
  const path = `/users/${encodeURIComponent((await created.json()).id)}`;
  const row = main.getByRole('row').filter({ has: page.getByRole('cell', named(email)) });
  await expect(row.getByRole('cell', named('active'))).toBeVisible();
  await expectApi(page, 'PATCH', path, () => row.getByRole('button', named('Disable')).click());
  await expect(row.getByRole('cell', named('disabled'))).toBeVisible();
}

async function visitAdmin(page, origin, scenario, entries) {
  const heading = (name) => page.getByRole('heading', { name, exact: true });
  const button = (name) => page.getByRole('button', { name, exact: true });
  const link = (name) => page.getByRole('navigation').getByRole('link', { name, exact: true });
  const field = (name) => page.getByLabel(name, { exact: true });
  const main = page.getByRole('main');
  try {
    await field('Email').fill(DEFAULT_USERS.admin.email);
    await field(scenario.credential).fill(DEFAULT_USERS.admin.password);
    await expectApi(page, 'POST', '/auth/login', () => button(scenario.login).click());
  } catch {
    // Playwright action diagnostics can include the value entered in a field.
    throw new Error('Synthetic CMS admin login failed');
  }
  await heading(scenario.dashboard).waitFor();
  await main.getByRole('table').waitFor();
  await link('Articles').click();
  await heading(scenario.articles).waitFor();
  await main.locator('tbody tr').first().waitFor();
  await main.getByRole('link', { name: scenario.create, exact: true }).click();
  await heading('New article').waitFor();

  const marker = randomUUID();
  const title = `Browser coverage ${marker}`;
  await field('Title').fill(title);
  await field('Slug').fill(`browser-coverage-${marker}`);
  await field('Category').selectOption({ label: 'Engineering' });
  const body = field(scenario.body);
  await body.fill('Synthetic browser coverage draft.');
  await expectApi(page, 'POST', '/articles', () => button('Create draft').click());
  await page.waitForURL(`${origin}/admin/articles/*/edit`);
  const articlePath = new URL(page.url()).pathname.slice('/admin'.length, -'/edit'.length);
  // Snapshot the first document while Chromium can still retrieve its script sources.
  entries.push(...await page.coverage.stopJSCoverage());
  await page.coverage.startJSCoverage();
  // Reopen the saved draft before editing to avoid racing its initial load.
  await page.reload();
  await expect(main).toContainText(/version\s+1\b/i, { useInnerText: true });
  await expect(field('Title')).toHaveValue(title);
  await body.fill('Synthetic browser coverage draft after editing.');
  await expectApi(page, 'PUT', articlePath, () => button(scenario.save).click());
  await expect(main).toContainText(/version\s+2\b/i, { useInnerText: true });
  await expect(body).toHaveValue('Synthetic browser coverage draft after editing.');
  await expectApi(page, 'POST', `${articlePath}/transition`, () => button(scenario.submit).click());
  await expect(main).toContainText(/in_review\s*·\s*version\s+3\b/i, { useInnerText: true });
  await expect(body).toBeDisabled();

  await link('Categories').click();
  await heading('Categories').waitFor();
  await main.getByText(/^Engineering(?: \(engineering\))?$/).waitFor();
  await manageCategories(page, main, scenario, marker);
  await link('Users').click();
  await heading('Users').waitFor();
  await main.getByRole('cell', { name: DEFAULT_USERS.admin.email, exact: true }).waitFor();
  await manageUsers(page, main, scenario, marker);
  await link('Audit').click();
  await heading(scenario.audit).waitFor();
  const id = articlePath.split('/').at(-1);
  await main.getByRole('row').filter({ hasText: 'article.submit' }).filter({ hasText: id.slice(0, 8) }).waitFor();
}

async function collectRanges(origin, scenario, apiOrigin) {
  // Chromium binds a Unix socket inside its profile directory and aborts when that
  // path exceeds the OS limit, so the profile must stay outside the deep workspace.
  const executablePath = chromium.executablePath();
  const priorTmp = process.env.TMPDIR;
  const profile = await mkdtemp(join(tmpdir(), 'ocf-chromium-'));
  process.env.TMPDIR = profile;
  let browser;
  try {
    browser = await chromium.launch({
      executablePath: process.env.OCF_BROWSER_EXECUTABLE || executablePath,
      env: { ...process.env, HOME: profile, XDG_CONFIG_HOME: profile, XDG_CACHE_HOME: profile, XDG_DATA_HOME: profile },
      args: ['--disable-crash-reporter', '--no-pings'],
    });
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const unexpectedApi = [];
    await context.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (apiOrigin || !url.pathname.startsWith('/api/')) return route.continue();
      if (route.request().method() === 'GET') {
        if (/^\/api\/v1\/public\/(articles|categories)$/.test(url.pathname)) {
          return route.fulfill({ json: { items: [], page: 1, pageSize: Number(url.searchParams.get('pageSize') ?? 100), total: 0 } });
        }
        if (url.pathname === '/api/v1/me') {
          return route.fulfill({ status: 401, json: { code: 'unauthenticated', message: 'Sign in required' } });
        }
      }
      unexpectedApi.push(`${route.request().method()} ${url.pathname}`);
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(apiOrigin ? 'Unexpected CMS page error' : error.message));
    const entries = [];
    for (const [path, heading, text] of [
      ['/articles', scenario.heading, apiOrigin ? undefined : scenario.empty],
      ['/login', scenario.login],
      ['/browser-coverage-missing-route', 'Page not found'],
    ]) {
      // Snapshot each document before Chromium discards coverage on later navigations.
      await page.coverage.startJSCoverage();
      if (apiOrigin && path === '/articles') await visitPublic(page, origin, scenario);
      else await page.goto(`${origin}${path}`);
      await page.getByRole('heading', { name: heading, exact: true }).waitFor();
      if (text) await page.getByText(text, { exact: true }).waitFor();
      if (apiOrigin && path === '/login') await visitAdmin(page, origin, scenario.admin, entries);
      entries.push(...await page.coverage.stopJSCoverage());
    }
    if (unexpectedApi.length || errors.length) throw new Error([...unexpectedApi, ...errors].join('\n'));
    return entries;
  } finally {
    try {
      await browser?.close();
    } finally {
      if (priorTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = priorTmp;
      await rm(profile, { recursive: true, force: true });
    }
  }
}

/** Read a chunk map, allowing absence only for Vue's standalone virtual export helper. */
export async function readChunkMap({ moduleIds }, mapPath) {
  try {
    return JSON.parse(await readFile(mapPath, 'utf8'));
  } catch (error) {
    // Use the bundler's full module list, since a helper-named chunk can also contain app code.
    if (error.code === 'ENOENT' && moduleIds?.length === 1 && moduleIds[0] === '\0plugin-vue:export-helper') {
      return undefined;
    }
    throw error;
  }
}

async function makeReport(chunks, entries, origin, dist, sources) {
  const report = createCoverageMap({});
  let executed = 0;
  for (const chunk of chunks) {
    const path = join(dist, chunk.fileName);
    const mapPath = `${path}.map`;
    const map = await readChunkMap(chunk, mapPath);
    if (map === undefined) continue;
    const names = await sourcePaths(map, mapPath, sources);
    if (!names.some(Boolean)) continue;

    const code = await readFile(path, 'utf8');
    const url = new URL(chunk.fileName, origin).href;
    const loaded = entries.filter((entry) => entry.url === url);
    for (const entry of loaded) {
      if (entry.source !== code || !entry.functions.length) throw new Error(`Invalid Chromium coverage for ${url}`);
    }
    executed += loaded.length;
    // An unrequested chunk has zero executions. Parse its real emitted JS to
    // retain its executable statements in the denominator.
    const coverage = loaded.length
      ? mergeProcessCovs(loaded.map((entry) => ({ result: [entry] }))).result[0]
      : { url, functions: [{ functionName: '', isBlockCoverage: true, ranges: [{ startOffset: 0, endOffset: code.length, count: 0 }] }] };
    const mapped = await convert({ ast: parse(code, { sourceType: 'module', plugins: ['estree'] }).program, code, coverage: { ...coverage, url: pathToFileURL(path).href }, sourceMap: {
      ...map,
      sourceRoot: '',
      sources: names.map((name, index) => name ?? join(dist, `excluded-source-${index}`)),
    } });
    for (const [file, data] of Object.entries(mapped)) {
      if (names.includes(file)) report.addFileCoverage(data);
    }
  }
  if (executed === 0 || !report.files().some((file) => Object.values(report.fileCoverageFor(file).s).some((n) => n > 0))) {
    throw new Error('No executed CMS source statements mapped from Chromium');
  }
  return report.toJSON();
}

/** Build and serve a disposable CMS preview with fixture responses or a local seeded backend. */
export async function collectBrowserCoverage(arm, directory, { apiOrigin } = {}) {
  if (!Object.hasOwn(scenarios, arm)) throw new Error('Expected CMS arm b or e');
  const apiPort = apiOrigin === undefined ? undefined : localApiPort(apiOrigin);
  if (apiPort && (process.env.DEBUG || process.env.PWDEBUG || process.env.NODE_DEBUG)) {
    throw new Error('Disable DEBUG, PWDEBUG and NODE_DEBUG before collecting authenticated browser coverage');
  }
  await mkdir(workspace, { recursive: true });
  if (await realpath(workspace) !== workspace) throw new Error('Expected a local .ocf directory');
  const parent = directory ?? await mkdtemp(join(workspace, `changed-cov-browser-${arm}-`));
  if (!inside(workspace, await realpath(parent))) throw new Error('Coverage output must be inside .ocf');
  const run = await mkdtemp(join(await realpath(parent), 'run-'));
  const frontend = join(root, `benchmarks/apps/arm-${arm}/frontend`);
  const dist = join(run, 'dist');
  const requireFrontend = createRequire(join(frontend, 'package.json'));
  const { build, preview } = await import(pathToFileURL(requireFrontend.resolve('vite')).href);
  const options = { root: frontend, cacheDir: join(run, 'cache'), logLevel: 'warn' };
  const built = await build({ ...options, configLoader: 'runner', build: {
    outDir: dist, emptyOutDir: false, sourcemap: 'hidden', minify: false, reportCompressedSize: false,
  } });
  const chunks = [built].flat().flatMap(({ output }) => output).filter(({ type }) => type === 'chunk');
  const server = await preview({ ...options, configFile: false, build: { outDir: dist },
    plugins: apiPort ? [{ name: 'cms-browser-coverage-proxy', configurePreviewServer(server) {
      server.middlewares.use(cmsPreviewProxy(apiPort));
    } }] : [],
    preview: { host: '127.0.0.1', port: 0, strictPort: true } });
  try {
    const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
    const entries = await collectRanges(origin, scenarios[arm], apiOrigin);
    const report = await makeReport(chunks, entries, origin, dist, join(frontend, 'src'));
    const reportPath = join(run, 'coverage-final.json');
    await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
    return { reportPath };
  } finally {
    const closed = once(server.httpServer, 'close');
    server.httpServer.close();
    server.httpServer.closeAllConnections();
    await closed;
  }
}

const usage = 'Usage: node scripts/browser-coverage.mjs <b|e> [--api http://127.0.0.1:PORT]';

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [arm, ...rest] = process.argv.slice(2);
  if (arm === '--help' && rest.length === 0) {
    console.log(usage);
  } else if (!Object.hasOwn(scenarios, arm) || (rest.length !== 0 && (rest.length !== 2 || rest[0] !== '--api'))) {
    console.error(usage);
    process.exitCode = 1;
  } else {
    try {
      const { reportPath } = await collectBrowserCoverage(arm, undefined, { apiOrigin: rest[1] });
      console.log(relative(root, reportPath));
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
