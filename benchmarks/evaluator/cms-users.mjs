import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createContext, normalizeBaseUrl, resolveUsers, send } from './cms-suite.mjs';

const [url, ...extra] = process.argv.slice(2);
if (!url || extra.length) {
  console.error('Usage: node benchmarks/evaluator/cms-users.mjs BASE_URL');
  process.exit(2);
}

const checks = [];
async function check(id, request, status, code) {
  const response = await request;
  checks.push({ id, expected: status, actual: response.status, ...(code && { code: response.json?.code }) });
  assert.equal(response.status, status, id);
  if (code) assert.equal(response.json?.code, code, id);
  return response.json;
}

try {
  const credentials = resolveUsers();
  const account = { email: 'cms10-' + randomUUID() + '@example.test', password: credentials.author.password };
  const ctx = createContext({ baseUrl: normalizeBaseUrl(url), users: { ...credentials, created: account } });
  const admin = await ctx.session('admin');
  const editor = await ctx.session('editor');
  const body = { ...account, displayName: 'CMS 10 lifecycle', role: 'author' };
  await check('editor-denied', send(ctx, editor, 'POST', '/users', { body }), 403, 'FORBIDDEN');
  const created = await check('admin-creates', send(ctx, admin, 'POST', '/users', { body }), 201);
  assert.equal(created.email, account.email);
  assert.equal(created.active, true);
  await check('duplicate-email', send(ctx, admin, 'POST', '/users', { body }), 409, 'EMAIL_CONFLICT');
  const session = await ctx.session('created');
  const me = await ctx.path('me', session);
  const current = await check('new-account-session', send(ctx, session, 'GET', me), 200);
  assert.equal((current.user ?? current).id, created.id);
  const changeActive = (actor, id, active) => send(ctx, actor, 'PATCH', '/users/' + encodeURIComponent(id), { body: { active } });
  await check('self-disable-denied', changeActive(admin, admin.user.id, false), 409, 'SELF_DISABLE_FORBIDDEN');
  const disabled = await check('admin-disables', changeActive(admin, created.id, false), 200);
  assert.equal(disabled.active, false);
  await check('old-session-revoked', send(ctx, session, 'GET', me), 401, 'SESSION_REVOKED');
  const enabled = await check('admin-reactivates', changeActive(admin, created.id, true), 200);
  assert.equal(enabled.active, true);
  await check('fresh-login', send(ctx, null, 'POST', '/auth/login', { body: account }), 200);
  const secondAdmin = { ...account, email: 'cms10-admin-' + randomUUID() + '@example.test' };
  const nominated = await check('create-alternate-admin', send(ctx, admin, 'POST', '/users', {
    body: { ...body, ...secondAdmin, role: 'admin' },
  }), 201);
  const alternateCtx = createContext({ baseUrl: ctx.baseUrl, users: { ...credentials, alternate: secondAdmin } });
  const alternateAdmin = await alternateCtx.session('alternate');
  const initialUsers = await check('list-admins', send(ctx, admin, 'GET', '/users?page=1&pageSize=100'), 200);
  for (const user of initialUsers.items.filter((user) => user.active && user.role === 'admin' && user.id !== admin.user.id)) {
    await check('disable-other-admin', changeActive(admin, user.id, false), 200);
  }
  assert.ok(initialUsers.items.some((user) => user.id === nominated.id && user.active));
  await check('disabled-admin-cannot-disable-last', changeActive(alternateAdmin, admin.user.id, false), 401, 'SESSION_REVOKED');
  await check('last-admin-cannot-disable-own-account', changeActive(admin, admin.user.id, false), 409, 'SELF_DISABLE_FORBIDDEN');
  const users = await check('remaining-admin-still-operational', send(ctx, admin, 'GET', '/users?page=1&pageSize=100'), 200);
  assert.deepEqual(users.items.filter((user) => user.role === 'admin' && user.active).map(({ id }) => id), [admin.user.id]);
  await check('reactivate-alternate-admin', changeActive(admin, nominated.id, true), 200);
  const freshAlternate = await createContext({ baseUrl: ctx.baseUrl, users: { ...credentials, alternate: secondAdmin } }).session('alternate');
  const competing = await Promise.all([
    changeActive(admin, nominated.id, false),
    changeActive(freshAlternate, admin.user.id, false),
  ]);
  checks.push(...competing.map(({ status, json }, index) => ({ id: `competing-disable-${index}`, actual: status, code: json?.code })));
  const accepted = competing.findIndex(({ status }) => status === 200);
  assert.notEqual(accepted, -1);
  const denied = competing[1 - accepted];
  assert.ok(
    (denied.status === 409 && denied.json?.code === 'LAST_ADMIN_FORBIDDEN') ||
    (denied.status === 401 && denied.json?.code === 'SESSION_REVOKED'),
    'competing requests must retain exactly one active administrator',
  );
  const survivor = accepted === 0 ? admin : freshAlternate;
  const rechecked = await check('admin-list-after-race', send(ctx, survivor, 'GET', '/users?page=1&pageSize=100'), 200);
  assert.deepEqual(rechecked.items.filter((user) => user.role === 'admin' && user.active).map(({ id }) => id), [survivor.user.id]);
  if (accepted === 1) await check('restore-primary-admin', changeActive(freshAlternate, admin.user.id, true), 200);
  const activeAdmin = await createContext({ baseUrl: ctx.baseUrl, users: credentials }).session('admin');
  if (accepted === 1) await check('restore-alternate-disabled', changeActive(activeAdmin, nominated.id, false), 200);
  for (const user of initialUsers.items.filter((user) => user.active && user.role === 'admin' && user.id !== admin.user.id && user.id !== nominated.id)) {
    await check('restore-seeded-admin', changeActive(activeAdmin, user.id, true), 200);
  }
  console.log(JSON.stringify({ status: 'pass', checks }));
} catch (error) {
  console.log(JSON.stringify({ status: 'fail', checks, reason: error.message }));
  process.exitCode = 1;
}
