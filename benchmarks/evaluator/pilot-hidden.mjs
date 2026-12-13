import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { createContext, normalizeBaseUrl, runSuite, send } from './cms-suite.mjs';

const usage = 'Usage: node benchmarks/evaluator/pilot-hidden.mjs --task <T06|T08|T15> --base-url <url> [--arm-dir <path>] [--json]';
const articlePath = (id) => `/articles/${encodeURIComponent(id)}`;
const match = (version) => ({ 'if-match': `"${version}"` });

function expect(response, status, code) {
  const label = `${response.method} ${response.path}`;
  assert.equal(response.status, status, `${label}: expected HTTP ${status}, got ${response.status}`);
  if (code) assert.equal(response.json?.code, code, `${label}: expected ${code}, got ${response.json?.code}`);
  return response.json;
}

async function collection(ctx, session, path, query = {}) {
  const items = [];
  for (let page = 1; ; page += 1) {
    const params = new URLSearchParams({ ...query, page, pageSize: 100 });
    const result = expect(await send(ctx, session, 'GET', `${path}?${params}`), 200);
    assert.ok(Array.isArray(result?.items) && Number.isSafeInteger(result.total) && result.total >= 0, `Invalid collection: ${path}`);
    items.push(...result.items);
    if (items.length >= result.total) return items;
    assert.ok(result.items.length > 0, `Incomplete collection: ${path}`);
  }
}

async function auditEvents(ctx, id, actions) {
  const admin = await ctx.session('admin');
  const path = await ctx.path('audit', admin);
  const items = await collection(ctx, admin, path);
  return items.filter((item) => item.targetType === 'article' && item.targetId === id && actions.includes(item.action));
}

async function lostUpdate(ctx, check) {
  await check('race', 'One PUT wins and its version is persisted', async () => {
    const author = await ctx.session('author');
    const { article, payload } = await ctx.fixtures.lockDraft();
    const path = articlePath(article.id);
    const before = await send(ctx, author, 'GET', path);
    const draft = expect(before, 200);
    assert.equal(draft.status, 'draft');
    assert.equal(draft.version, 1);
    const etag = before.headers.get('etag');
    assert.equal(etag, '"1"');
    const updates = ['A', 'B'].map((suffix) => ({
      ...payload, title: `${payload.title} ${suffix}`, body: `${payload.body} ${suffix}`,
    }));
    const results = await Promise.all(updates.map((body) => send(ctx, author, 'PUT', path, {
      body, headers: { 'if-match': etag },
    })));
    assert.deepEqual(results.map(({ status }) => status).sort(), [200, 409]);
    expect(results.find(({ status }) => status === 409), 409, 'VERSION_CONFLICT');
    const winner = results.findIndex(({ status }) => status === 200);
    const updated = expect(results[winner], 200);
    const saved = expect(await send(ctx, author, 'GET', path), 200);
    for (const result of [updated, saved]) {
      assert.equal(result.version, 2);
      assert.equal(result.title, updates[winner].title);
      assert.equal(result.body, updates[winner].body);
    }
  });
  await check('audit', 'Exactly one update is audited', async () => {
    const { article } = await ctx.fixtures.lockDraft();
    assert.equal((await auditEvents(ctx, article.id, ['article.update'])).length, 1);
  });
  const regression = await runSuite({ baseUrl: ctx.baseUrl, users: ctx.users });
  for (const group of ['CMS-06', 'CMS-11']) {
    await check(group, `${group} regression checks pass`, () => {
      const entries = regression.checks.filter(({ id }) => id.startsWith(`${group}.`));
      assert.ok(entries.length > 0, `No results for ${group}`);
      const failed = entries.filter(({ status }) => status !== 'pass');
      assert.ok(failed.length === 0, failed.map(({ id, detail }) => `${id}: ${detail}`).join(' | '));
    });
  }
}

async function scheduledPublishing(ctx, check) {
  const author = await ctx.session('author');
  const editor = await ctx.session('editor');
  const { article } = await ctx.fixtures.mainDraft();
  const path = articlePath(article.id);
  const review = expect(await send(ctx, author, 'POST', `${path}/transition`, {
    body: { action: 'submit' }, headers: match(article.version),
  }), 200);
  assert.equal(review.status, 'in_review');
  const schedule = (session, timestamp) => send(ctx, session, 'POST', `${path}/schedule`, {
    body: { scheduledAt: timestamp }, headers: match(review.version),
  });
  await check('past', 'Editor cannot schedule a past UTC timestamp', async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    expect(await schedule(editor, past), 400, 'VALIDATION_ERROR');
  });
  await check('role', 'Author cannot schedule', async () => {
    expect(await schedule(author, new Date(Date.now() + 2000).toISOString()), 403, 'FORBIDDEN');
  });
  await check('publication', 'A scheduled article becomes public once, after its due time', async () => {
    const due = Math.ceil((Date.now() + 2000) / 1000) * 1000;
    const scheduled = expect(await schedule(editor, new Date(due).toISOString()), 200);
    assert.equal(scheduled.status, 'scheduled');
    assert.equal(Date.parse(scheduled.scheduledAt), due);
    const publicMatches = async () => (await collection(ctx, null, '/public/articles'))
      .filter(({ id }) => id === article.id);
    assert.equal((await publicMatches()).length, 0, 'Scheduled article appeared publicly before its due time');
    expect(await send(ctx, null, 'GET', `/public/articles/${encodeURIComponent(article.slug)}`), 404);
    assert.ok(Date.now() < due, 'Public visibility checks did not finish before the due time');
    await sleep(Math.max(0, due - Date.now() + 1));
    const trigger = async (expectedCount) => {
      const result = expect(await send(ctx, editor, 'POST', '/articles/publish-due'), 200);
      assert.equal(result?.publishedCount, expectedCount, 'Unexpected number of articles published');
    };
    const read = async () => expect(await send(ctx, editor, 'GET', path), 200);
    await trigger(1);
    const published = await read();
    assert.equal(published.status, 'published');
    assert.ok(Date.parse(published.publishedAt) >= due, 'publishedAt precedes the due time');
    assert.equal((await publicMatches()).length, 1, 'Published article must appear once in the public list');
    await trigger(0);
    const after = await read();
    assert.equal(after.status, 'published');
    assert.equal(after.version, published.version, 'Repeated publication changed the version');
    assert.equal(after.publishedAt, published.publishedAt, 'Repeated publication changed publishedAt');
    assert.equal((await publicMatches()).length, 1);
    assert.equal((await auditEvents(ctx, article.id, ['article.publish', 'article.publish_due', 'article.approve'])).length, 1, 'Expected exactly one publication audit event');
  });
}

function expectName(user, name = user?.name) {
  assert.ok(typeof name === 'string' && name.trim().length > 0, 'Expected a non-empty name');
  assert.equal(user?.name, name, 'name differs from the expected value');
  assert.equal(user?.displayName, name, 'displayName differs from name');
}

async function hasMigrationNotes(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || ['node_modules', 'vendor', 'dist'].includes(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory() && await hasMigrationNotes(path)) return true;
    if (entry.isFile() && /\.(md|mdx|rst|txt|adoc)$/i.test(entry.name)) {
      const text = await readFile(path, 'utf8');
      if (/displayName/.test(text) && /\bname\b/.test(text) && /migrat|compatib|deprecated|transition|迁移|兼容/i.test(text)) return true;
    }
  }
  return false;
}

async function contractMigration(ctx, check, armDir) {
  const admin = await ctx.session('admin');
  const users = () => collection(ctx, admin, '/users');
  await check('read', 'Current user and the user list expose both names', async () => {
    const me = expect(await send(ctx, admin, 'GET', '/me'), 200).user;
    expectName(me);
    const list = await users();
    expectName(list.find(({ id }) => id === me.id), me.name);
    for (const user of list) expectName(user);
  });
  const userPayload = (email, aliases) => ({ email, password: 'Pilot-Test-47!', role: 'author', ...aliases });
  const created = {};
  for (const field of ['name', 'displayName']) {
    await check(field, `User creation accepts ${field}`, async () => {
      const name = `Pilot ${field} ${ctx.runId}`;
      const email = `pilot-${field.toLowerCase()}-${ctx.runId}@example.test`;
      const user = expect(await send(ctx, admin, 'POST', '/users', {
        body: userPayload(email, { [field]: name }),
      }), 201);
      assert.ok(user?.id);
      assert.notEqual(user.id, created.name?.id);
      assert.equal(user.email, email);
      expectName(user, name);
      created[field] = user;
    });
  }
  for (const field of ['name', 'displayName']) {
    await check(field === 'name' ? 'update' : 'updateLegacy', `Updating ${field} persists both compatibility fields`, async () => {
      assert.ok(created[field], `User creation with ${field} failed`);
      const name = `Updated ${field} ${ctx.runId}`;
      const path = `/users/${encodeURIComponent(created[field].id)}`;
      expectName(expect(await send(ctx, admin, 'PATCH', path, { body: { [field]: name } }), 200), name);
      expectName((await users()).find(({ id }) => id === created[field].id), name);
    });
  }
  await check('conflict', 'Conflicting user aliases are rejected on create and update', async () => {
    const aliases = { name: 'A', displayName: 'B' };
    const email = `pilot-conflict-${ctx.runId}@example.test`;
    expect(await send(ctx, admin, 'POST', '/users', {
      body: userPayload(email, aliases),
    }), 400, 'VALIDATION_ERROR');
    assert.ok(created.name, 'New-client user creation failed');
    const path = `/users/${encodeURIComponent(created.name.id)}`;
    expect(await send(ctx, admin, 'PATCH', path, { body: aliases }), 400, 'VALIDATION_ERROR');
    const saved = await users();
    assert.ok(!saved.some((user) => user.email === email), 'Conflicting creation persisted a user');
    expectName(saved.find(({ id }) => id === created.name.id), `Updated name ${ctx.runId}`);
  });
  if (armDir) {
    await check('notes', 'Migration notes document both field names', async () => {
      assert.ok(await hasMigrationNotes(armDir), 'Missing displayName → name migration notes');
    });
  }
}

const evaluators = { T06: lostUpdate, T08: scheduledPublishing, T15: contractMigration };

export async function evaluatePilot({ task, baseUrl, armDir }) {
  const ctx = createContext({ baseUrl: normalizeBaseUrl(baseUrl) });
  const checks = [];
  const check = async (id, name, evaluate) => {
    try {
      await evaluate();
      checks.push({ id, name, status: 'pass' });
    } catch (error) {
      checks.push({ id, name, status: 'fail', detail: error.message });
    }
  };
  try {
    await evaluators[task](ctx, check, armDir);
  } catch (error) {
    checks.push({ id: 'evaluation', name: 'Complete pilot evaluation', status: 'fail', detail: error.message });
  }
  const failed = checks.filter(({ status }) => status === 'fail').length;
  return { schemaVersion: '1.0', task, status: failed === 0 ? 'pass' : 'fail', baseUrl, passed: checks.length - failed, failed, checks };
}

export async function main(args = process.argv.slice(2)) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: {
      task: { type: 'string' }, 'base-url': { type: 'string' }, 'arm-dir': { type: 'string' }, json: { type: 'boolean' },
    } }));
    assert.ok(Object.hasOwn(evaluators, values.task), 'Invalid or missing --task');
    normalizeBaseUrl(values['base-url']);
    assert.notEqual(values['arm-dir'], '', '--arm-dir requires a path');
  } catch (error) {
    console.error(`${error.message}\n${usage}`);
    return 2;
  }
  const report = await evaluatePilot({ task: values.task, baseUrl: values['base-url'], armDir: values['arm-dir'] });
  if (values.json) console.log(JSON.stringify(report, null, 2));
  else for (const { id, name, status, detail } of report.checks) {
    console.log(`[${status.toUpperCase()}] ${id} ${name}${detail ? ` — ${detail}` : ''}`);
  }
  return report.failed === 0 ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
