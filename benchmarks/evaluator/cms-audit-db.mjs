#!/usr/bin/env node
// OrangeCMS CMS-11 supplementary independent PostgreSQL read-only audit check (M4 evaluator).
//
// Verifies, from outside the application, that the audit trail the HTTP surface
// reports is backed by the rows the server actually committed:
//   - actor_id names the account that performed the mutation,
//   - target_type / target_id name the affected aggregate,
//   - request_id equals the X-Request-ID of the request that caused the mutation,
//   - article.delete keeps its audit row after the article row is gone,
//   - a rejected mutation appends no success audit row.
//
// Nothing under benchmarks/apps is imported. HTTP goes through the existing
// cms-suite transport (send/createContext) and PostgreSQL is only ever read via
// `docker exec <container> psql` with default_transaction_read_only=on.
//
// Wiring as a cms-restart.sh sub-step, inside the `if [ "$phase" = before ]` block
// right after `run qualification node ... cms-suite.mjs ...`:
//
//   run audit-db node "$root/benchmarks/evaluator/cms-audit-db.mjs" \
//     --base-url "http://127.0.0.1:$port" --container "$container" --json
//
// $root, $port and $container already exist in that script, and the default
// --db-user ocf / --db-name cms match the container cms-restart.sh starts. The
// audit timestamp column (timestamp on arm B, occurred_at on arm E) is detected
// from information_schema, so the same invocation serves both arms.

import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { createContext, normalizeBaseUrl, resolveUsers, send, UsageError } from './cms-suite.mjs';

export { UsageError };

const REPORT_SCHEMA_VERSION = '1.0';
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_DB_USER = 'ocf';
const DEFAULT_DB_NAME = 'cms';
const DEFAULT_DOCKER = 'docker';
// Server-side read-only enforcement for every psql session we start.
const READ_ONLY_CONNECTION_OPTIONS = '-c default_transaction_read_only=on';
const TIMESTAMP_COLUMNS = ['timestamp', 'occurred_at'];
const IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,200}$/;

export const USAGE = `Usage: node benchmarks/evaluator/cms-audit-db.mjs --base-url <url> --container <name> [options]

Runs the CMS-11 supplementary read-only PostgreSQL audit check against a running
server plus the PostgreSQL container that backs it.

Options:
  --base-url <url>            Server origin at or above /api/v1 (required, or CMS_BASE_URL)
  --container <name>          Docker container running PostgreSQL (required, or CMS_DB_CONTAINER)
  --db-user <user>            PostgreSQL role for psql (default ${DEFAULT_DB_USER} / CMS_DB_USER)
  --db-name <name>            PostgreSQL database for psql (default ${DEFAULT_DB_NAME} / CMS_DB_NAME)
  --timestamp-column <name>   Audit timestamp column: timestamp or occurred_at
                              (default: auto-detected from information_schema)
  --docker <path>             Docker client binary (default ${DEFAULT_DOCKER} / CMS_DOCKER)
  --json                      Suppress the human-readable progress lines on stderr
  --timeout-ms <ms>           Per-request timeout in milliseconds (default ${DEFAULT_TIMEOUT_MS})
  --help                      Show this message

Credentials are the cms-suite defaults and the same CMS_* environment variables.

Wiring in benchmarks/evaluator/cms-restart.sh (before-phase block):
  run audit-db node "$root/benchmarks/evaluator/cms-audit-db.mjs" \\
    --base-url "http://127.0.0.1:$port" --container "$container" --json

Every database statement runs as a single SELECT through
  ${DEFAULT_DOCKER} exec -e PGOPTIONS='${READ_ONLY_CONNECTION_OPTIONS}' <container> psql -X -v ON_ERROR_STOP=1 -U <user> -d <db> -Atq -c <sql>
and the SQL is additionally rejected unless it is one read-only SELECT/WITH statement.`;

export function parseArgs(argv, env = process.env) {
  const options = {
    baseUrl: env.CMS_BASE_URL || null,
    container: env.CMS_DB_CONTAINER || null,
    dbUser: env.CMS_DB_USER || DEFAULT_DB_USER,
    dbName: env.CMS_DB_NAME || DEFAULT_DB_NAME,
    timestampColumn: env.CMS_AUDIT_TIMESTAMP_COLUMN || null,
    docker: env.CMS_DOCKER || DEFAULT_DOCKER,
    json: false,
    timeoutMs: Number(env.CMS_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS),
    help: false,
  };
  const valueArgs = {
    '--base-url': 'baseUrl',
    '--container': 'container',
    '--db-user': 'dbUser',
    '--db-name': 'dbName',
    '--timestamp-column': 'timestampColumn',
    '--docker': 'docker',
    '--timeout-ms': 'timeoutMs',
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') {
      options.json = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (Object.hasOwn(valueArgs, arg)) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} requires a value`);
      index += 1;
      options[valueArgs[arg]] = arg === '--timeout-ms' ? Number(value) : value;
    } else {
      const match = Object.keys(valueArgs).find((name) => arg.startsWith(`${name}=`));
      if (!match) throw new UsageError(`unknown argument: ${arg}`);
      const value = arg.slice(match.length + 1);
      if (value === '') throw new UsageError(`${match} requires a value`);
      options[valueArgs[match]] = match === '--timeout-ms' ? Number(value) : value;
    }
  }
  if (options.help) return options;
  if (!options.baseUrl) throw new UsageError('missing --base-url <url>');
  if (!options.container) throw new UsageError('missing --container <name>');
  for (const [flag, value] of [['--container', options.container], ['--db-user', options.dbUser], ['--db-name', options.dbName]]) {
    if (!IDENTIFIER_RE.test(value)) throw new UsageError(`invalid ${flag}: ${value}`);
  }
  if (options.timestampColumn !== null && !TIMESTAMP_COLUMNS.includes(options.timestampColumn)) {
    throw new UsageError(`--timestamp-column must be one of ${TIMESTAMP_COLUMNS.join('|')}: ${options.timestampColumn}`);
  }
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new UsageError(`invalid timeout: ${options.timeoutMs}`);
  }
  options.baseUrl = normalizeBaseUrl(options.baseUrl);
  return options;
}

// ------------------------------------------------------------ psql layer ----

const WRITE_KEYWORD_RE = /\b(insert|update|delete|merge|truncate|alter|drop|create|grant|revoke|copy|vacuum|analyze|refresh|call|do|comment|reindex|cluster|lock|prepare|execute|listen|notify|set|reset)\b/i;

export function stripLiterals(sql) {
  return sql.replace(/'([^']|'')*'/g, "''");
}

export function assertReadOnlySql(sql) {
  if (typeof sql !== 'string' || sql.trim() === '') throw new Error('read-only guard: empty SQL statement');
  const trimmed = sql.trim();
  if (!/^(select|with)\b/i.test(trimmed)) throw new Error(`read-only guard: statement must start with SELECT or WITH, got "${trimmed.slice(0, 40)}"`);
  if (trimmed.includes(';')) throw new Error('read-only guard: exactly one statement per query is allowed');
  // Enum values such as 'article.create' are literals, not statements; strip them
  // before scanning for write keywords.
  const write = stripLiterals(trimmed).match(WRITE_KEYWORD_RE);
  if (write) throw new Error(`read-only guard: statement contains a write keyword "${write[1]}"`);
  return trimmed;
}

export function sqlLiteral(value) {
  if (typeof value !== 'string') throw new Error(`sqlLiteral: expected a string, got ${typeof value}`);
  return `'${value.replaceAll("'", "''")}'`;
}

export function sqlUuid(value, label = 'uuid') {
  if (typeof value !== 'string' || !UUID_RE.test(value)) throw new Error(`sqlUuid: invalid ${label}: ${String(value)}`);
  return sqlLiteral(value);
}

export function sqlRequestId(value, label = 'request id') {
  if (typeof value !== 'string' || !REQUEST_ID_RE.test(value)) throw new Error(`sqlRequestId: invalid ${label}: ${String(value)}`);
  return sqlLiteral(value);
}

export function resolveTimestampColumn(found) {
  const list = Array.isArray(found) ? found : [];
  const picked = TIMESTAMP_COLUMNS.find((column) => list.includes(column));
  if (!picked) {
    throw new Error(`audit_events has neither timestamp nor occurred_at (saw: ${list.join(', ') || 'none'})`);
  }
  return picked;
}

export function psqlArgv({ container, user = DEFAULT_DB_USER, database = DEFAULT_DB_NAME, sql }) {
  assertReadOnlySql(sql);
  return [
    'exec',
    '-e',
    `PGOPTIONS=${READ_ONLY_CONNECTION_OPTIONS}`,
    container,
    'psql',
    '-X',
    '-v',
    'ON_ERROR_STOP=1',
    '-U',
    user,
    '-d',
    database,
    '-Atq',
    '-c',
    sql,
  ];
}

function defaultExecFile(file, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || '').trim() || error.message;
        reject(new Error(`read-only psql query failed: ${detail}`));
        return;
      }
      resolve(stdout);
    });
  });
}

export function parseJsonLines(stdout) {
  return String(stdout)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        throw new Error(`psql returned a non-JSON row: ${line.slice(0, 120)}`);
      }
    });
}

export function createDbQuery({
  container,
  user = DEFAULT_DB_USER,
  database = DEFAULT_DB_NAME,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  docker = DEFAULT_DOCKER,
  exec = defaultExecFile,
} = {}) {
  for (const [label, value] of [['container', container], ['user', user], ['database', database]]) {
    if (typeof value !== 'string' || !IDENTIFIER_RE.test(value)) throw new Error(`invalid postgres ${label}: ${String(value)}`);
  }
  return async function query(sql) {
    const argv = psqlArgv({ container, user, database, sql });
    return parseJsonLines(await exec(docker, argv, timeoutMs));
  };
}

export function createDbReader(query, options = {}) {
  const reader = { timestampColumn: options.timestampColumn ?? null };

  reader.detectTimestampColumn = async () => {
    if (reader.timestampColumn) return reader.timestampColumn;
    const rows = await query(
      `SELECT jsonb_build_object('column_name', column_name)::text FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'audit_events'
         AND column_name IN ('timestamp', 'occurred_at')`,
    );
    reader.timestampColumn = resolveTimestampColumn(rows.map((row) => row.column_name));
    return reader.timestampColumn;
  };

  reader.eventsForTarget = async (targetId) => {
    const column = await reader.detectTimestampColumn();
    return query(
      `SELECT jsonb_build_object(
         'id', id, 'actor_id', actor_id, 'action', action, 'target_type', target_type,
         'target_id', target_id, 'request_id', request_id, 'details', details)::text
       FROM audit_events WHERE target_id = ${sqlUuid(targetId, 'target id')}::uuid
       ORDER BY ${column} ASC, id ASC`,
    );
  };

  reader.countForTargetAction = async (targetId, action) => {
    const rows = await query(
      `SELECT jsonb_build_object('count', count(*)::int)::text FROM audit_events
       WHERE target_id = ${sqlUuid(targetId, 'target id')}::uuid AND action = ${sqlLiteral(action)}`,
    );
    return rows[0]?.count ?? 0;
  };

  reader.countTotal = async () => {
    const rows = await query(`SELECT jsonb_build_object('count', count(*)::int)::text FROM audit_events`);
    return rows[0]?.count ?? 0;
  };

  reader.countArticle = async (articleId) => {
    const rows = await query(
      `SELECT jsonb_build_object('count', count(*)::int)::text FROM articles WHERE id = ${sqlUuid(articleId, 'article id')}::uuid`,
    );
    return rows[0]?.count ?? 0;
  };

  return reader;
}

// --------------------------------------------------------- HTTP fixtures ----

const PATHS = {
  categories: '/categories',
  articles: '/articles',
  article: (id) => `/articles/${encodeURIComponent(id)}`,
  transition: (id) => `/articles/${encodeURIComponent(id)}/transition`,
};

export function createSuiteApi(ctx) {
  let sequence = 0;
  let category = null;
  const tag = () => `audit-db-${ctx.runId}-${(sequence += 1)}`;

  const api = {
    async ensureCategory() {
      if (category) return category;
      const slug = `audit-db-cat-${ctx.runId}`;
      const res = await send(ctx, await ctx.session('editor'), 'POST', PATHS.categories, {
        body: { name: `Audit DB ${ctx.runId}`, slug },
      });
      category = { res, body: res.json };
      return category;
    },
    async createCategory() {
      const slug = tag();
      const res = await send(ctx, await ctx.session('editor'), 'POST', PATHS.categories, {
        body: { name: `Audit DB ${slug}`, slug },
      });
      return { res, body: res.json };
    },
    async createDraft(role = 'author') {
      const slug = tag();
      const parent = await api.ensureCategory();
      const res = await send(ctx, await ctx.session(role), 'POST', PATHS.articles, {
        body: {
          title: `Audit DB ${slug}`,
          slug,
          body: `Audit DB body ${slug}`,
          categoryId: parent.body?.id,
          tags: ['audit-db'],
        },
      });
      return { res, body: res.json };
    },
    async updateDraft(article, role = 'author') {
      const res = await send(ctx, await ctx.session(role), 'PUT', PATHS.article(article.id), {
        body: {
          title: `${article.title} v2`,
          slug: article.slug,
          body: article.body,
          categoryId: article.categoryId,
          tags: article.tags,
        },
        headers: { 'if-match': `"${article.version}"` },
      });
      return { res, body: res.json };
    },
    async transition(article, action, role) {
      const res = await send(ctx, await ctx.session(role), 'POST', PATHS.transition(article.id), {
        body: { action },
        headers: { 'if-match': `"${article.version}"` },
      });
      return { res, body: res.json };
    },
    async deleteArticle(article, role = 'author') {
      const res = await send(ctx, await ctx.session(role), 'DELETE', PATHS.article(article.id), {
        headers: { 'if-match': `"${article.version}"` },
      });
      return { res, body: res.json };
    },
  };
  return api;
}

// ------------------------------------------------------------- recorder -----

export function createRecorder() {
  const issues = [];
  const notes = [];
  const rec = {
    ok(condition, message) {
      if (!condition) issues.push(message);
      return Boolean(condition);
    },
    eq(actual, expected, label) {
      const same = JSON.stringify(actual) === JSON.stringify(expected);
      return rec.ok(same, `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    },
    note(message) {
      notes.push(message);
    },
    result(error) {
      if (error) {
        const detail = issues.length > 0 ? `${error} | ${issues.join(' | ')}` : error;
        return { status: 'fail', detail };
      }
      if (issues.length > 0) return { status: 'fail', detail: issues.join(' | ') };
      if (notes.length > 0) return { status: 'pass', detail: notes.join(' | ') };
      return { status: 'pass' };
    },
  };
  return rec;
}

export function describeResponse(res) {
  const body = res.json !== undefined ? JSON.stringify(res.json).slice(0, 200) : String(res.text ?? '').slice(0, 200);
  return `${res.method ?? ''} ${res.path ?? ''} -> ${res.status} ${body}`.trim();
}

// Verifies that exactly one audit row for action+target exists and that its
// actor, target type and request id are exactly the expected ones.
export function expectEvent(rec, rows, expected) {
  const label = expected.label;
  if (!Array.isArray(rows)) {
    rec.ok(false, `${label}: expected audit rows, got ${typeof rows}`);
    return null;
  }
  const matching = rows.filter((row) => row.action === expected.action && row.target_id === expected.targetId);
  if (matching.length !== 1) {
    rec.ok(false, `${label}: expected exactly one ${expected.action} audit row for ${expected.targetId}, got ${matching.length}`);
    return null;
  }
  const event = matching[0];
  rec.eq(event.actor_id, expected.actorId, `${label}: actor_id`);
  rec.eq(event.target_type, expected.targetType, `${label}: target_type`);
  rec.eq(event.target_id, expected.targetId, `${label}: target_id`);
  rec.ok(typeof event.request_id === 'string' && event.request_id.length > 0, `${label}: request_id must be a non-empty string`);
  if (expected.requestId !== undefined) {
    rec.eq(event.request_id, expected.requestId, `${label}: request_id must equal the request's X-Request-ID`);
  }
  return event;
}

// ---------------------------------------------------------------- checks ----

const AUDIT_DB_CHECKS = [];

function auditDbCheck(id, name, run) {
  AUDIT_DB_CHECKS.push({ id, name, run });
}

function actorOf(session) {
  const id = session?.user?.id;
  return typeof id === 'string' ? id : null;
}

auditDbCheck('AUDIT-DB.01', 'category.create audit row matches actor, target and X-Request-ID', async ({ ctx, api, db, rec }) => {
  const editor = await ctx.session('editor');
  const created = await api.createCategory();
  if (!rec.ok(created.res.status === 201 && typeof created.body?.id === 'string', `create category: expected 201 with an id, got ${describeResponse(created.res)}`)) return;
  const rows = await db.eventsForTarget(created.body.id);
  expectEvent(rec, rows, {
    action: 'category.create',
    targetType: 'category',
    targetId: created.body.id,
    actorId: actorOf(editor),
    requestId: created.res.requestId,
    label: 'category.create',
  });
});

auditDbCheck('AUDIT-DB.02', 'article.create audit row matches the calling author and X-Request-ID', async ({ ctx, api, db, rec }) => {
  const author = await ctx.session('author');
  const created = await api.createDraft();
  if (!rec.ok(created.res.status === 201 && typeof created.body?.id === 'string', `create draft: expected 201 with an id, got ${describeResponse(created.res)}`)) return;
  const rows = await db.eventsForTarget(created.body.id);
  expectEvent(rec, rows, {
    action: 'article.create',
    targetType: 'article',
    targetId: created.body.id,
    actorId: actorOf(author),
    requestId: created.res.requestId,
    label: 'article.create',
  });
});

auditDbCheck('AUDIT-DB.03', 'article.update audit row is attributed to the account that sent the update', async ({ ctx, api, db, rec }) => {
  const author = await ctx.session('author');
  const created = await api.createDraft();
  if (!rec.ok(created.res.status === 201 && typeof created.body?.id === 'string', `create draft: expected 201 with an id, got ${describeResponse(created.res)}`)) return;
  const updated = await api.updateDraft(created.body);
  if (!rec.ok(updated.res.status === 200 && updated.body?.version === created.body.version + 1, `update draft: expected 200 with the next version, got ${describeResponse(updated.res)}`)) return;
  const rows = await db.eventsForTarget(created.body.id);
  expectEvent(rec, rows, {
    action: 'article.update',
    targetType: 'article',
    targetId: created.body.id,
    actorId: actorOf(author),
    requestId: updated.res.requestId,
    label: 'article.update',
  });
  rec.ok(updated.res.requestId !== created.res.requestId, 'create and update must carry distinct X-Request-ID values');
});

auditDbCheck('AUDIT-DB.04', 'submit and approve audit rows name the acting account, not the article author', async ({ ctx, api, db, rec }) => {
  const author = await ctx.session('author');
  const editor = await ctx.session('editor');
  const authorId = actorOf(author);
  const editorId = actorOf(editor);
  rec.ok(typeof authorId === 'string' && typeof editorId === 'string' && authorId !== editorId, 'seed must provide distinct author and editor accounts');
  const created = await api.createDraft();
  if (!rec.ok(created.res.status === 201 && typeof created.body?.id === 'string', `create draft: expected 201 with an id, got ${describeResponse(created.res)}`)) return;
  const submitted = await api.transition(created.body, 'submit', 'author');
  if (!rec.ok(submitted.res.status === 200 && submitted.body?.status === 'in_review', `submit draft: expected 200 in_review, got ${describeResponse(submitted.res)}`)) return;
  const approved = await api.transition(submitted.body, 'approve', 'editor');
  if (!rec.ok(approved.res.status === 200 && approved.body?.status === 'published', `approve draft: expected 200 published, got ${describeResponse(approved.res)}`)) return;
  const rows = await db.eventsForTarget(created.body.id);
  expectEvent(rec, rows, {
    action: 'article.submit',
    targetType: 'article',
    targetId: created.body.id,
    actorId: authorId,
    requestId: submitted.res.requestId,
    label: 'article.submit',
  });
  expectEvent(rec, rows, {
    action: 'article.approve',
    targetType: 'article',
    targetId: created.body.id,
    actorId: editorId,
    requestId: approved.res.requestId,
    label: 'article.approve',
  });
});

auditDbCheck('AUDIT-DB.05', 'deleting an article removes the row but keeps its audit trail', async ({ ctx, api, db, rec }) => {
  const author = await ctx.session('author');
  const created = await api.createDraft();
  if (!rec.ok(created.res.status === 201 && typeof created.body?.id === 'string', `create draft: expected 201 with an id, got ${describeResponse(created.res)}`)) return;
  const deleted = await api.deleteArticle(created.body);
  if (!rec.ok(deleted.res.status === 204, `delete draft: expected 204, got ${describeResponse(deleted.res)}`)) return;
  rec.eq(await db.countArticle(created.body.id), 0, 'deleted article must be gone from the articles table');
  const rows = await db.eventsForTarget(created.body.id);
  expectEvent(rec, rows, {
    action: 'article.delete',
    targetType: 'article',
    targetId: created.body.id,
    actorId: actorOf(author),
    requestId: deleted.res.requestId,
    label: 'article.delete',
  });
  expectEvent(rec, rows, {
    action: 'article.create',
    targetType: 'article',
    targetId: created.body.id,
    actorId: actorOf(author),
    requestId: created.res.requestId,
    label: 'article.create (trail retained after delete)',
  });
});

auditDbCheck('AUDIT-DB.06', 'a rejected mutation appends no success audit row', async ({ ctx, api, db, rec }) => {
  const created = await api.createDraft();
  if (!rec.ok(created.res.status === 201 && typeof created.body?.id === 'string', `create draft: expected 201 with an id, got ${describeResponse(created.res)}`)) return;
  const submitted = await api.transition(created.body, 'submit', 'author');
  if (!rec.ok(submitted.res.status === 200 && submitted.body?.status === 'in_review', `submit draft: expected 200 in_review, got ${describeResponse(submitted.res)}`)) return;
  const before = await db.countTotal();
  const rejected = await api.transition(submitted.body, 'approve', 'author');
  if (!rec.ok(rejected.res.status === 403, `author approve: expected 403, got ${describeResponse(rejected.res)}`)) return;
  rec.eq(await db.countTotal(), before, 'a rejected mutation must not append an audit row');
  rec.eq(await db.countForTargetAction(created.body.id, 'article.approve'), 0, 'a rejected approve must leave no article.approve audit row');
});

// --------------------------------------------------------------- runner ----

export async function runAuditDbAudit({ ctx, db, api = createSuiteApi(ctx) }) {
  const results = [];
  for (const definition of AUDIT_DB_CHECKS) {
    const rec = createRecorder();
    let failure = null;
    try {
      await definition.run({ ctx, api, db, rec });
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    const outcome = rec.result(failure);
    results.push({ id: definition.id, name: definition.name, status: outcome.status, ...(outcome.detail ? { detail: outcome.detail } : {}) });
  }
  const failed = results.filter((result) => result.status === 'fail').length;
  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    status: failed === 0 ? 'pass' : 'fail',
    baseUrl: ctx.baseUrl,
    database: db.database ?? null,
    timestampColumn: db.timestampColumn ?? null,
    passed: results.length - failed,
    failed,
    checks: results,
  };
}

function writeHumanReport(report, stream) {
  for (const entry of report.checks) {
    stream.write(`[${entry.status === 'pass' ? 'PASS' : 'FAIL'}] ${entry.id} ${entry.name}${entry.detail ? ` -- ${entry.detail}` : ''}\n`);
  }
  stream.write(`${report.status === 'pass' ? 'PASS' : 'FAIL'} ${report.passed} passed, ${report.failed} failed against ${report.baseUrl} (audit_events.${report.timestampColumn ?? 'timestamp'})\n`);
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  let options;
  try {
    options = parseArgs(argv, env);
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`${error.message}\n\n${USAGE}\n`);
      return 2;
    }
    throw error;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const ctx = createContext({ baseUrl: options.baseUrl, timeoutMs: options.timeoutMs, users: resolveUsers(env) });
  const query = createDbQuery({
    container: options.container,
    user: options.dbUser,
    database: options.dbName,
    timeoutMs: options.timeoutMs,
    docker: options.docker,
  });
  const db = createDbReader(query, { timestampColumn: options.timestampColumn });
  db.database = options.dbName;
  try {
    await db.detectTimestampColumn();
  } catch (error) {
    process.stderr.write(`audit db unreachable: ${error instanceof Error ? error.message : error}\n`);
    return 2;
  }
  const report = await runAuditDbAudit({ ctx, db });
  if (!options.json) writeHumanReport(report, process.stderr);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return report.status === 'pass' ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      process.stderr.write(`${error?.stack ?? error}\n`);
      process.exitCode = 2;
    });
}
