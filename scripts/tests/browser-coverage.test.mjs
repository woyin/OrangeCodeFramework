import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { test } from 'node:test';
import { cmsPreviewProxy, collectBrowserCoverage, localApiPort, readChunkMap, root } from '../browser-coverage.mjs';
import { computeChangedCoverage, loadCoverage } from '../changed-coverage.mjs';

test('live coverage accepts only a bare IPv4 loopback HTTP origin with an explicit port', () => {
  for (const port of [1, 80, 49152, 65535]) assert.equal(localApiPort(`http://127.0.0.1:${port}`), port);
  for (const origin of [
    'https://127.0.0.1:8080', 'http://localhost:8080', 'http://127.0.0.2:8080', 'http://[::1]:8080',
    'http://2130706433:8080', 'http://127.0.0.1.example.com:8080', 'http://127.0.0.1:8080@external.test',
    'http://127.0.0.1', 'http://127.0.0.1:0', 'http://127.0.0.1:65536', 'http://127.0.0.1:8080/',
    'http://127.0.0.1:8080?x', 'http://127.0.0.1:8080#x', 'http://127.0.0.1:8080\n',
  ]) assert.throws(() => localApiPort(origin), { message: 'Expected --api http://127.0.0.1:PORT' });
});

test('preview proxy forwards CMS traffic to the fixed loopback target and drops redirects', async () => {
  const forwarded = [];
  const responseHeaders = { 'content-type': 'application/json', 'set-cookie': ['synthetic=fixture; HttpOnly'] };
  const proxy = cmsPreviewProxy(49152, (options, respond) => {
    const upstream = new PassThrough();
    let body = '';
    upstream.on('data', (chunk) => { body += chunk; });
    upstream.on('end', () => {
      forwarded.push({ options, body });
      const redirect = options.path.endsWith('/redirect');
      respond(Object.assign(Readable.from([redirect ? 'discard this body' : '{}']), {
        statusCode: redirect ? 307 : 200,
        headers: redirect ? { ...responseHeaders, location: 'http://external.test' } : responseHeaders,
      }));
    });
    return upstream;
  });
  async function dispatch(url) {
    const headers = { host: '127.0.0.1:5050', origin: 'http://127.0.0.1:5050',
      cookie: 'synthetic=fixture', 'x-csrf-token': 'fixture-token', 'if-match': '"2"' };
    const incoming = Object.assign(Readable.from(['{"fixture":true}']), {
      url, method: 'POST', headers: { ...headers, 'x-forwarded-host': 'external.test' },
    });
    const outgoing = new PassThrough();
    outgoing.writeHead = (status, headers) => Object.assign(outgoing, { status, headers });
    let body = '';
    outgoing.on('data', (chunk) => { body += chunk; });
    const done = once(outgoing, 'finish');
    proxy(incoming, outgoing, () => outgoing.end());
    await done;
    return { body, status: outgoing.status, responseHeaders: outgoing.headers, headers };
  }
  for (const url of ['/admin/articles', 'http://external.test/api/v1/articles', '//external.test/api/v1/articles']) {
    assert.equal((await dispatch(url)).status, undefined);
  }
  const login = await dispatch('/api/v1/auth/login');
  assert.equal(login.status, 200);
  assert.equal(login.body, '{}');
  assert.deepEqual(login.responseHeaders, responseHeaders);
  assert.deepEqual(forwarded, [{ options: { hostname: '127.0.0.1', port: 49152, agent: false,
    method: 'POST', path: '/api/v1/auth/login', headers: login.headers, timeout: 10_000 }, body: '{"fixture":true}' }]);
  const redirect = await dispatch('/api/v1/redirect');
  assert.equal(redirect.status, 502);
  assert.equal(redirect.body, '');
  assert.equal(redirect.responseHeaders, undefined);
  assert.equal(forwarded.length, 2);
});

await mkdir(join(root, '.ocf'), { recursive: true });

test('missing source maps require a chunk containing only the Vue export helper', async () => {
  const directory = await mkdtemp(join(root, '.ocf/browser-coverage-test-'));
  try {
    const mapPath = join(directory, '_plugin-vue_export-helper-fixture.js.map');
    const helper = '\0plugin-vue:export-helper';
    const business = join(root, 'benchmarks/apps/arm-e/frontend/src/main.ts');
    assert.equal(await readChunkMap({ moduleIds: [helper] }, mapPath), undefined);
    for (const moduleIds of [[helper, business], [business], ['\0other-helper'], [], undefined]) {
      await assert.rejects(readChunkMap({ moduleIds }, mapPath), { code: 'ENOENT' });
    }
    await writeFile(mapPath, 'invalid JSON');
    await assert.rejects(readChunkMap({ moduleIds: [helper] }, mapPath), SyntaxError);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('live coverage requires a successful public API response before sign-in', { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(join(root, '.ocf/browser-coverage-test-'));
  const paths = [];
  const server = createServer((incoming, outgoing) => {
    const path = new URL(incoming.url, 'http://127.0.0.1').pathname;
    paths.push(path);
    outgoing.writeHead(503).end();
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    await assert.rejects(collectBrowserCoverage('e', directory, {
      apiOrigin: `http://127.0.0.1:${server.address().port}`,
    }), { message: 'CMS GET /public/articles returned HTTP 503' });
    assert.ok(paths.includes('/api/v1/public/articles'));
    assert.ok(!paths.includes('/api/v1/auth/login'));
  } finally {
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

for (const [arm, visited, unvisited] of [
  ['b', 'views/PublicListView.vue', 'views/AdminUsersView.vue'],
  ['e', 'features/public/PublicArticleListView.vue', 'features/auth/UsersView.vue'],
]) {
  test(`Chromium CMS ${arm}: original Vue/TS hits, unloaded route misses and changed coverage`, {
    timeout: 120_000,
  }, async () => {
    const directory = await mkdtemp(join(root, '.ocf/browser-coverage-test-'));
    try {
      const { reportPath } = await collectBrowserCoverage(arm, directory);
      const report = JSON.parse(await readFile(reportPath, 'utf8'));
      const sourceRoot = join(root, `benchmarks/apps/arm-${arm}/frontend/src`);
      const visitedPath = join(sourceRoot, visited);
      const misses = report[join(sourceRoot, unvisited)];
      assert.ok(Object.values(report[visitedPath].s).some((count) => count > 0));
      assert.ok(Object.values(report[join(sourceRoot, 'main.ts')].s).some((count) => count > 0));
      assert.ok(Object.keys(misses.s).length > 0);
      assert.ok(Object.values(misses.s).every((count) => count === 0));
      for (const [file, entry] of Object.entries(report)) {
        assert.ok(file.startsWith(`${sourceRoot}/`));
        const lines = (await readFile(file, 'utf8')).split('\n');
        for (const { start, end } of Object.values(entry.statementMap)) {
          assert.ok(start.line > 0 && end.line <= lines.length, file);
        }
      }
      const changed = new Map([visitedPath, misses.path].map((file) => [relative(root, file),
        new Set(Object.values(report[file].statementMap).map(({ start }) => start.line))]));
      const result = computeChangedCoverage({ root, changed, coverage: loadCoverage([reportPath], root) });
      assert.equal(result.unmeasured.length, 0);
      assert.ok(result.measured.coveredLines > 0);
      assert.ok(result.measured.measurableLines > result.measured.coveredLines);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
}
