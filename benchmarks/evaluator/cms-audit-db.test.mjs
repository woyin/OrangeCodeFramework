#!/usr/bin/env node
// Unit tests for cms-audit-db.mjs: argument parsing, the read-only psql guard,
// SQL builders, the psql argv shape, and the audit verification logic driven by
// an in-memory fake server. No PostgreSQL, docker or running CMS is required.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  UsageError,
  assertReadOnlySql,
  createDbQuery,
  createDbReader,
  createRecorder,
  expectEvent,
  parseArgs,
  parseJsonLines,
  psqlArgv,
  resolveTimestampColumn,
  runAuditDbAudit,
  sqlLiteral,
  sqlRequestId,
  sqlUuid,
} from './cms-audit-db.mjs';

const CONTAINER = '3f2a1b0c9d8e';

// --------------------------------------------------------------- parseArgs --

test('parseArgs reads every flag and applies the cms-restart.sh defaults', () => {
  const options = parseArgs(
    ['--base-url', 'http://127.0.0.1:41000', '--container', CONTAINER, '--json', '--timeout-ms', '2500'],
    {},
  );
  assert.equal(options.baseUrl, 'http://127.0.0.1:41000/api/v1');
  assert.equal(options.container, CONTAINER);
  assert.equal(options.dbUser, 'ocf');
  assert.equal(options.dbName, 'cms');
  assert.equal(options.docker, 'docker');
  assert.equal(options.timestampColumn, null);
  assert.equal(options.timeoutMs, 2500);
  assert.equal(options.json, true);
  assert.equal(options.help, false);
});

test('parseArgs accepts --name=value and environment fallbacks', () => {
  const options = parseArgs(['--base-url=http://127.0.0.1:3000/api/v1', `--container=${CONTAINER}`], {
    CMS_DB_USER: 'other',
    CMS_DB_NAME: 'otherdb',
    CMS_AUDIT_TIMESTAMP_COLUMN: 'occurred_at',
    CMS_TIMEOUT_MS: '9000',
  });
  assert.equal(options.dbUser, 'other');
  assert.equal(options.dbName, 'otherdb');
  assert.equal(options.timestampColumn, 'occurred_at');
  assert.equal(options.timeoutMs, 9000);
});

test('parseArgs rejects missing container, unknown flags and bad column names', () => {
  assert.throws(() => parseArgs(['--base-url', 'http://127.0.0.1:3000'], {}), UsageError);
  assert.throws(() => parseArgs(['--container', CONTAINER], {}), /missing --base-url/);
  assert.throws(() => parseArgs(['--base-url', 'http://x', '--container', CONTAINER, '--nope'], {}), /unknown argument/);
  assert.throws(
    () => parseArgs(['--base-url', 'http://x', '--container', CONTAINER, '--timestamp-column', 'created_at'], {}),
    /timestamp-column/,
  );
  assert.throws(
    () => parseArgs(['--base-url', 'http://x', '--container', 'bad container;'], {}),
    /invalid --container/,
  );
});

test('parseArgs returns help without requiring inputs', () => {
  assert.equal(parseArgs(['--help'], {}).help, true);
});

// ------------------------------------------------------- read-only guards ---

test('assertReadOnlySql accepts single SELECT and WITH statements', () => {
  assert.equal(
    assertReadOnlySql("SELECT jsonb_build_object('count', count(*)::int)::text FROM audit_events"),
    "SELECT jsonb_build_object('count', count(*)::int)::text FROM audit_events",
  );
  assert.match(assertReadOnlySql('WITH x AS (SELECT 1) SELECT count(*)::int FROM x'), /^WITH/);
});

test('assertReadOnlySql rejects writes, stacked statements and non-SELECT statements', () => {
  assert.throws(() => assertReadOnlySql('DELETE FROM audit_events'), /must start with SELECT or WITH/);
  assert.throws(() => assertReadOnlySql('SELECT 1; DROP TABLE audit_events'), /exactly one statement/);
  assert.throws(() => assertReadOnlySql('  '), /empty SQL/);
  // Enum values are literals, not statements: 'article.delete' must not trip the guard.
  assert.match(assertReadOnlySql("SELECT jsonb_build_object('count', count(*)::int)::text FROM audit_events WHERE action = 'article.delete'"), /article\.delete/);
  assert.throws(() => assertReadOnlySql("SELECT 1; DELETE FROM audit_events"), /exactly one statement/);
  assert.throws(() => assertReadOnlySql('UPDATE articles SET title = 1'), /must start with SELECT/);
});

test('sqlLiteral, sqlUuid and sqlRequestId quote and validate values', () => {
  assert.equal(sqlLiteral("a'b"), "'a''b'");
  assert.equal(sqlUuid('11111111-1111-4111-8111-111111111111'), "'11111111-1111-4111-8111-111111111111'");
  assert.throws(() => sqlUuid("1'; DROP TABLE audit_events --"), /invalid uuid/);
  assert.equal(sqlRequestId('req-1234'), "'req-1234'");
  assert.throws(() => sqlRequestId("req'1"), /invalid request id/);
});

// --------------------------------------------------------------- psql argv --

test('psqlArgv goes through docker exec with a read-only server session', () => {
  const argv = psqlArgv({ container: CONTAINER, user: 'ocf', database: 'cms', sql: 'SELECT 1' });
  assert.equal(argv[0], 'exec');
  assert.equal(argv[1], '-e');
  assert.equal(argv[2], 'PGOPTIONS=-c default_transaction_read_only=on');
  assert.equal(argv[3], CONTAINER);
  assert.equal(argv[4], 'psql');
  assert.ok(argv.includes('-X'));
  assert.ok(argv.includes('-Atq'));
  assert.deepEqual(argv.slice(argv.indexOf('-U'), argv.indexOf('-U') + 2), ['-U', 'ocf']);
  assert.deepEqual(argv.slice(argv.indexOf('-d'), argv.indexOf('-d') + 2), ['-d', 'cms']);
  assert.equal(argv[argv.length - 1], 'SELECT 1');
  assert.deepEqual(argv.slice(-2, -1), ['-c']);
  assert.throws(() => psqlArgv({ container: CONTAINER, sql: 'DELETE FROM articles' }), /must start with SELECT/);
});

test('createDbQuery rejects writes before invoking docker and parses JSON lines', async () => {
  const calls = [];
  const query = createDbQuery({
    container: CONTAINER,
    timeoutMs: 1234,
    exec: async (file, args, timeoutMs) => {
      calls.push({ file, args, timeoutMs });
      return '{"count":2}\n{"count":3}\n';
    },
  });
  assert.deepEqual(await query("SELECT jsonb_build_object('count', 1)::text"), [{ count: 2 }, { count: 3 }]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'docker');
  assert.equal(calls[0].timeoutMs, 1234);
  await assert.rejects(query('TRUNCATE audit_events'), /must start with SELECT/);
  assert.equal(calls.length, 1, 'a rejected statement must never reach docker');
});

test('parseJsonLines tolerates blank lines and rejects non-JSON output', () => {
  assert.deepEqual(parseJsonLines('{"a":1}\n\n'), [{ a: 1 }]);
  assert.throws(() => parseJsonLines('psql: error: connection refused'), /non-JSON row/);
});

// ---------------------------------------------------------------- db reader --

test('resolveTimestampColumn handles both arms and fails loudly otherwise', () => {
  assert.equal(resolveTimestampColumn(['timestamp']), 'timestamp');
  assert.equal(resolveTimestampColumn(['occurred_at']), 'occurred_at');
  assert.throws(() => resolveTimestampColumn([]), /neither timestamp nor occurred_at/);
});

test('createDbReader detects the timestamp column once and scopes every query', async () => {
  const seen = [];
  const tables = {
    'informationschema': [{ column_name: 'occurred_at' }],
    count: [{ count: 7 }],
    articles: [{ count: 0 }],
  };
  const query = async (sql) => {
    seen.push(sql.replaceAll(/\s+/g, ' '));
    if (sql.includes('information_schema')) return tables.informationschema;
    if (sql.includes('FROM articles')) return tables.articles;
    return tables.count;
  };
  const db = createDbReader(query);
  assert.equal(await db.detectTimestampColumn(), 'occurred_at');
  assert.equal(await db.detectTimestampColumn(), 'occurred_at');
  assert.equal(seen.filter((sql) => sql.includes('information_schema')).length, 1, 'detection must be memoized');
  assert.equal(await db.countTotal(), 7);
  assert.equal(await db.countForTargetAction('11111111-1111-4111-8111-111111111111', 'article.delete'), 7);
  assert.equal(await db.countArticle('11111111-1111-4111-8111-111111111111'), 0);
  const scoped = seen.filter((sql) => sql.includes('FROM audit_events'));
  assert.ok(scoped.every((sql) => sql.includes('ORDER BY occurred_at') || sql.includes('action =') || sql.includes('count(*)::int')), seen.join('\n'));
});

test('createDbReader refuses to interpolate non-uuid identifiers', async () => {
  const db = createDbReader(async () => [], { timestampColumn: 'timestamp' });
  await assert.rejects(db.eventsForTarget("x' OR 1=1 --"), /invalid target id/);
});

// --------------------------------------------------------------- expectEvent --

function rowsFixture() {
  return [
    {
      id: 'a',
      actor_id: '11111111-1111-4111-8111-111111111111',
      action: 'article.create',
      target_type: 'article',
      target_id: '22222222-2222-4222-8222-222222222222',
      request_id: 'req-1',
      details: {},
    },
  ];
}

const EXPECTED = {
  action: 'article.create',
  targetType: 'article',
  targetId: '22222222-2222-4222-8222-222222222222',
  actorId: '11111111-1111-4111-8111-111111111111',
  requestId: 'req-1',
  label: 'article.create',
};

test('expectEvent passes on an exact actor/target/request id match', () => {
  const rec = createRecorder();
  expectEvent(rec, rowsFixture(), EXPECTED);
  assert.deepEqual(rec.result(null), { status: 'pass' });
});

test('expectEvent fails on a foreign actor, foreign request id, duplicate or missing rows', () => {
  const wrongActor = rowsFixture();
  wrongActor[0].actor_id = '33333333-3333-4333-8333-333333333333';
  const actorRec = createRecorder();
  expectEvent(actorRec, wrongActor, EXPECTED);
  assert.match(actorRec.result(null).detail, /actor_id/);

  const wrongRequest = rowsFixture();
  wrongRequest[0].request_id = 'req-other';
  const requestRec = createRecorder();
  expectEvent(requestRec, wrongRequest, EXPECTED);
  assert.match(requestRec.result(null).detail, /X-Request-ID/);

  const duplicateRec = createRecorder();
  expectEvent(duplicateRec, [...rowsFixture(), ...rowsFixture()], EXPECTED);
  assert.match(duplicateRec.result(null).detail, /exactly one/);

  const missingRec = createRecorder();
  expectEvent(missingRec, [], EXPECTED);
  assert.match(missingRec.result(null).detail, /exactly one/);

  const emptyRequestRec = createRecorder();
  const emptyRequest = rowsFixture();
  emptyRequest[0].request_id = '';
  expectEvent(emptyRequestRec, emptyRequest, EXPECTED);
  assert.match(emptyRequestRec.result(null).detail, /request_id must be a non-empty string/);
});

// --------------------------------------------------------- end-to-end fake --

const AUTHOR_ID = '11111111-1111-4111-8111-111111111111';
const EDITOR_ID = '22222222-2222-4222-8222-222222222222';

function createHive(options = {}) {
  const { recordRejected = false, keepArticleOnDelete = false, staleRequestId = false } = options;
  const events = [];
  const articles = new Map();
  let idSequence = 0;
  let requestSequence = 0;
  const nextId = () => `33333333-3333-4333-8333-${String((idSequence += 1)).padStart(12, '0')}`;
  const nextRequestId = () => `req-${(requestSequence += 1)}`;
  const actorFor = (role) => (role === 'editor' ? EDITOR_ID : AUTHOR_ID);
  const record = (actorId, action, targetType, targetId, requestId) => {
    events.push({
      id: nextId(),
      actor_id: actorId,
      action,
      target_type: targetType,
      target_id: targetId,
      request_id: staleRequestId ? 'req-stale' : requestId,
      details: {},
    });
  };

  const api = {
    async createCategory() {
      const id = nextId();
      const requestId = nextRequestId();
      record(EDITOR_ID, 'category.create', 'category', id, requestId);
      return { res: { status: 201, requestId }, body: { id, name: 'fake category', slug: 'fake-cat' } };
    },
    async createDraft() {
      const id = nextId();
      const requestId = nextRequestId();
      const body = {
        id,
        title: `fake ${id}`,
        slug: `fake-${idSequence}`,
        body: 'fake body',
        categoryId: '44444444-4444-4444-8444-444444444444',
        tags: ['audit-db'],
        version: 1,
        status: 'draft',
      };
      articles.set(id, body);
      record(AUTHOR_ID, 'article.create', 'article', id, requestId);
      return { res: { status: 201, requestId }, body };
    },
    async updateDraft(article) {
      const requestId = nextRequestId();
      const updated = { ...article, title: `${article.title} v2`, version: article.version + 1 };
      articles.set(article.id, updated);
      record(AUTHOR_ID, 'article.update', 'article', article.id, requestId);
      return { res: { status: 200, requestId }, body: updated };
    },
    async transition(article, action, role) {
      const requestId = nextRequestId();
      if (action === 'approve' && role === 'author') {
        if (recordRejected) record(AUTHOR_ID, 'article.approve', 'article', article.id, requestId);
        return { res: { status: 403, requestId }, body: {} };
      }
      const next = {
        ...article,
        version: article.version + 1,
        status: action === 'submit' ? 'in_review' : 'published',
      };
      articles.set(article.id, next);
      record(actorFor(role), `article.${action}`, 'article', article.id, requestId);
      return { res: { status: 200, requestId }, body: next };
    },
    async deleteArticle(article) {
      const requestId = nextRequestId();
      if (!keepArticleOnDelete) articles.delete(article.id);
      record(AUTHOR_ID, 'article.delete', 'article', article.id, requestId);
      return { res: { status: 204, requestId }, body: null };
    },
  };

  const db = {
    database: 'cms',
    timestampColumn: 'timestamp',
    async detectTimestampColumn() {
      return this.timestampColumn;
    },
    async eventsForTarget(targetId) {
      return events.filter((event) => event.target_id === targetId).map((event) => ({ ...event }));
    },
    async countForTargetAction(targetId, action) {
      return events.filter((event) => event.target_id === targetId && event.action === action).length;
    },
    async countTotal() {
      return events.length;
    },
    async countArticle(articleId) {
      return articles.has(articleId) ? 1 : 0;
    },
  };

  const ctx = {
    baseUrl: 'http://127.0.0.1:1/api/v1',
    runId: 'fake',
    async session(role) {
      return { user: { id: actorFor(role) }, role };
    },
  };

  return { api, db, ctx, events };
}

test('runAuditDbAudit passes when audit rows mirror actor, target and request id', async () => {
  const hive = createHive();
  const report = await runAuditDbAudit(hive);
  const failed = report.checks.filter((check) => check.status === 'fail');
  assert.deepEqual(failed, [], JSON.stringify(failed, null, 2));
  assert.equal(report.status, 'pass');
  assert.equal(report.passed, 6);
  assert.equal(report.failed, 0);
  assert.equal(report.timestampColumn, 'timestamp');
  assert.equal(report.database, 'cms');
  assert.ok(report.checks.every((check) => check.id.startsWith('AUDIT-DB.')));
});

test('runAuditDbAudit fails when a rejected mutation still writes a success audit row', async () => {
  const hive = createHive({ recordRejected: true });
  const report = await runAuditDbAudit(hive);
  assert.equal(report.status, 'fail');
  const check = report.checks.find((entry) => entry.id === 'AUDIT-DB.06');
  assert.equal(check.status, 'fail');
  assert.match(check.detail, /rejected mutation must not append an audit row|no article\.approve audit row/);
});

test('runAuditDbAudit fails when the deleted article row survives', async () => {
  const hive = createHive({ keepArticleOnDelete: true });
  const report = await runAuditDbAudit(hive);
  assert.equal(report.status, 'fail');
  const check = report.checks.find((entry) => entry.id === 'AUDIT-DB.05');
  assert.match(check.detail, /deleted article must be gone/);
});

test('runAuditDbAudit fails when the audit request id differs from X-Request-ID', async () => {
  const hive = createHive({ staleRequestId: true });
  const report = await runAuditDbAudit(hive);
  assert.equal(report.status, 'fail');
  const check = report.checks.find((entry) => entry.id === 'AUDIT-DB.02');
  assert.equal(check.status, 'fail');
  assert.match(check.detail, /X-Request-ID/);
});
