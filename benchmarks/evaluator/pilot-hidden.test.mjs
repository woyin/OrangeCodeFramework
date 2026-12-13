import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { evaluatePilot } from './pilot-hidden.mjs';

const cli = fileURLToPath(new URL('./pilot-hidden.mjs', import.meta.url));
const exec = promisify(execFile);

function mockCms({
  lostUpdate = false, wrongUpdateBody = false, duplicateUpdateAudit = false, regressUpdate = false,
  doublePublish = false, duplicatePublishAudit = false, wrongPublishCount = false,
  missingTrigger = false, missingSchedule = false, leakPublic = false,
  staleLegacyName = false, allowNameConflict = false, allowUpdateConflict = false,
} = {}) {
  const articles = new Map();
  const users = new Map(['admin', 'editor', 'author', 'author2'].map((role) => [role, { id: role, name: role, displayName: role }]));
  const events = [];
  let sequence = 0;
  let firstPut;
  const nextId = () => String(++sequence).padStart(6, '0');
  const record = (actorId, targetType, targetId, action) => events.push({
    id: nextId(), actorId, action, targetType, targetId, timestamp: new Date().toISOString(), requestId: 'mock', details: null,
  });
  const publishDue = (role) => {
    let count = 0;
    for (const article of articles.values()) {
      const eligible = article.status === 'scheduled' || (doublePublish && article.scheduledAt);
      if (!eligible || Date.parse(article.scheduledAt) > Date.now()) continue;
      article.status = 'published';
      article.publishedAt = new Date().toISOString();
      article.version += 1;
      record(role, 'article', article.id, 'article.publish');
      if (duplicatePublishAudit) record(role, 'article', article.id, 'article.publish');
      count += 1;
    }
    return count;
  };

  return async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const [resource, id, operation] = url.pathname.slice('/api/v1/'.length).split('/');
    const role = req.headers.cookie?.split('=')[1];
    const method = req.method;
    let text = '';
    for await (const chunk of req) text += chunk;
    const json = (status, body, headers = {}) => {
      res.writeHead(status, { 'x-request-id': 'mock', 'content-type': 'application/json', ...headers });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    const problem = (status, code) => json(status, { status, code, requestId: 'mock', title: code, type: 'about:blank' }, { 'content-type': 'application/problem+json' });
    let body;
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      return problem(400, 'VALIDATION_ERROR');
    }
    const page = (items) => {
      const number = Number(url.searchParams.get('page') ?? 1);
      const size = Number(url.searchParams.get('pageSize') ?? 20);
      return json(200, { items: items.slice((number - 1) * size, number * size), total: items.length, page: number, pageSize: size });
    };
    const articleReply = (article, status = 200) => json(status, article, { etag: `"${article.version}"` });
    if (resource === 'auth' && id === 'login' && method === 'POST') {
      const account = users.get(body.email?.split('@')[0]);
      if (!account) return problem(401, 'INVALID_CREDENTIALS');
      return json(200, { user: account, csrfToken: 'mock-csrf' }, { 'set-cookie': `session=${account.id}; Path=/` });
    }
    if (resource === 'me' && role) return json(200, { user: users.get(role), csrfToken: 'mock-csrf' });
    if (resource === 'audit') {
      if (!role) return problem(401, 'INVALID_CREDENTIALS');
      if (role !== 'admin') return problem(403, 'FORBIDDEN');
      return page([...events].sort((a, b) => b.timestamp.localeCompare(a.timestamp) || a.id.localeCompare(b.id)));
    }
    if (resource === 'categories' && method === 'POST' && (role === 'editor' || role === 'admin')) {
      const category = { ...body, id: nextId() };
      record(role, 'category', category.id, 'category.create');
      return json(201, category);
    }
    if (resource === 'users' && role === 'admin') {
      if (method === 'GET') return page([...users.values()]);
      const allowConflict = method === 'POST' ? allowNameConflict : allowUpdateConflict;
      if (!allowConflict && body.name !== undefined && body.displayName !== undefined && body.name !== body.displayName) {
        return problem(400, 'VALIDATION_ERROR');
      }
      if (method === 'POST') {
        const name = body.name ?? body.displayName;
        const user = { id: nextId(), email: body.email, name, displayName: name };
        users.set(user.id, user);
        return json(201, user);
      }
      if (method === 'PATCH' && users.has(id)) {
        const user = users.get(id);
        const name = body.name ?? body.displayName;
        const updated = { ...user, name, displayName: name };
        users.set(id, staleLegacyName && body.displayName ? { ...updated, name: user.name } : updated);
        return json(200, updated);
      }
    }
    if (resource === 'public' && id === 'articles' && method === 'GET') {
      const published = [...articles.values()].filter((article) => article.status === 'published');
      if (!operation) return page(published);
      const article = (leakPublic ? [...articles.values()] : published).find(({ slug }) => slug === operation);
      return article ? articleReply(article) : problem(404, 'NOT_FOUND');
    }
    if (resource === 'articles' && id === 'publish-due' && method === 'POST' && !operation && !missingTrigger) {
      if (!['editor', 'admin'].includes(role) || req.headers['x-csrf-token'] !== 'mock-csrf') {
        return problem(403, 'FORBIDDEN');
      }
      const count = publishDue(role);
      return json(200, { publishedCount: wrongPublishCount ? 1 : count });
    }
    if (resource !== 'articles') return problem(404, 'NOT_FOUND');
    if (!role) return problem(401, 'INVALID_CREDENTIALS');
    if (!id && method === 'POST') {
      const now = new Date().toISOString();
      const article = { title: body.title, slug: body.slug, body: body.body, categoryId: body.categoryId, tags: body.tags,
        id: nextId(), authorId: role, status: 'draft', version: 1, createdAt: now, updatedAt: now, publishedAt: null };
      articles.set(article.id, article);
      record(role, 'article', article.id, 'article.create');
      return articleReply(article, 201);
    }
    const article = articles.get(id);
    if (!article) return problem(404, 'NOT_FOUND');
    if (method === 'GET') return articleReply(article);
    if (operation === 'schedule' && method === 'POST' && !missingSchedule) {
      if (role !== 'editor' || req.headers['x-csrf-token'] !== 'mock-csrf') return problem(403, 'FORBIDDEN');
      if (req.headers['if-match'] !== `"${article.version}"`) return problem(409, 'VERSION_CONFLICT');
      if (article.status !== 'in_review') return problem(409, 'INVALID_STATE_TRANSITION');
      if (req.headers['content-type'] !== 'application/json' || Object.keys(body).length !== 1 ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(body.scheduledAt) ||
        !(Date.parse(body.scheduledAt) > Date.now())) return problem(400, 'VALIDATION_ERROR');
      article.status = 'scheduled';
      article.scheduledAt = body.scheduledAt;
      article.version += 1;
      return articleReply(article);
    }
    if (operation === 'transition' && method === 'POST') {
      const workflow = { submit: ['draft', 'in_review'], approve: ['in_review', 'published'], archive: ['published', 'archived'] };
      const [from, to] = workflow[body.action] ?? [];
      if (body.action !== 'submit' && role !== 'editor') return problem(403, 'FORBIDDEN');
      if (article.status !== from) return problem(409, 'INVALID_STATE_TRANSITION');
      article.status = to;
      article.version += 1;
      if (to === 'published') article.publishedAt = new Date().toISOString();
      record(role, 'article', article.id, `article.${body.action}`);
      return articleReply(article);
    }
    if (operation || !['PUT', 'DELETE'].includes(method)) return problem(405, 'METHOD_NOT_ALLOWED');
    if (article.status !== 'draft') return problem(409, 'ARTICLE_NOT_EDITABLE');
    if (!req.headers['if-match']) return regressUpdate && method === 'PUT'
      ? problem(400, 'VALIDATION_ERROR') : problem(428, 'PRECONDITION_REQUIRED');
    const pilotWrite = method === 'PUT' && id === articles.keys().next().value;
    if (pilotWrite) {
      // The pilot fixture precedes the separate CMS-06 regression fixtures.
      if (firstPut) firstPut();
      else await new Promise((release) => { firstPut = release; });
    }
    if (!(lostUpdate && pilotWrite) && req.headers['if-match'] !== `"${article.version}"`) {
      return problem(409, 'VERSION_CONFLICT');
    }
    if (method === 'DELETE') {
      articles.delete(id);
      record(role, 'article', id, 'article.delete');
      return json(204);
    }
    article.title = body.title;
    article.body = body.body;
    article.version += 1;
    record(role, 'article', id, 'article.update');
    if (pilotWrite && duplicateUpdateAudit) record(role, 'article', id, 'article.update');
    return articleReply(pilotWrite && wrongUpdateBody ? { ...article, body: 'Wrong body' } : article);
  };
}

async function startMock(t, options) {
  const server = createServer(mockCms(options));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

for (const [task, options, failure, title] of [
  ['T06', {}, null, 'atomic writes and existing regressions pass'],
  ['T06', { lostUpdate: true }, 'race', 'rejects two successful writes'],
  ['T06', { wrongUpdateBody: true }, 'race', 'rejects a wrong body in the winning response'],
  ['T06', { duplicateUpdateAudit: true }, 'audit', 'rejects duplicate update audit events'],
  ['T06', { regressUpdate: true }, 'CMS-06', 'detects a regression in the existing update contract'],
  ['T08', {}, null, 'schedules through POST and publishes once'],
  ['T08', { missingSchedule: true }, 'past', 'requires the schedule endpoint'],
  ['T08', { missingTrigger: true }, 'publication', 'requires the publish-due endpoint'],
  ['T08', { leakPublic: true }, 'publication', 'rejects public detail before the due time'],
  ['T08', { doublePublish: true }, 'publication', 'rejects a duplicate publication'],
  ['T08', { duplicatePublishAudit: true }, 'publication', 'rejects duplicate publication audit events'],
  ['T08', { wrongPublishCount: true }, 'publication', 'requires zero publishedCount on retry'],
  ['T15', {}, null, 'accepts both compatibility clients'],
  ['T15', { staleLegacyName: true }, 'updateLegacy', 'rejects a stale alias after a legacy update'],
  ['T15', { allowNameConflict: true }, 'conflict', 'rejects accepting conflicting aliases on create'],
  ['T15', { allowUpdateConflict: true }, 'conflict', 'rejects accepting conflicting aliases on update'],
]) {
  test(`${task} ${title}`, { concurrency: true, timeout: 12_000 }, async (t) => {
    const baseUrl = await startMock(t, options);
    const report = await evaluatePilot({ task, baseUrl });
    assert.equal(report.schemaVersion, '1.0');
    assert.equal(report.task, task);
    assert.equal(report.baseUrl, baseUrl);
    assert.equal(report.passed + report.failed, report.checks.length);
    assert.equal(report.status, failure ? 'fail' : 'pass', JSON.stringify(report.checks));
    if (failure) assert.equal(report.checks.find(({ id }) => id === failure)?.status, 'fail');
    else assert.ok(report.passed > 0);
  });
}

test('CLI returns JSON and enforces migration notes when an arm directory is supplied', async (t) => {
  const armDir = await mkdtemp(join(tmpdir(), 'ocf-pilot-'));
  t.after(() => rm(armDir, { recursive: true, force: true }));
  const baseUrl = await startMock(t, {});
  const args = [cli, '--task', 'T15', '--base-url', baseUrl, '--arm-dir', armDir, '--json'];
  await assert.rejects(exec(process.execPath, args), (error) => {
    assert.equal(error.code, 1);
    assert.equal(JSON.parse(error.stdout).checks.find(({ id }) => id === 'notes').status, 'fail');
    return true;
  });
  await writeFile(join(armDir, 'MIGRATION.md'), 'Compatibility migration: use name. Keep displayName during the transition.');
  const { stdout } = await exec(process.execPath, args);
  assert.equal(JSON.parse(stdout).status, 'pass');
  await assert.rejects(exec(process.execPath, [cli, '--task', 'T99', '--base-url', baseUrl]), { code: 2 });
});
