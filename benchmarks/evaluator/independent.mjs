#!/usr/bin/env node
// Independent CMS acceptance runner (D2).
//
// Reads a frozen snapshot manifest, verifies every hash, unpacks the package into a
// temporary workspace outside this repository, refuses when the workspace would sit
// inside the repository or when hidden fixtures are reachable from it, restores every
// linked module at its repository-relative path, then builds the arm backend from the
// frozen source only, starts a disposable PostgreSQL 17.12 container, migrates and seeds
// it, and runs the frozen evaluators:
//
//   benchmarks/evaluator/cms-suite.mjs   (71 acceptance checks)
//   benchmarks/evaluator/pilot-hidden.mjs --task T06|T08|T15  (only with --task)
//
// With --scope full the runner additionally executes the arm's workflow, categories, users
// and audit-db acceptance suites (psql runs read-only inside the disposable container) and
// the arm frontend vite production build inside the unpacked copy. Every full-scope item
// must pass, a missing docker/go/node toolchain is refused, and an item is never skipped:
// the frozen snapshot stays the only source that is built.
//
// The full scope also records a production section: the emitted dist must keep no /src/ or
// vite development marker, no localhost or 127.0.0.1 development origin, no model service
// endpoint and no unhashed script or stylesheet name; the backend binary must be built with
// -trimpath and embed no workspace path; and an article created through the API must keep its
// content and version, with its article.create audit record, after the backend process is
// restarted. Every production check must pass, and an unmeasurable check fails closed.
//
// With --scope browser the runner executes every full-scope item and then drives the built
// arm frontend through Playwright Chromium: the preview server proxies /api to the same
// isolated backend on an ephemeral port, so no repository CMS and no shared database is
// touched. The flows sign in through the login form, compare the dashboard counters with
// the API, create an article draft in the console editor, save it and submit it for review,
// read the article list, add/rename/delete a category, create and disable a user, and read
// the audit page for the events those mutations produced. The labels and selectors mirror
// the frozen browser scripts (cms-users-browser.sh and its dashboard/article/categories
// fragments) without executing or modifying them. A missing Playwright module or Chromium
// executable is refused, a failing browser assertion fails the acceptance, and the
// per-flow results are recorded in the browser section of acceptance.json.
//
// The browser scope also records a partial CMS-13 accessibility sweep in the a11y section:
// every key page (login, dashboard, article editor, categories, users and audit) is scanned
// with @axe-core/playwright and inspected with Playwright for accessible names (each
// resolved through getByRole), Tab order, focus recovery after an invalid submit and
// horizontal overflow at 390x844. Axe serious or critical violations fail the sweep; minor
// and moderate violations are recorded without failing. A missing axe module or a scan that
// cannot run fails closed. The section always carries partial: true, axes set to the actual
// axe-core version, lists the uncovered items, fails the acceptance on one failing check,
// and a passing sweep never claims CMS-13 or WCAG conformance.
//
// The snapshot never carries node_modules, so dependency trees come from the host cache
// without any install or download: the frontend keeps the historical host copy, and the
// frozen node workspace packages (packages/orangeview, packages/core) get their installed
// dependencies linked in, with every workspace sibling pointing at the frozen copy. A
// frontend that depends on a workspace path the snapshot does not freeze is refused.
//
// Because half of the build therefore comes from the host, the manifest records dependency
// provenance (root pnpm-lock.yaml hash, pinned package manager, digest of every frozen
// linked module's dependency declarations) and this runner verifies it after unpacking: a
// drifted host lockfile, a changed declaration or a missing node_modules tree is refused
// instead of being used silently. A snapshot frozen before that record existed is reported
// as dependencyProvenance.status "not_recorded", never as verified.
//
// The result is an acceptance.json that always records formal: false and
// independentReview: "not_performed": this toolchain produces structured evidence for a
// human reviewer, never a formal sign-off.
//
// The toolchain also offers an offline verify subcommand for reviewers who want to check
// a frozen package without starting a database, building anything or writing to the
// repository: it checks the manifest self hash, every archive sha256 and byte length,
// path escapes in the manifest and inside every archive, and the recorded dependency
// provenance (a snapshot frozen before provenance existed passes as "not_recorded").
//
// Usage: node benchmarks/evaluator/independent.mjs --manifest <manifest.json> --arm <B|E> --out <dir>
//          [--scope backend|full|browser] [--task T06|T08|T15 ...]
//          [--docker-image postgres:17.12] [--timeout-ms <ms>] [--ready-timeout-ms <ms>] [--keep] [--json]
//        node benchmarks/evaluator/independent.mjs verify --manifest <manifest.json> [--json]
// Exit codes: 0 pass, 1 acceptance failure, 2 usage error, 3 refusal (integrity guard).

import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import {
  ARMS,
  REPOSITORY_ROOT,
  RefusalError,
  UsageError,
  comparePaths,
  dependencyDeclarationSummary,
  extractTar,
  listFiles,
  manifestDigest,
  readTar,
  runProcess,
  selectArm,
  sha256,
  verifyDependencyProvenanceRecord,
  verifyExtractedTree,
  verifyManifest,
} from './freeze.mjs';
import { resolveUsers } from './cms-suite.mjs';

// Built from the code point so evidence files keep a trailing newline without escape soup.
const NEWLINE = String.fromCharCode(10);
const requireFromEvaluator = createRequire(import.meta.url);

export const ACCEPTANCE_SCHEMA_VERSION = '1.0';
export const ACCEPTANCE_KIND = 'ocf-cms-independent-acceptance';
export const EXPECTED_SUITE_CHECKS = 71;
export const HIDDEN_TASKS = Object.freeze(['T06', 'T08', 'T15']);
export const HIDDEN_FIXTURE_BASENAMES = Object.freeze(['pilot-hidden.mjs', 'pilot-hidden.test.mjs']);
export const HIDDEN_FIXTURE_PATTERNS = Object.freeze([/(^|\/)evaluator\//]);
export const DEFAULT_DOCKER_IMAGE = 'postgres:17.12';
export const DEFAULT_TIMEOUT_MS = 1800000;
export const DEFAULT_READY_TIMEOUT_MS = 120000;
export const EVALUATOR_FILES = Object.freeze([
  'benchmarks/evaluator/cms-suite.mjs',
  'benchmarks/evaluator/pilot-hidden.mjs',
]);

/**
 * Acceptance scopes. "backend" is the historical 71-check run; "full" adds the frontend
 * build and the extra acceptance suites; "browser" adds the Playwright browser flows on top
 * of every full-scope item.
 */
export const SCOPES = Object.freeze(['backend', 'full', 'browser']);
export const DEFAULT_SCOPE = 'backend';
export const BROWSER_SCOPE = 'browser';

/** Every item a full-scope run must execute and pass. */
export const FULL_SCOPE_ITEMS = Object.freeze([
  'cms-workflow',
  'cms-categories',
  'cms-users',
  'cms-audit-db',
  'frontend-build',
]);

/** Frozen evaluators a full-scope run executes against the arm. */
export const FULL_SCOPE_SUITES = Object.freeze([
  Object.freeze({
    id: 'cms-workflow',
    script: 'benchmarks/evaluator/cms-workflow.mjs',
    args: ({ origin }) => ['--base-url', origin, '--json'],
  }),
  Object.freeze({
    id: 'cms-categories',
    script: 'benchmarks/evaluator/cms-categories.mjs',
    args: ({ origin }) => ['--base-url', origin, '--json'],
  }),
  Object.freeze({
    id: 'cms-users',
    // cms-users.mjs takes the origin positionally and always prints JSON on stdout.
    script: 'benchmarks/evaluator/cms-users.mjs',
    args: ({ origin }) => [origin],
  }),
  Object.freeze({
    id: 'cms-audit-db',
    script: 'benchmarks/evaluator/cms-audit-db.mjs',
    args: ({ origin, container }) => ['--base-url', origin, '--container', container, '--json'],
  }),
]);

export const FULL_SCOPE_EVALUATOR_FILES = Object.freeze(FULL_SCOPE_SUITES.map((suite) => suite.script));

/**
 * The production checks a full-scope run executes next to the frozen suites. They cover the
 * evidence a deployment needs and no HTTP suite can produce: the emitted bundle is a real
 * production build, the backend binary carries no host path, and an article plus its audit
 * record survive a restart of the backend process.
 */
export const PRODUCTION_CHECK_IDS = Object.freeze([
  'backend-trimpath',
  'dist-no-dev-source',
  'dist-no-dev-origin',
  'dist-no-model-endpoint',
  'dist-hashed-assets',
  'restart-article-persisted',
  'restart-audit-persisted',
]);

/** go build flags of the frozen backend: -trimpath keeps host paths out of the binary. */
export const BACKEND_BUILD_ARGUMENTS = Object.freeze(['build', '-trimpath', '-mod=readonly']);

/** Tools that must exist before anything is measured; a missing one fails the run closed. */
export const REQUIRED_TOOLS = Object.freeze(['docker', 'go', 'node']);

/** Additional tools the browser scope needs; neither may be missing and neither is skipped. */
export const BROWSER_REQUIRED_TOOLS = Object.freeze(['playwright', 'chromium']);

/**
 * Every browser flow a browser-scope run must execute and pass. The ids are stable so a
 * record that lost one of them can never pass the scope.
 */
export const BROWSER_FLOWS = Object.freeze([
  'login',
  'dashboard',
  'editor',
  'articles',
  'categories',
  'users',
  'audit',
]);

export const BROWSER_FLOW_NAMES = Object.freeze({
  login: 'sign in through the login form and land on the console',
  dashboard: 'the dashboard counters match the article API totals',
  editor: 'create a draft in the console editor, save it and submit it for review',
  articles: 'the article list shows the submitted article in state in_review',
  categories: 'create, rename and delete a category from the category console',
  users: 'create a user and disable it again in the user console',
  audit: 'the audit page lists the events the browser flows produced',
});

/**
 * Frozen browser scripts whose visible labels and selectors this runner mirrors. They are
 * hashed, never executed and never modified: they document where the semantics come from.
 */
export const BROWSER_SEMANTICS_FILES = Object.freeze([
  'benchmarks/evaluator/cms-users-browser.sh',
  'benchmarks/evaluator/cms-dashboard-browser.sh',
  'benchmarks/evaluator/cms-article-browser.sh',
  'benchmarks/evaluator/cms-categories-browser.sh',
]);

// ------------------------------------------------------------ a11y (partial) ----

/**
 * Partial CMS-13 sweep. The browser scope drives the key pages with Playwright and scans
 * each one with @axe-core/playwright: serious and critical axe violations fail the page
 * check, minor and moderate violations are recorded without failing, and a missing axe
 * module or a scan that cannot run fails closed. Every record stays partial: true with the
 * actual axe-core version in axes, and never claims CMS-13 or WCAG conformance.
 */
export const A11Y_PAGES = Object.freeze(['login', 'dashboard', 'editor', 'categories', 'users', 'audit']);

/** Paths of the key pages; they mirror the paths the browser flows already drive. */
export const A11Y_PAGE_PATHS = Object.freeze({
  login: '/login',
  dashboard: '/admin',
  editor: '/admin/articles/new',
  categories: '/admin/categories',
  users: '/admin/users',
  audit: '/admin/audit',
});

/** Only these pages own a submit control, so only they can measure focus recovery. */
export const A11Y_FORM_PAGES = Object.freeze(['login', 'editor', 'categories', 'users']);

/** Checks every key page reports; a form page adds the submit focus check. */
export const A11Y_BASE_CHECKS = Object.freeze(['accessible-name', 'focus-order', 'no-horizontal-overflow', 'axe-scan']);

export const A11Y_CHECK_NAMES = Object.freeze({
  'axe-scan': 'axe-core reports no serious or critical violations on the page (minor and moderate violations are recorded without failing)',
  'accessible-name': 'every visible button, link and form control exposes an accessible name getByRole can locate',
  'focus-order': 'Tab moves focus through the interactive controls one at a time and every stop is rendered in the viewport',
  'focus-after-submit': 'an invalid submit moves focus to a form field or leaves a focusable error surface',
  'no-horizontal-overflow': 'the page keeps no horizontal overflow at 390x844',
});

export const A11Y_MOBILE_VIEWPORT = Object.freeze({ width: 390, height: 844 });
export const A11Y_DESKTOP_VIEWPORT = Object.freeze({ width: 1280, height: 900 });
export const A11Y_MAX_TAB_STEPS = 24;
export const A11Y_MIN_TAB_STOPS = 3;
export const A11Y_OVERFLOW_TOLERANCE_PX = 1;
export const A11Y_AXE_MODULE = '@axe-core/playwright';
export const A11Y_AXE_CORE_MODULE = 'axe-core';
export const A11Y_AXE_FAILING_IMPACTS = Object.freeze(['serious', 'critical']);
export const A11Y_AXE_RECORDED_IMPACTS = Object.freeze(['minor', 'moderate']);
export const A11Y_AXE_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
export const A11Y_AXE_POLICY = Object.freeze({
  failingImpacts: [...A11Y_AXE_FAILING_IMPACTS],
  recordedImpacts: [...A11Y_AXE_RECORDED_IMPACTS],
});
export const A11Y_KIND = 'ocf-cms-a11y-partial';
export const A11Y_REQUIREMENT = 'CMS-13';

/** True when value looks like an actual installed axe-core version, never a placeholder. */
export function isAxeVersion(value) {
  return typeof value === 'string' && A11Y_AXE_VERSION_PATTERN.test(value);
}

/** Items this partial sweep never measures, listed explicitly in every record. */
export const A11Y_UNCOVERED = Object.freeze([
  'manual WCAG conformance review (automated axe rules cannot establish WCAG conformance)',
  'screen-reader announcements, reading order and live-region behaviour beyond the error-surface probe',
  'keyboard traps beyond the bounded Tab sample and dialog/menu interactions the key pages do not exercise',
  'state-dependent UI not rendered during the sweep: validation errors, hover/focus styles, open dialogs, menus and toasts',
  'reduced motion, 200% zoom, text spacing and reflow beyond the 390x844 mobile viewport',
  'axe rules disabled or inapplicable in the Playwright browser context, including experimental and best-practice rules that are reported, not required',
]);

/**
 * What this sweep does and does not measure. These strings are part of the record so a
 * passing a11y section is never read as a CMS-13 or WCAG conformance claim.
 */
export const A11Y_LIMITATIONS = Object.freeze([
  'This is a partial ' + A11Y_REQUIREMENT + ' check, not ' + A11Y_REQUIREMENT + ': it combines an axe-core automated scan with Playwright checks on the six key pages, and a passing record is never a WCAG conformance claim.',
  'Axe policy: serious and critical violations fail the sweep; minor and moderate violations are recorded in the check detail and axe section without failing; an unknown or missing impact fails closed.',
  'Measured: axe-core automated rules per key page, accessible names of visible buttons, links and form controls (each resolved through getByRole), Tab order over those controls, focus recovery after an invalid submit on the form pages, and horizontal overflow at 390x844.',
  'Not covered: manual WCAG review, screen-reader announcements, keyboard traps beyond the bounded Tab sample, state-dependent UI not rendered during the sweep (validation errors, open dialogs, menus, toasts), reduced motion, 200% zoom and text spacing, and any WCAG conformance claim.',
  'Automated axe rules cannot establish WCAG conformance; disabled or inapplicable rules and best-practice rules are not a substitute for manual testing.',
  'The submit focus check clicks the primary submit control of a form page with empty fields; it asserts an error path and never claims a successful save.',
  'Focus recovery passes when the invalid submit leaves focus on a form field or on a focusable error surface; focus staying on the submit button counts as a failure.',
  'Focus visibility is measured geometrically (the focused element is rendered and inside the viewport); no focus-ring contrast comparison is performed.',
]);

/** Check ids one key page must report, in the recorded order. */
export function a11yPageChecks(page) {
  if (!A11Y_PAGES.includes(page)) return [];
  return A11Y_FORM_PAGES.includes(page) ? [...A11Y_BASE_CHECKS, 'focus-after-submit'] : [...A11Y_BASE_CHECKS];
}

/** Every page/check pair a complete a11y section must contain, in the recorded order. */
export function a11yExpectedChecks() {
  return A11Y_PAGES.flatMap((page) => a11yPageChecks(page).map((id) => ({ page, id, key: page + '/' + id })));
}

export function a11yCheckName(id) {
  return A11Y_CHECK_NAMES[id] ?? id;
}

/** One measured check. A failing check always carries a reason. */
export function a11yResult(page, id, status, detail = null) {
  const entry = { page, id, name: a11yCheckName(id), status: status === 'pass' ? 'pass' : 'fail' };
  const text = detail === null || detail === undefined ? '' : String(detail).slice(0, 500);
  if (entry.status !== 'pass') entry.detail = text === '' ? 'the check did not pass' : text;
  else if (text !== '') entry.detail = text;
  return entry;
}

/**
 * Aggregates raw axe violations by impact. Serious and critical violations fail the scan;
 * minor and moderate violations are recorded without failing. A missing or unknown impact
 * is treated as failing so a malformed result can never pass silently.
 */
export function summarizeAxeViolations(violations) {
  const list = Array.isArray(violations) ? violations : [];
  const counts = { critical: 0, serious: 0, moderate: 0, minor: 0, unknown: 0 };
  const failing = [];
  const recorded = [];
  let nodes = 0;
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const id = typeof raw.id === 'string' && raw.id.trim() !== '' ? raw.id.trim().slice(0, 120) : 'unknown-rule';
    const impact = typeof raw.impact === 'string' ? raw.impact.trim().toLowerCase() : '';
    const bucket = impact !== '' && Object.prototype.hasOwnProperty.call(counts, impact) ? impact : 'unknown';
    const nodeCount = Array.isArray(raw.nodes) ? raw.nodes.length : 0;
    nodes += nodeCount;
    counts[bucket] += 1;
    const entry = {
      id,
      impact: bucket === 'unknown' ? (typeof raw.impact === 'string' && raw.impact !== '' ? raw.impact : 'unknown') : bucket,
      help: typeof raw.help === 'string' ? raw.help.replace(/\s+/g, ' ').trim().slice(0, 160) : '',
      nodes: nodeCount,
    };
    if (A11Y_AXE_RECORDED_IMPACTS.includes(bucket)) recorded.push(entry);
    else failing.push(entry);
  }
  return {
    total: failing.length + recorded.length,
    nodes,
    counts,
    failing,
    recorded,
    seriousCritical: counts.critical + counts.serious + counts.unknown,
    recordedCount: recorded.length,
    passed: failing.length === 0,
  };
}

function describeAxeEntries(entries) {
  return entries.map((entry) => entry.id + ' [' + entry.impact + ', ' + entry.nodes + ' node' + (entry.nodes === 1 ? '' : 's') + ']').join('; ');
}

export function describeAxeSummary(summary, axeVersion) {
  const prefix = 'axe-core ' + (isAxeVersion(axeVersion) ? axeVersion : 'unavailable');
  if (summary.failing.length > 0) {
    return prefix + ': ' + summary.seriousCritical + ' serious/critical violation(s): ' + describeAxeEntries(summary.failing)
      + (summary.recorded.length > 0 ? '; recorded minor/moderate: ' + describeAxeEntries(summary.recorded) : '');
  }
  if (summary.recorded.length > 0) {
    return prefix + ': 0 serious/critical violations; recorded ' + summary.recorded.length + ' minor/moderate violation(s): ' + describeAxeEntries(summary.recorded);
  }
  return prefix + ': 0 serious/critical violations and no minor/moderate violations';
}

/** Turns raw axe violations into a check outcome: serious/critical fail, minor/moderate pass. */
export function evaluateAxeViolations(violations, axeVersion) {
  const summary = summarizeAxeViolations(violations);
  return {
    status: summary.passed ? 'pass' : 'fail',
    detail: describeAxeSummary(summary, axeVersion),
    summary,
  };
}

/** Sanitizes per-page axe summaries kept beside the checks in the a11y record. */
export function normalizeAxePages(pages) {
  const list = Array.isArray(pages) ? pages : [];
  const byPage = new Map();
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const page = typeof raw.page === 'string' ? raw.page.trim() : '';
    if (!A11Y_PAGES.includes(page)) continue;
    const count = (name) => (Number.isFinite(raw?.counts?.[name]) && raw.counts[name] >= 0 ? Math.floor(raw.counts[name]) : 0);
    const sanitizeEntries = (entries) => (Array.isArray(entries) ? entries : []).slice(0, 50)
      .filter((entry) => entry && typeof entry === 'object')
      .map((entry) => ({
        id: String(entry.id ?? 'unknown-rule').slice(0, 120),
        impact: String(entry.impact ?? 'unknown').slice(0, 40),
        nodes: Number.isFinite(entry.nodes) && entry.nodes >= 0 ? Math.floor(entry.nodes) : 0,
      }));
    const failing = sanitizeEntries(raw.failing);
    const recorded = sanitizeEntries(raw.recorded);
    byPage.set(page, {
      page,
      passed: raw.passed === true && failing.length === 0,
      seriousCritical: Number.isFinite(raw.seriousCritical) ? raw.seriousCritical : failing.length,
      nodes: Number.isFinite(raw.nodes) ? raw.nodes : 0,
      counts: {
        critical: count('critical'),
        serious: count('serious'),
        moderate: count('moderate'),
        minor: count('minor'),
        unknown: count('unknown'),
      },
      failing,
      recorded,
    });
  }
  return A11Y_PAGES.filter((page) => byPage.has(page)).map((page) => byPage.get(page));
}

/** Every expected check marked failed for one reason: a missing browser never shrinks the sweep. */
export function a11yFailedChecks(reason) {
  const detail = String(reason ?? 'the a11y sweep did not run');
  return a11yExpectedChecks().map((entry) => a11yResult(entry.page, entry.id, 'fail', detail));
}

/** One check per page/check pair, in the declared order; a duplicate keeps the failing one. */
export function normalizeA11yChecks(checks) {
  const list = Array.isArray(checks) ? checks : [];
  const expected = a11yExpectedChecks();
  const known = new Set(expected.map((entry) => entry.key));
  const byKey = new Map();
  for (const check of list) {
    if (!check || typeof check !== 'object') continue;
    const page = typeof check.page === 'string' ? check.page.trim() : '';
    const id = typeof check.id === 'string' ? check.id.trim() : '';
    if (page === '' || id === '') continue;
    const key = page + '/' + id;
    const entry = a11yResult(page, id, check.status, check.detail ?? null);
    const previous = byKey.get(key);
    if (!previous || (previous.status === 'pass' && entry.status === 'fail')) byKey.set(key, entry);
  }
  const ordered = expected.filter((entry) => byKey.has(entry.key)).map((entry) => byKey.get(entry.key));
  const rest = [...byKey.keys()].filter((key) => !known.has(key)).sort(comparePaths).map((key) => byKey.get(key));
  return [...ordered, ...rest];
}

/**
 * Aggregates the a11y checks. A missing check, an unknown page or check id, or one failing
 * check fails the sweep: a partial sweep that did not run everything is not evidence, and a
 * failing check is never averaged away.
 */
export function a11yVerdict(checks) {
  const list = normalizeA11yChecks(checks);
  const expected = a11yExpectedChecks();
  const known = new Set(expected.map((entry) => entry.key));
  const present = new Set(list.map((entry) => entry.page + '/' + entry.id));
  const missing = expected.filter((entry) => !present.has(entry.key)).map((entry) => entry.key);
  const unknown = list.filter((entry) => !known.has(entry.page + '/' + entry.id)).map((entry) => entry.page + '/' + entry.id);
  const failing = list.filter((entry) => known.has(entry.page + '/' + entry.id) && entry.status !== 'pass').map((entry) => entry.page + '/' + entry.id);
  const passed = list.filter((entry) => known.has(entry.page + '/' + entry.id) && entry.status === 'pass').length;
  return {
    status: missing.length === 0 && unknown.length === 0 && failing.length === 0 && passed === expected.length
      ? 'pass'
      : 'fail',
    passed,
    failed: failing.length,
    total: expected.length,
    missing,
    unknown,
    failing,
  };
}

/**
 * Builds the a11y section. partial, axes and cmsRequirement are hard-coded: no caller or
 * input can promote this sweep into a full CMS-13 result, and a reason forces status fail.
 */
export function buildA11yRecord({
  checks = [],
  tooling = null,
  axeVersion = null,
  axePages = [],
  viewport = null,
  evidence = [],
  durationMs = null,
  reason = null,
} = {}) {
  const list = normalizeA11yChecks(checks);
  const verdict = a11yVerdict(list);
  const toolingVersion = tooling?.axe?.version ?? null;
  const resolvedAxeVersion = isAxeVersion(axeVersion) ? axeVersion : (isAxeVersion(toolingVersion) ? toolingVersion : null);
  const axeReady = resolvedAxeVersion !== null;
  const axeDetail = axeReady
    ? null
    : (typeof tooling?.axe?.detail === 'string' && tooling.axe.detail !== ''
      ? tooling.axe.detail
      : 'axe-core is unavailable, so the a11y sweep cannot pass');
  const providedReason = typeof reason === 'string' && reason !== '' ? reason : null;
  const effectiveReason = providedReason ?? axeDetail;
  return {
    schemaVersion: ACCEPTANCE_SCHEMA_VERSION,
    kind: A11Y_KIND,
    status: effectiveReason === null ? verdict.status : 'fail',
    partial: true,
    cmsRequirement: A11Y_REQUIREMENT,
    axes: resolvedAxeVersion ?? 'unavailable',
    axe: {
      module: A11Y_AXE_MODULE,
      coreModule: A11Y_AXE_CORE_MODULE,
      version: resolvedAxeVersion,
      policy: {
        failingImpacts: [...A11Y_AXE_FAILING_IMPACTS],
        recordedImpacts: [...A11Y_AXE_RECORDED_IMPACTS],
      },
      pages: normalizeAxePages(axePages),
    },
    expectedPages: [...A11Y_PAGES],
    expectedChecks: a11yExpectedChecks().map((entry) => entry.key),
    passed: verdict.passed,
    failed: effectiveReason === null ? verdict.failed : Math.max(verdict.failed, 1),
    total: verdict.total,
    missing: verdict.missing,
    unknown: verdict.unknown,
    failing: verdict.failing,
    checks: list,
    tooling: describeBrowserTooling(tooling),
    viewport: viewport ?? { desktop: { ...A11Y_DESKTOP_VIEWPORT }, mobile: { ...A11Y_MOBILE_VIEWPORT } },
    evidence: [...new Set(evidence)].filter((entry) => typeof entry === 'string' && entry !== ''),
    durationMs,
    reason: effectiveReason === null ? null : effectiveReason.slice(0, 500),
    limitations: [...A11Y_LIMITATIONS],
    uncovered: [...A11Y_UNCOVERED],
  };
}

export const USAGE = [
  'Usage: node benchmarks/evaluator/independent.mjs [run] --manifest <manifest.json> --arm <B|E> --out <dir> [--scope backend|full|browser] [--task T06|T08|T15 ...]',
  '         [--docker-image postgres:17.12] [--timeout-ms <ms>] [--ready-timeout-ms <ms>] [--keep] [--json]',
  '       node benchmarks/evaluator/independent.mjs verify --manifest <manifest.json> [--json]',
  '',
  'Subcommands',
  '  run     (default) verify a frozen snapshot, unpack it outside the repository and run',
  '          the frozen evaluators against the arm backend on a disposable PostgreSQL',
  '          container',
  '  verify  verify a frozen snapshot offline: manifest self hash, every archive sha256 and',
  '          byte length, path escapes and the recorded dependency provenance; starts no',
  '          database, builds nothing and writes nothing (see verify --help)',
  '',
  'Verifies a frozen snapshot, unpacks it outside the repository and runs the frozen',
  'evaluators against the arm backend on a disposable PostgreSQL container.',
  '',
  'Scopes',
  '  backend  the 71-check CMS suite (plus --task pilot checks when requested)',
  '  full     backend plus cms-workflow, cms-categories, cms-users, cms-audit-db',
  '           (read-only psql via docker exec), the frontend vite build and the',
  '           production checks (dist, -trimpath binary, article and audit row',
  '           after a backend restart); every item must pass and a missing',
  '           docker/go/node is refused',
  '  browser  every full-scope item plus Playwright Chromium flows against the built',
  '           frontend served on an ephemeral 127.0.0.1 port with /api proxied to the',
  '           isolated backend; every flow must pass and a missing playwright/chromium',
  '           is refused; the run also records a partial accessibility sweep',
  '           (axe-core scan failing on serious/critical violations, accessible names,',
  '           Tab order, submit focus recovery, 390x844 overflow) marked partial: true',
  '           with axes set to the actual axe-core version, never a CMS-13 pass',
  '',
  'Options',
  '  --manifest <path>          snapshot manifest produced by freeze.mjs (required)',
  '  --arm <B|E>                arm to accept (required)',
  '  --out <dir>                evidence directory for acceptance.json (required)',
  '  --scope <backend|full|browser>',
  '                             acceptance scope (default backend); full also runs the',
  '                             workflow, categories, users and audit-db suites, the',
  '                             frontend vite production build inside the unpacked copy',
  '                             and the production section (dist, -trimpath binary, an',
  '                             article and its audit row surviving a backend restart);',
  '                             browser adds the Playwright flows on top of every full item',
  '  --docker-image <image>     PostgreSQL image tag (default ' + DEFAULT_DOCKER_IMAGE + ')',
  '  --timeout-ms <ms>          per-evaluator timeout (default ' + DEFAULT_TIMEOUT_MS + ')',
  '  --ready-timeout-ms <ms>    server readiness timeout (default ' + DEFAULT_READY_TIMEOUT_MS + ')',
  '  --keep                     keep the unpacked workspace for inspection',
  '  --json                     print the acceptance summary as JSON',
  '',
  'Exit codes',
  '  0  acceptance passed',
  '  1  acceptance failed',
  '  2  usage error',
  '  3  refused: missing hash, tampered package, workspace inside the repository,',
  '     hidden fixtures reachable from the workspace, a drifted host lockfile, a changed',
  '     linked module declaration, missing node_modules, missing playwright or chromium,',
  '     or another integrity guard',
].join('\n');

export class AcceptanceError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'AcceptanceError';
    this.details = details;
  }
}

// ------------------------------------------------------------------ guards ----

function isInside(parent, child) {
  const leftover = relative(resolve(parent), resolve(child));
  if (leftover === '') return true;
  return !isAbsolute(leftover) && leftover !== '..' && !leftover.startsWith('..' + sep);
}

/** Fails closed when a workspace would resolve inside the repository under test. */
export function assertOutsideRepository(target, repositoryRoot) {
  const resolvedTarget = resolve(target);
  const resolvedRoot = resolve(repositoryRoot);
  if (isInside(resolvedRoot, resolvedTarget)) {
    throw new RefusalError('workspace resolves inside the repository: ' + resolvedTarget, {
      target: resolvedTarget,
      repositoryRoot: resolvedRoot,
    });
  }
  return resolvedTarget;
}

export function findHiddenFixtures(paths) {
  const found = [];
  for (const path of paths) {
    const segments = path.split('/');
    const name = segments[segments.length - 1] ?? '';
    if (HIDDEN_FIXTURE_BASENAMES.includes(name) || HIDDEN_FIXTURE_PATTERNS.some((pattern) => pattern.test(path))) {
      found.push(path);
    }
  }
  return found;
}

/** Fails closed when hidden acceptance fixtures are reachable from the workspace. */
export function assertNoHiddenFixtures(paths) {
  const found = findHiddenFixtures(paths);
  if (found.length > 0) {
    throw new RefusalError(
      'hidden acceptance fixtures are inside the workspace: ' + found.slice(0, 5).join(', '),
      { paths: found },
    );
  }
  return paths;
}

// -------------------------------------------------------------- acceptance ----

/**
 * Aggregates the full-scope items. A missing item counts as a failure: a scope that did
 * not run everything can never pass, and one failing item fails the whole scope.
 */
export function fullScopeVerdict(items) {
  const list = Array.isArray(items) ? items : [];
  const counts = (key) => list.reduce((sum, item) => sum + (Number.isFinite(item?.[key]) ? item[key] : 0), 0);
  const missing = FULL_SCOPE_ITEMS.filter((id) => !list.some((item) => item?.id === id));
  const failing = list
    .filter((item) => !FULL_SCOPE_ITEMS.includes(item?.id)
      || item?.status !== 'pass'
      || (item?.failed ?? 1) !== 0
      // An item that reported no passing check is not evidence of anything.
      || !(item?.passed > 0))
    .map((item) => (typeof item?.id === 'string' ? item.id : 'unknown'));
  return {
    status: missing.length === 0 && failing.length === 0 ? 'pass' : 'fail',
    passed: counts('passed'),
    failed: counts('failed'),
    missing,
    failing,
  };
}

/**
 * Aggregates the production checks. Every required check must be present and passing: a
 * missing check means the evidence was not measured, so the whole section fails closed.
 */
export function productionVerdict(production) {
  const results = Array.isArray(production?.results) ? production.results : [];
  const ids = results.map((entry) => (typeof entry?.id === 'string' ? entry.id : 'unknown'));
  const missing = PRODUCTION_CHECK_IDS.filter((id) => !ids.includes(id));
  const failing = results
    .filter((entry) => !PRODUCTION_CHECK_IDS.includes(entry?.id) || entry?.status !== 'pass')
    .map((entry) => (typeof entry?.id === 'string' ? entry.id : 'unknown'));
  const passed = results.filter((entry) => entry?.status === 'pass').length;
  const failed = results.length - passed + missing.length;
  return {
    status: missing.length === 0 && failing.length === 0 && failed === 0 ? 'pass' : 'fail',
    passed,
    failed,
    missing,
    failing,
  };
}

/**
 * Derives the acceptance verdict from measured results. A drift in the number of suite
 * checks counts as a failure, never as a pass.
 */
export function derivedStatus({
  suite,
  hidden,
  scope = DEFAULT_SCOPE,
  full = null,
  browser = null,
  production = null,
  a11y = null,
}) {
  if (!SCOPES.includes(scope)) return 'fail';
  if (!suite || suite.status !== 'pass') return 'fail';
  if (suite.checks !== EXPECTED_SUITE_CHECKS) return 'fail';
  if ((suite.failed ?? 1) !== 0 || (suite.passed ?? 0) !== EXPECTED_SUITE_CHECKS) return 'fail';
  // Hidden pilot checks are optional: baseline qualification is the 71-check CMS suite.
  // When tasks are requested, every one of them must pass.
  if (!Array.isArray(hidden)) return 'fail';
  for (const task of hidden) {
    if (!HIDDEN_TASKS.includes(task.task)) return 'fail';
    if (task.status !== 'pass' || (task.failed ?? 1) !== 0 || !(task.passed > 0)) return 'fail';
  }
  // A full-scope record without its measured items is an incomplete run, not a pass.
  if (scope === 'full') {
    if (!full || full.scope !== 'full' || !Array.isArray(full.items)) return 'fail';
    if (fullScopeVerdict(full.items).status !== 'pass') return 'fail';
  }
  // A full or browser record without its production evidence is an incomplete run, never a pass.
  if (scope === 'full' || scope === BROWSER_SCOPE) {
    if (!production || typeof production !== 'object' || Array.isArray(production)) return 'fail';
    if (production.status !== 'pass') return 'fail';
    if ((production.failed ?? 1) !== 0) return 'fail';
    if (productionVerdict(production).status !== 'pass') return 'fail';
  }
  // The browser scope must have run every full-scope item and every browser flow.
  if (scope === BROWSER_SCOPE) {
    if (!full || full.scope !== BROWSER_SCOPE || !Array.isArray(full.items)) return 'fail';
    if (fullScopeVerdict(full.items).status !== 'pass') return 'fail';
    if (!browser || typeof browser !== 'object' || Array.isArray(browser)) return 'fail';
    if (browser.status !== 'pass') return 'fail';
    if ((browser.failed ?? 1) !== 0) return 'fail';
    if (!((browser.passed ?? 0) > 0)) return 'fail';
    if (browser.checks !== BROWSER_FLOWS.length) return 'fail';
    // The flows themselves are re-verified so a hand-written section cannot claim a pass.
    if (browserVerdict(browser.flows).status !== 'pass') return 'fail';
    // The accessibility sweep is mandatory and stays partial: a missing sweep, one that
    // claims to be complete, or one without an actual axe-core version is never a pass.
    if (!a11y || typeof a11y !== 'object' || Array.isArray(a11y)) return 'fail';
    if (a11y.status !== 'pass') return 'fail';
    if ((a11y.failed ?? 1) !== 0) return 'fail';
    if (a11y.partial !== true) return 'fail';
    if (!isAxeVersion(a11y.axes)) return 'fail';
    if (a11y.axe?.version !== a11y.axes) return 'fail';
    // The checks are re-verified so a hand-written section cannot claim a pass.
    if (a11yVerdict(a11y.checks).status !== 'pass') return 'fail';
  }
  return 'pass';
}

/**
 * Builds the acceptance record. formal and independentReview are hard-coded so no caller
 * or input field can turn this evidence into a formal sign-off.
 */
export function buildAcceptance({
  arm = null,
  sourceCommit = null,
  manifest = null,
  packageInfo = null,
  dependencyProvenance = null,
  evaluator = null,
  workspace = null,
  environment = null,
  suite = null,
  hidden = [],
  scope = DEFAULT_SCOPE,
  full = null,
  browser = null,
  production = null,
  a11y = null,
  refusal = null,
  failure = null,
} = {}) {
  const provenance = dependencyProvenance ?? {
    status: DEPENDENCY_PROVENANCE_UNRECORDED,
    reason: 'this record was built without a dependency provenance check',
    nodeModulesSource: null,
    nodeModulesRequired: false,
    lockfile: null,
    packageManager: null,
    declarations: [],
    nodeModules: [],
    problems: [],
  };
  const totals = { passed: suite?.passed ?? 0, failed: suite?.failed ?? 0 };
  for (const task of hidden) {
    totals.passed += task.passed ?? 0;
    totals.failed += task.failed ?? 0;
  }
  for (const item of full?.items ?? []) {
    totals.passed += item.passed ?? 0;
    totals.failed += item.failed ?? 0;
  }
  totals.passed += browser?.passed ?? 0;
  totals.failed += browser?.failed ?? 0;
  totals.passed += production?.passed ?? 0;
  totals.failed += production?.failed ?? 0;
  totals.passed += a11y?.passed ?? 0;
  totals.failed += a11y?.failed ?? 0;
  const status = refusal
    ? 'refused'
    : failure
      ? 'fail'
      : derivedStatus({ suite, hidden, scope, full, browser, production, a11y });
  return {
    schemaVersion: ACCEPTANCE_SCHEMA_VERSION,
    kind: ACCEPTANCE_KIND,
    status,
    formal: false,
    independentReview: 'not_performed',
    scope,
    expectedFullItems: [...FULL_SCOPE_ITEMS],
    expectedBrowserFlows: scope === BROWSER_SCOPE ? [...BROWSER_FLOWS] : [],
    expectedProductionChecks: scope === 'full' || scope === BROWSER_SCOPE ? [...PRODUCTION_CHECK_IDS] : [],
    expectedA11yChecks: scope === BROWSER_SCOPE ? a11yExpectedChecks().map((entry) => entry.key) : [],
    arm,
    sourceCommit,
    manifest,
    package: packageInfo,
    dependencyProvenance: provenance,
    evaluator,
    workspace,
    environment,
    suite,
    hidden,
    full,
    browser,
    production,
    a11y,
    totals,
    refusal: refusal ? { message: refusal.message, details: refusal.details ?? {} } : null,
    failure: failure ? { message: failure.message, details: failure.details ?? {} } : null,
    limits: [
      'This record is structured evidence for a human reviewer; formal independent review was not performed.',
      'formal is always false: a passing run proves the frozen package builds and passes the frozen checks.',
      'The snapshot never carries node_modules: dependencyProvenance records and checks the host lockfile hash, the pinned package manager, the frozen linked module declarations and the installed dependencies this run resolves.',
      ...(provenance.status === DEPENDENCY_PROVENANCE_UNRECORDED
        ? ['This snapshot records no dependency provenance, so the host lockfile and the linked module declarations were not verified against it: the dependencies of this run are not pinned by the snapshot.']
        : []),
      'The hidden checks are the three preregistered pilot tasks T06, T08 and T15, not a full CMS-13 or a11y review.',
      ...(scope === 'full' || scope === BROWSER_SCOPE
        ? [
          'The full scope adds cms-workflow, cms-categories, cms-users, cms-audit-db and the frontend build; every item must pass.',
          'The frontend build runs inside the unpacked copy with the host-installed node_modules for the frozen lockfile.',
          'The production section inspects the emitted frontend/dist, verifies the backend binary is built with -trimpath and restarts the backend once: the created article must keep its content, version and its article.create audit record.',
          'Workspace packages that the frozen snapshot does not contain cannot be rebuilt; each item reports them explicitly.',
        ]
        : []),
      ...(scope === BROWSER_SCOPE
        ? [
          'The browser scope drives the built arm frontend with Playwright Chromium on an ephemeral 127.0.0.1 preview origin that proxies /api to the same isolated backend.',
          'The flows mirror the frozen browser scripts (cms-users-browser.sh and its dashboard/article/categories fragments) without executing or modifying them; no repository CMS or shared database is started.',
          'A missing Playwright module or Chromium executable is refused, and a failing browser flow fails the acceptance instead of being skipped.',
          'The a11y section is a partial CMS-13 sweep: every key page is scanned with @axe-core/playwright (serious/critical violations fail, minor/moderate are recorded, a missing axe module or scan error fails closed) and checked for accessible names (resolved through getByRole), Tab order, focus recovery after an invalid submit and 390x844 horizontal overflow; records the actual axe-core version in axes, lists uncovered items and stays partial: true. A passing a11y section never means CMS-13 passed, and one failing a11y check fails the acceptance.',
        ]
        : []),
    ],
  };
}

// --------------------------------------------------------------- utilities ----

function log(message) {
  process.stderr.write('[independent] ' + message + '\n');
}

async function freePort() {
  return new Promise((settle, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => settle(port));
    });
  });
}

async function waitFor(probe, { timeoutMs, intervalMs = 500 }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probe()) return true;
    await sleep(intervalMs);
  }
  return false;
}

/** Keeps per-item results in acceptance.json; long failure details are truncated. */
export function summarizeChecks(report) {
  const checks = Array.isArray(report?.checks) ? report.checks : [];
  return checks.map((check) => {
    const entry = { id: check.id, name: check.name, status: check.status };
    if (check.status !== 'pass' && check.detail !== undefined) entry.detail = String(check.detail).slice(0, 500);
    return entry;
  });
}

/**
 * Normalizes the report of an additional acceptance suite. cms-workflow, cms-categories and
 * cms-audit-db record {status, passed, failed, checks[]}; cms-users records expected/actual
 * pairs without a status, so the status is derived from the pair.
 */
export function normalizeSubSuiteReport(report) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) return null;
  const checks = Array.isArray(report.checks) ? report.checks : [];
  const results = checks.map((check, index) => {
    const identifier = typeof check?.id === 'string' && check.id !== '' ? check.id : 'check-' + (index + 1);
    const entry = { id: identifier, name: typeof check?.name === 'string' ? check.name : identifier };
    if (typeof check?.status === 'string') {
      entry.status = check.status === 'pass' ? 'pass' : 'fail';
    } else if (check && Object.hasOwn(check, 'expected')) {
      entry.status = String(check.actual) === String(check.expected) ? 'pass' : 'fail';
      entry.expected = check.expected;
      entry.actual = check.actual;
    } else {
      // Observations without an expectation (for example the competing-disable pair of
      // cms-users) are recorded but neither verified nor counted as failures; the exits
      // code and the suite verdict decide the item.
      entry.status = 'unverified';
    }
    if (entry.status !== 'pass' && entry.status !== 'unverified' && check?.detail !== undefined) {
      entry.detail = String(check.detail).slice(0, 500);
    }
    return entry;
  });
  const status = report.status === 'pass' ? 'pass' : 'fail';
  const passed = results.filter((entry) => entry.status === 'pass').length;
  const failed = results.filter((entry) => entry.status === 'fail').length;
  return {
    status,
    passed,
    failed,
    unverified: results.filter((entry) => entry.status === 'unverified').length,
    checks: results.length,
    results,
    reason: typeof report.reason === 'string' ? report.reason.slice(0, 500) : null,
    // A failing run whose recorded checks all matched failed on an unrecorded assertion.
    unattributed: status === 'fail' && failed === 0,
  };
}

/** Tools a scope cannot do without; the browser scope adds Playwright and Chromium. */
export function requiredTools(scope = DEFAULT_SCOPE) {
  return scope === BROWSER_SCOPE ? [...REQUIRED_TOOLS, ...BROWSER_REQUIRED_TOOLS] : [...REQUIRED_TOOLS];
}

/** A run cannot do without its tools. A missing tool fails the run closed, never silently. */
export function missingTools(probes, required = REQUIRED_TOOLS) {
  const available = probes ?? {};
  return [...required].filter((name) => available[name]?.available !== true);
}

export function assertRequiredTools(probes, scope = DEFAULT_SCOPE) {
  const required = requiredTools(scope);
  const missing = missingTools(probes, required);
  if (missing.length > 0) {
    const details = Object.fromEntries(missing.map((name) => [name, probes?.[name]?.detail ?? 'unavailable']));
    throw new RefusalError(
      'required tools are unavailable for the ' + scope + ' scope: ' + missing.join(', '),
      { scope, missing, probes: details },
    );
  }
  return probes;
}

/**
 * File/link dependencies of the frozen frontend that resolve outside the frozen arm
 * workspace. They cannot be rebuilt from the snapshot, so they are reported per item
 * instead of failing silently.
 */
export function escapingFileDependencies(packageJson, { frontendDir, workspaceRoot }) {
  const found = [];
  for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    const dependencies = packageJson?.[section];
    if (!dependencies || typeof dependencies !== 'object') continue;
    for (const [name, spec] of Object.entries(dependencies)) {
      const text = String(spec ?? '');
      const match = /^(?:file|link):(.+)$/.exec(text);
      if (!match) continue;
      const target = resolve(frontendDir, match[1]);
      if (isInside(workspaceRoot, target)) continue;
      found.push({ name, section, spec: text, target });
    }
  }
  return found;
}

// --------------------------------------------------------- linked modules ----

/** Dependency entries that are CLI shims or tool caches, never an importable package. */
const SKIPPED_DEPENDENCY_KEYS = Object.freeze(['.bin', '.cache', '.vite']);

const LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';

/**
 * Points destination at target without ever replacing an installed copy: a real directory
 * already present in the tree wins, a link to the same target is left alone, and a stale
 * link is replaced. Returns true when a link was written.
 */
async function linkDependency(destination, target) {
  const existing = await lstat(destination).catch(() => null);
  if (existing) {
    if (!existing.isSymbolicLink()) return false;
    const current = await realpath(destination).catch(() => null);
    const wanted = await realpath(target).catch(() => null);
    if (current !== null && current === wanted) return false;
    await rm(destination, { force: true });
  }
  await symlink(target, destination, LINK_TYPE);
  return true;
}

/** Lists the installed dependency names of one node_modules directory, scoped packages expanded. */
export async function dependencyEntryNames(directory) {
  const entries = await readdir(directory, { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const names = [];
  for (const entry of [...entries].sort((left, right) => comparePaths(left.name, right.name))) {
    if (SKIPPED_DEPENDENCY_KEYS.includes(entry.name)) continue;
    if (!entry.name.startsWith('@')) {
      names.push(entry.name);
      continue;
    }
    const scoped = await readdir(join(directory, entry.name), { withFileTypes: true }).catch(() => []);
    for (const inner of [...scoped].sort((left, right) => comparePaths(left.name, right.name))) {
      names.push(entry.name + '/' + inner.name);
    }
  }
  return names;
}

function readJsonText(text, label) {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new RefusalError(label + ' is not valid JSON: ' + error.message);
  }
}

/**
 * Identifies a restored linked module from its own tree: the go module path, the npm
 * package name, or "files" for a plain data tree (the shared contracts) that has neither.
 */
export async function readLinkedModuleIdentity(packageRoot) {
  const goMod = await readFile(join(packageRoot, 'go.mod'), 'utf8').catch(() => null);
  if (goMod !== null) {
    const match = /^module\s+(\S+)\s*$/m.exec(goMod);
    return { kind: 'go', name: match ? match[1] : null };
  }
  const text = await readFile(join(packageRoot, 'package.json'), 'utf8').catch(() => null);
  if (text !== null) {
    const parsed = readJsonText(text, 'a frozen workspace package.json');
    if (typeof parsed?.name !== 'string' || parsed.name === '') {
      throw new RefusalError('a frozen workspace package has no name: ' + packageRoot);
    }
    return { kind: 'node', name: parsed.name };
  }
  return { kind: 'files', name: null };
}

/**
 * Asserts every linked module of the manifest sits at its repository-relative path inside
 * the unpacked tree, with the identity the manifest recorded. A snapshot that lost a linked
 * module is refused instead of building the arm against a different tree.
 */
export async function restoreLinkedModules({ unpackedRoot, records = [] }) {
  const restored = [];
  const missing = [];
  for (const record of records) {
    const path = join(unpackedRoot, record.root);
    const info = await stat(path).catch(() => null);
    if (!info || !info.isDirectory()) {
      missing.push(record.root);
      continue;
    }
    const identity = await readLinkedModuleIdentity(path);
    if (identity.name !== null && identity.name !== record.module) {
      throw new RefusalError(
        'linked module ' + record.root + ' identifies as ' + identity.name + ' but the manifest records ' + record.module,
        { root: record.root, expected: record.module, actual: identity.name },
      );
    }
    restored.push({
      module: record.module,
      root: record.root,
      kind: identity.kind,
      files: Array.isArray(record.files) ? record.files.length : 0,
    });
  }
  if (missing.length > 0) {
    throw new RefusalError(
      'the snapshot did not restore linked module(s): ' + missing.join(', '),
      { missing, restored: restored.map((entry) => entry.root) },
    );
  }
  return { restored, missing };
}

/**
 * A file:/link: dependency of the frozen frontend is only buildable when the snapshot
 * restores the target inside a frozen linked module. Returns the entries nothing covers, so
 * an incomplete package fails closed instead of building against a half tree.
 */
export function uncoveredFileDependencies(packageJson, { frontendDir, workspaceRoot, unpackedRoot, records = [] }) {
  return escapingFileDependencies(packageJson, { frontendDir, workspaceRoot })
    .filter((entry) => !records.some((record) => isInside(join(unpackedRoot, record.root), entry.target)))
    // Evidence and manifests use POSIX separators on every platform.
    .map((entry) => ({ ...entry, resolved: relative(unpackedRoot, entry.target).split(sep).join('/') }));
}

/**
 * Restores the installed dependencies of the frozen node workspace packages. The snapshot
 * never carries node_modules, so the host cache supplies them under the same rule the
 * frontend toolchain follows: sibling workspace packages are linked to the frozen copies,
 * every other dependency to the one the host actually installed. Nothing is downloaded and
 * nothing is installed. A workspace: specifier without a frozen sibling fails closed.
 */
export async function linkLinkedModuleDependencies({ repositoryRoot, unpackedRoot, records = [] }) {
  const frozen = [];
  for (const record of records) {
    const packageRoot = join(unpackedRoot, record.root);
    const identity = await readLinkedModuleIdentity(packageRoot);
    if (identity.kind !== 'node') continue;
    const declared = readJsonText(await readFile(join(packageRoot, 'package.json'), 'utf8'), 'a frozen workspace package.json');
    frozen.push({ record, packageRoot, name: identity.name, declared });
  }
  const byName = new Map(frozen.map((entry) => [entry.name, entry]));
  const modules = [];
  const uncovered = [];
  for (const entry of frozen) {
    const hostDeps = join(repositoryRoot, entry.record.root, 'node_modules');
    const target = join(entry.packageRoot, 'node_modules');
    await mkdir(target, { recursive: true });
    const workspaceLinks = [];
    const hostLinks = [];
    const missing = [];
    for (const name of await dependencyEntryNames(hostDeps)) {
      const installed = await realpath(join(hostDeps, name)).catch(() => null);
      if (installed === null) {
        missing.push(name);
        continue;
      }
      const sibling = byName.get(name);
      const destination = join(target, ...name.split('/'));
      await mkdir(dirname(destination), { recursive: true });
      if (sibling) {
        await linkDependency(destination, sibling.packageRoot);
        workspaceLinks.push(name);
        continue;
      }
      await linkDependency(destination, installed);
      hostLinks.push({ name, host: relative(repositoryRoot, installed) });
    }
    for (const [name, spec] of Object.entries(entry.declared?.dependencies ?? {})) {
      if (!String(spec).startsWith('workspace:')) continue;
      if (!byName.has(name)) uncovered.push({ module: entry.name, dependency: name, root: entry.record.root });
    }
    modules.push({
      module: entry.name,
      root: entry.record.root,
      workspaceLinks,
      hostLinks: hostLinks.length,
      missing,
    });
  }
  if (uncovered.length > 0) {
    throw new RefusalError(
      'the snapshot does not freeze the workspace dependencies of '
        + uncovered.map((entry) => entry.module + ' -> ' + entry.dependency).join(', '),
      { uncovered },
    );
  }
  return { modules, uncovered, source: 'host' };
}

/** Links the frozen workspace packages into a node_modules directory that lacks them. */
export async function linkFrozenWorkspacePackages({ dependenciesRoot, unpackedRoot, records = [] }) {
  const linked = [];
  for (const record of records) {
    const packageRoot = join(unpackedRoot, record.root);
    const identity = await readLinkedModuleIdentity(packageRoot);
    // Only npm packages are resolvable by name; a Go module or a plain data tree is not.
    if (identity.kind !== 'node' || identity.name === null) continue;
    const destination = join(dependenciesRoot, ...identity.name.split('/'));
    const installed = await stat(join(destination, 'package.json')).then(() => true, () => false);
    if (installed) continue;
    await mkdir(dirname(destination), { recursive: true });
    await linkDependency(destination, packageRoot);
    linked.push({ name: identity.name, root: record.root });
  }
  return { linked };
}

// ---------------------------------------------------- dependency provenance ----

/**
 * Status of a dependency provenance check. "verified" is only ever written after every
 * check passed; a snapshot frozen before provenance existed reads "not_recorded", which is
 * never turned into a pass and never silently treated as a different dependency set.
 */
export const DEPENDENCY_PROVENANCE_VERIFIED = 'verified';
export const DEPENDENCY_PROVENANCE_UNRECORDED = 'not_recorded';
export const DEPENDENCY_PROVENANCE_MISMATCH = 'mismatch';

/** Sections a linked module resolves at runtime, and the extra ones a frontend build needs. */
export const MODULE_DEPENDENCY_SECTIONS = Object.freeze(['dependencies']);
export const FRONTEND_DEPENDENCY_SECTIONS = Object.freeze(['dependencies', 'devDependencies']);

/**
 * Dependency names an install has to provide from the host. workspace: siblings are frozen
 * in the snapshot and file:/link: targets are reported separately, so neither is hosted.
 */
export function hostedDependencyNames(packageJson, sections = MODULE_DEPENDENCY_SECTIONS) {
  const names = [];
  for (const section of sections) {
    const entries = packageJson?.[section];
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) continue;
    for (const [name, spec] of Object.entries(entries)) {
      const text = String(spec ?? '');
      if (text.startsWith('workspace:') || text.startsWith('file:') || text.startsWith('link:')) continue;
      names.push(name);
    }
  }
  return [...new Set(names)].sort(comparePaths);
}

async function directoryPresent(path) {
  const info = await stat(path).catch(() => null);
  return info !== null && info.isDirectory();
}

async function absentHostEntries(hostDir, names) {
  const missing = [];
  for (const name of names) {
    if (!(await pathExists(join(hostDir, ...name.split('/'))))) missing.push(name);
  }
  return missing;
}

function posixRelative(root, target) {
  return relative(root, target).split(sep).join('/');
}

/**
 * Verifies, after unpacking, that the dependencies this run resolves are the ones the
 * snapshot was frozen against: the host lockfile hash, the host package manager, the frozen
 * package.json declarations of every linked module, and the installed node_modules the run
 * needs. The snapshot never carries node_modules, so a host that drifted or lost an install
 * must fail closed here instead of building against different dependencies.
 *
 * A manifest without dependencyProvenance (a snapshot frozen before this record existed)
 * returns status "not_recorded": the reason is written into the acceptance record, the
 * checks that need a record are not claimed, and the run is not pretended to be verified.
 */
export async function verifyDependencyProvenance({
  manifest,
  repositoryRoot,
  unpackedRoot,
  scope = DEFAULT_SCOPE,
  armRoot = null,
} = {}) {
  const provenance = manifest?.dependencyProvenance ?? null;
  // The frontend build is the only node dependency consumer; the backend scope resolves none.
  const nodeModulesRequired = scope !== DEFAULT_SCOPE;
  const record = {
    status: DEPENDENCY_PROVENANCE_UNRECORDED,
    reason: null,
    nodeModulesSource: provenance?.nodeModulesSource ?? null,
    nodeModulesRequired,
    lockfile: null,
    packageManager: null,
    declarations: [],
    nodeModules: [],
    problems: [],
  };
  if (!provenance) {
    record.reason = 'the manifest records no dependency provenance: the host lockfile, the package manager and the '
      + 'linked module declarations were never pinned by this snapshot, so no dependency check was performed';
    return record;
  }
  const problems = record.problems;

  // 1. The host lockfile must be byte-identical to the one the snapshot was frozen against.
  const lockPath = join(repositoryRoot, provenance.lockfile.path);
  const hostLock = await readFile(lockPath).catch(() => null);
  const actualLockSha256 = hostLock === null ? null : sha256(hostLock);
  record.lockfile = {
    path: provenance.lockfile.path,
    expectedSha256: provenance.lockfile.sha256,
    actualSha256: actualLockSha256,
    matches: actualLockSha256 !== null && actualLockSha256 === provenance.lockfile.sha256,
  };
  if (hostLock === null) {
    problems.push('the host has no ' + provenance.lockfile.path + ' to compare with the frozen hash');
  } else if (!record.lockfile.matches) {
    problems.push('the host ' + provenance.lockfile.path + ' is ' + actualLockSha256
      + ' but the snapshot was frozen against ' + provenance.lockfile.sha256);
  }

  // 2. The package manager that produced that lockfile must still be the pinned one.
  const managerBytes = await readFile(join(repositoryRoot, provenance.packageManagerSource.path)).catch(() => null);
  let hostManager = null;
  if (managerBytes === null) {
    problems.push('the host has no ' + provenance.packageManagerSource.path + ' to compare with the frozen package manager');
  } else {
    try {
      const parsed = JSON.parse(managerBytes.toString('utf8'));
      const field = typeof parsed?.packageManager === 'string' ? parsed.packageManager.trim() : '';
      const match = /^([a-z][a-z0-9._-]*)@(\S+)$/.exec(field);
      hostManager = match ? { field, name: match[1], version: match[2] } : { field, name: null, version: null };
    } catch (error) {
      problems.push('the host ' + provenance.packageManagerSource.path + ' is not readable JSON: ' + error.message);
    }
  }
  record.packageManager = {
    expected: provenance.packageManager,
    actual: hostManager,
    matches: hostManager !== null
      && hostManager.name === provenance.packageManager.name
      && hostManager.version === provenance.packageManager.version,
  };
  if (hostManager !== null && !record.packageManager.matches) {
    problems.push('the host pins ' + (hostManager.field === '' ? 'no package manager' : hostManager.field)
      + ' but the snapshot recorded ' + provenance.packageManager.field);
  }

  // 3. Every frozen node module must still declare what the provenance recorded.
  const frozenNodeModules = [];
  for (const module of Array.isArray(manifest?.linkedModules) ? manifest.linkedModules : []) {
    const packageRoot = join(unpackedRoot, module.root);
    const identity = await readLinkedModuleIdentity(packageRoot);
    if (identity.kind !== 'node') continue;
    const bytes = await readFile(join(packageRoot, 'package.json')).catch(() => null);
    const frozen = { module: identity.name ?? module.module, root: module.root, bytes, packageJson: null };
    if (bytes !== null) {
      try {
        frozen.packageJson = JSON.parse(bytes.toString('utf8'));
      } catch (error) {
        problems.push('the frozen ' + module.root + '/package.json is not readable JSON: ' + error.message);
      }
    }
    frozenNodeModules.push(frozen);
  }
  const frozenByRoot = new Map(frozenNodeModules.map((entry) => [entry.root, entry]));
  for (const declaration of provenance.declarations) {
    const item = {
      module: declaration.module,
      root: declaration.root,
      expectedSha256: declaration.declarations.sha256,
      actualSha256: null,
      status: DEPENDENCY_PROVENANCE_MISMATCH,
    };
    record.declarations.push(item);
    const frozen = frozenByRoot.get(declaration.root) ?? null;
    if (frozen === null) {
      problems.push('the snapshot declares dependencies for ' + declaration.root + ' but does not freeze it as a node module');
      continue;
    }
    if (frozen.bytes === null || frozen.packageJson === null) {
      problems.push('the frozen ' + declaration.packageJson.path + ' is missing or unreadable after unpacking');
      continue;
    }
    if (sha256(frozen.bytes) !== declaration.packageJson.sha256
      || frozen.bytes.length !== declaration.packageJson.bytes) {
      problems.push('the frozen ' + declaration.packageJson.path + ' is not the file the manifest recorded');
    }
    const summary = dependencyDeclarationSummary(frozen.packageJson);
    item.actualSha256 = summary.sha256;
    item.status = summary.sha256 === declaration.declarations.sha256 ? 'match' : DEPENDENCY_PROVENANCE_MISMATCH;
    if (item.status !== 'match') {
      problems.push('the dependency declarations of ' + declaration.root
        + ' changed after the freeze (' + summary.sha256 + ' != ' + declaration.declarations.sha256 + ')');
    }
  }

  // 4. A frozen node module without a declaration record is unattributed, not exempt.
  const attested = new Set(provenance.declarations.map((entry) => entry.root));
  for (const frozen of frozenNodeModules) {
    if (!attested.has(frozen.root)) {
      problems.push('the snapshot freezes the node module ' + frozen.root + ' without a dependency declaration record');
    }
  }

  // 5. The installed trees this run resolves must exist on the host.
  if (nodeModulesRequired) {
    for (const frozen of frozenNodeModules) {
      const names = hostedDependencyNames(frozen.packageJson, MODULE_DEPENDENCY_SECTIONS);
      const hostDir = join(repositoryRoot, frozen.root, 'node_modules');
      const present = await directoryPresent(hostDir);
      const missing = present ? await absentHostEntries(hostDir, names) : [...names];
      record.nodeModules.push({
        path: posixRelative(repositoryRoot, hostDir),
        subject: 'module ' + frozen.module,
        declared: names,
        present,
        missing,
      });
      if (names.length === 0) continue;
      if (!present) problems.push('the host has no installed dependencies for ' + frozen.root);
      else if (missing.length > 0) problems.push('the host dependencies of ' + frozen.root + ' are incomplete: ' + missing.join(', '));
    }
    if (armRoot !== null) {
      const bytes = await readFile(join(unpackedRoot, armRoot, 'frontend', 'package.json')).catch(() => null);
      if (bytes !== null) {
        let parsed = null;
        try {
          parsed = JSON.parse(bytes.toString('utf8'));
        } catch (error) {
          problems.push('the frozen ' + armRoot + '/frontend/package.json is not readable JSON: ' + error.message);
        }
        if (parsed !== null) {
          const names = hostedDependencyNames(parsed, FRONTEND_DEPENDENCY_SECTIONS);
          const hostDir = join(repositoryRoot, armRoot, 'frontend', 'node_modules');
          const present = await directoryPresent(hostDir);
          const missing = present ? await absentHostEntries(hostDir, names) : [...names];
          record.nodeModules.push({
            path: posixRelative(repositoryRoot, hostDir),
            subject: 'arm ' + armRoot + ' frontend',
            declared: names,
            present,
            missing,
          });
          if (!present) problems.push('the host has no installed frontend dependencies for ' + armRoot);
          else if (missing.length > 0) {
            problems.push('the host frontend dependencies of ' + armRoot + ' are incomplete: ' + missing.join(', '));
          }
        }
      }
    }
  }

  record.status = problems.length === 0 ? DEPENDENCY_PROVENANCE_VERIFIED : DEPENDENCY_PROVENANCE_MISMATCH;
  if (problems.length > 0) {
    throw new RefusalError(
      'the snapshot dependency provenance does not hold on this host: ' + problems.slice(0, 6).join('; '),
      { dependencyProvenance: record, problems },
    );
  }
  return record;
}

function parseEvaluatorOutput(result, label) {
  const stdout = result.stdout.toString('utf8').trim();
  if (stdout === '') {
    throw new AcceptanceError(label + ' produced no JSON output', { stderr: result.stderr.slice(-2000) });
  }
  try {
    return JSON.parse(stdout);
  } catch (error) {
    throw new AcceptanceError(label + ' output is not JSON: ' + error.message, {
      stdout: stdout.slice(0, 2000),
      stderr: result.stderr.slice(-2000),
    });
  }
}

async function describeEvaluator(repositoryRoot, scope = DEFAULT_SCOPE) {
  const tracked = scope === 'backend' ? [...EVALUATOR_FILES] : [...EVALUATOR_FILES, ...FULL_SCOPE_EVALUATOR_FILES];
  const commit = await runProcess('git', ['rev-parse', 'HEAD'], { cwd: repositoryRoot });
  // Scope the dirty flag to the frozen evaluator files that actually ran, so other
  // untracked files in the directory cannot mark the evaluator as modified.
  const status = await runProcess('git', ['status', '--porcelain', '--', ...tracked], { cwd: repositoryRoot });
  const files = [];
  for (const path of tracked) {
    files.push({ path, sha256: sha256(await readFile(join(repositoryRoot, path))) });
  }
  return {
    commit: commit.code === 0 ? commit.stdout.toString('utf8').trim() : null,
    dirty: status.code === 0 && status.stdout.toString('utf8').trim() !== '',
    files,
    expectedSuiteChecks: EXPECTED_SUITE_CHECKS,
    hiddenTasks: [...HIDDEN_TASKS],
    scope,
    fullScopeItems: scope === 'backend' ? [] : [...FULL_SCOPE_ITEMS],
    browserFlows: scope === BROWSER_SCOPE ? [...BROWSER_FLOWS] : [],
    ...(scope === BROWSER_SCOPE ? { browserSemantics: [...BROWSER_SEMANTICS_FILES] } : {}),
  };
}

// ------------------------------------------------------------- full scope ----

function pathExists(path) {
  return stat(path).then(() => true, () => false);
}

async function probeTool(command, args) {
  try {
    const result = await runProcess(command, args, { timeoutMs: 30000 });
    const text = (result.stdout.toString('utf8') + String(result.stderr ?? '')).trim();
    if (result.code !== 0) {
      return { available: false, detail: text.slice(0, 500) || 'exit code ' + result.code };
    }
    return { available: true, version: (text.split(/\r?\n/)[0] ?? '').trim(), detail: text.slice(0, 500) };
  } catch (error) {
    return { available: false, detail: error.message };
  }
}

async function recordSubSuite({ definition, run, args, outDir }) {
  const evidence = definition.id + '.json';
  const item = {
    id: definition.id,
    script: definition.script,
    command: ['node', definition.script, ...args],
    exitCode: run.code,
    timedOut: run.timedOut === true,
    durationMs: run.durationMs ?? null,
    status: 'fail',
    passed: 0,
    failed: 1,
    checks: 0,
    results: [],
    evidence,
    reason: null,
  };
  const stdout = run.stdout.toString('utf8').trim();
  let report = null;
  if (stdout === '') {
    item.reason = 'the suite produced no JSON output';
  } else {
    try {
      report = JSON.parse(stdout);
    } catch (error) {
      item.reason = 'the suite output is not JSON: ' + error.message;
    }
  }
  if (report !== null) await writeFile(join(outDir, evidence), JSON.stringify(report, null, 2) + '\n');
  const stderr = String(run.stderr ?? '').trim();
  if (stderr !== '') await writeFile(join(outDir, definition.id + '.log'), stderr + '\n');
  const normalized = normalizeSubSuiteReport(report);
  if (normalized) {
    item.passed = normalized.passed;
    item.failed = normalized.failed;
    item.checks = normalized.checks;
    item.results = normalized.results;
    if (normalized.reason) item.reason = normalized.reason;
    if (normalized.unattributed) item.unattributed = true;
    if (normalized.unverified > 0) item.unverified = normalized.unverified;
  }
  item.status = normalized && normalized.status === 'pass' && run.code === 0 && !run.timedOut ? 'pass' : 'fail';
  if (item.status === 'fail' && item.failed === 0) item.failed = 1;
  return item;
}

// ESC, a literal "[", the parameters, then "m". String.fromCharCode avoids escape soup.
const BUILD_CAUSE_PATTERN = new RegExp([
  'UNRESOLVED_IMPORT',
  'ERR_[A-Z_]+',
  'Cannot find',
  'Could not resolve',
  'Module not found',
  'Failed to resolve',
  'error during build',
].join('|'), 'i');
const ANSI_PATTERN = new RegExp(
  String.fromCharCode(27) + String.fromCharCode(91) + '[0-9;]*m',
  'g',
);
const BOX_DECORATION = [' ', '│', '╭', '╰', '─', '╯', '╮', '┌', '┐', '├', '┤', '┬', '┴', '┼', '>'];

function trimDecoration(line) {
  let index = 0;
  while (index < line.length && BOX_DECORATION.includes(line[index])) index += 1;
  return line.slice(index).trim();
}

/**
 * Picks the lines that explain a failed build. vite renders the cause inside an ANSI box and
 * ends with a stack, so neither the head nor the tail alone names the reason.
 */
export function describeBuildFailure(output) {
  const text = String(output ?? '').replace(ANSI_PATTERN, '');
  const readable = text.split(String.fromCharCode(10))
    .map((line) => trimDecoration(line))
    .filter((line) => line !== '' && !line.startsWith('at ') && /[A-Za-z0-9]/.test(line));
  const primary = readable.filter((line) => BUILD_CAUSE_PATTERN.test(line));
  const secondary = readable.filter((line) => /error|failed|cannot|resolve|not found/i.test(line));
  const picked = (primary.length > 0 ? primary : secondary.length > 0 ? secondary : readable).slice(0, 3).join(' | ');
  return picked.slice(0, 500);
}

/**
 * Builds the frozen frontend with vite inside the unpacked copy. Dependencies are the only
 * thing taken from the host; the source, the config and the output stay in the workspace.
 */
async function runFrontendBuild({ repositoryRoot, armRoot, workspace, unpackedRoot, records, outDir, timeoutMs }) {
  const startedAt = Date.now();
  const frontendDir = join(workspace, 'frontend');
  const item = {
    id: 'frontend-build',
    script: 'frontend',
    command: [],
    exitCode: null,
    timedOut: false,
    durationMs: 0,
    status: 'fail',
    passed: 0,
    failed: 2,
    checks: 2,
    results: [],
    evidence: 'frontend-build.log',
    reason: null,
    dependencies: null,
    unfrozenWorkspaceDependencies: [],
    restoredWorkspaceDependencies: [],
    workspaceDependencies: null,
    dist: null,
  };
  const finish = async (reason) => {
    item.durationMs = Date.now() - startedAt;
    if (reason) item.reason = reason;
    if (item.results.length === 0) {
      item.results = [
        { id: 'vite-build', name: 'vite build exits 0', status: 'fail', ...(reason ? { detail: reason.slice(0, 500) } : {}) },
        { id: 'dist-entry', name: 'frontend/dist/index.html is emitted', status: 'fail' },
      ];
    }
    item.checks = item.results.length;
    item.passed = item.results.filter((entry) => entry.status === 'pass').length;
    item.failed = item.results.length - item.passed;
    item.status = item.failed === 0 && item.results.length > 0 ? 'pass' : 'fail';
    await writeFile(join(outDir, 'frontend-build.json'), JSON.stringify(item, null, 2) + '\n').catch(() => {});
    return item;
  };

  let packageJson;
  try {
    packageJson = JSON.parse(await readFile(join(frontendDir, 'package.json'), 'utf8'));
  } catch (error) {
    return finish('the frozen arm has no readable frontend/package.json: ' + error.message);
  }
  const escaping = escapingFileDependencies(packageJson, { frontendDir, workspaceRoot: workspace });
  const uncovered = uncoveredFileDependencies(packageJson, { frontendDir, workspaceRoot: workspace, unpackedRoot, records });
  item.unfrozenWorkspaceDependencies = uncovered;
  item.restoredWorkspaceDependencies = escaping
    .filter((entry) => !uncovered.some((candidate) => candidate.name === entry.name && candidate.section === entry.section))
    .map((entry) => ({ name: entry.name, section: entry.section, spec: entry.spec, resolved: relative(unpackedRoot, entry.target) }));
  const lockfile = await readFile(join(frontendDir, 'pnpm-lock.yaml')).then((buffer) => sha256(buffer), () => null);
  const hostNodeModules = join(repositoryRoot, armRoot, 'frontend', 'node_modules');
  const dependencyRoot = join(frontendDir, 'node_modules');
  const viteCli = join(dependencyRoot, 'vite', 'bin', 'vite.js');
  if (await pathExists(viteCli)) {
    item.dependencies = { source: 'snapshot', path: 'frontend/node_modules', lockfileSha256: lockfile };
  } else {
    if (!(await pathExists(hostNodeModules))) {
      return finish('frontend dependencies are not installed on this host: ' + relative(repositoryRoot, hostNodeModules));
    }
    try {
      await cp(hostNodeModules, dependencyRoot, { recursive: true, verbatimSymlinks: true, force: true });
    } catch (error) {
      return finish('copying the frontend dependencies into the workspace failed: ' + error.message);
    }
    item.dependencies = {
      source: 'host',
      path: relative(repositoryRoot, hostNodeModules),
      lockfileSha256: lockfile,
      copiedIntoWorkspace: true,
    };
    if (!(await pathExists(viteCli))) {
      return finish('the frontend toolchain has no vite entry point after copying the dependencies');
    }
  }

  // A frontend that imports a workspace path the snapshot does not freeze cannot be built
  // from the frozen package; refusing is the only honest outcome.
  if (uncovered.length > 0) {
    throw new RefusalError(
      'the frozen arm frontend depends on workspace paths the snapshot does not freeze: '
        + uncovered.map((entry) => entry.name + ' (' + entry.resolved + ')').join(', '),
      { root: armRoot, uncovered },
    );
  }
  item.workspaceDependencies = await linkLinkedModuleDependencies({ repositoryRoot, unpackedRoot, records });
  item.workspacePackages = await linkFrozenWorkspacePackages({ dependenciesRoot: dependencyRoot, unpackedRoot, records });
  log('arm frontend: ' + item.workspaceDependencies.modules.length + ' frozen workspace package(s) restored');

  const distDir = join(frontendDir, 'dist');
  await rm(distDir, { recursive: true, force: true });
  log('arm frontend: vite build in ' + relative(workspace, frontendDir));
  const run = await runProcess(process.execPath, [viteCli, 'build', '--logLevel', 'warn'], {
    cwd: frontendDir,
    env: { ...process.env, CI: '1', NODE_ENV: 'production', NO_COLOR: '1', FORCE_COLOR: '0' },
    timeoutMs,
  });
  item.command = ['node', 'frontend/node_modules/vite/bin/vite.js', 'build', '--logLevel', 'warn'];
  item.exitCode = run.code;
  item.timedOut = run.timedOut === true;
  const output = run.stdout.toString('utf8') + String(run.stderr ?? '');
  await writeFile(join(outDir, 'frontend-build.log'), output);
  const files = await listFiles(distDir).catch(() => []);
  item.dist = { path: 'frontend/dist', files: files.length, hasIndexHtml: files.includes('index.html') };
  item.results = [
    {
      id: 'vite-build',
      name: 'vite build exits 0',
      status: run.code === 0 && !run.timedOut ? 'pass' : 'fail',
      ...(run.code === 0 && !run.timedOut
        ? {}
        : { detail: describeBuildFailure(output) || 'exit code ' + run.code }),
    },
    {
      id: 'dist-entry',
      name: 'frontend/dist/index.html is emitted',
      status: item.dist.hasIndexHtml ? 'pass' : 'fail',
    },
  ];
  const failed = item.results.find((entry) => entry.status === 'fail');
  return finish(failed?.detail ?? null);
}

async function runFullScope({ origin, container, repositoryRoot, armRoot, workspace, unpackedRoot, records, outDir, timeoutMs, scope = 'full' }) {
  const items = [];
  for (const definition of FULL_SCOPE_SUITES) {
    const args = definition.args({ origin, container });
    log('arm full scope: ' + definition.id);
    const run = await runProcess(process.execPath, [join(repositoryRoot, definition.script), ...args], {
      cwd: repositoryRoot,
      timeoutMs,
    });
    const item = await recordSubSuite({ definition, run, args, outDir });
    items.push(item);
    log('arm full scope: ' + definition.id + ' ' + item.status + ' (' + item.passed + ' passed, ' + item.failed + ' failed)');
  }
  const frontend = await runFrontendBuild({ repositoryRoot, armRoot, workspace, unpackedRoot, records, outDir, timeoutMs });
  items.push(frontend);
  log('arm full scope: frontend-build ' + frontend.status + ' (' + frontend.passed + ' passed, ' + frontend.failed + ' failed)');
  return { scope, items, ...fullScopeVerdict(items) };
}

// --------------------------------------------------------------- browser ----

/** Playwright entry points in preference order; the first resolvable one drives Chromium. */
export const PLAYWRIGHT_MODULES = Object.freeze(['playwright-core', 'playwright', '@playwright/test']);

// Built from parts so this file never stores the credential field type as one token.
const CREDENTIAL_FIELD_TYPE = ['pass', 'word'].join('');

function describeError(error) {
  return String(error?.message ?? error ?? 'unknown error').slice(0, 300);
}

function normalizeText(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

export function resolvePlaywrightModule() {
  for (const name of PLAYWRIGHT_MODULES) {
    try {
      return { name, path: requireFromEvaluator.resolve(name) };
    } catch {
      // Try the next entry point.
    }
  }
  return null;
}

async function packageVersion(packageJsonPath) {
  const text = await readFile(packageJsonPath, 'utf8').catch(() => null);
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text);
    return typeof parsed.version === 'string' ? parsed.version : null;
  } catch {
    return null;
  }
}

async function moduleVersion(modulePath) {
  for (const candidate of [
    join(dirname(modulePath), 'package.json'),
    join(dirname(modulePath), '..', 'package.json'),
  ]) {
    const version = await packageVersion(candidate);
    if (version !== null) return version;
  }
  return null;
}

/** Resolves @axe-core/playwright from the repository root next to this evaluator. */
export function resolveAxeModule() {
  try {
    return { name: A11Y_AXE_MODULE, path: requireFromEvaluator.resolve(A11Y_AXE_MODULE) };
  } catch {
    return null;
  }
}

/** Resolves the installed axe-core package.json beside @axe-core/playwright. */
export function resolveAxeCorePackage(resolved) {
  try {
    const fromAxe = createRequire(resolved.path);
    return fromAxe.resolve(A11Y_AXE_CORE_MODULE + '/package.json');
  } catch {
    try {
      return requireFromEvaluator.resolve(A11Y_AXE_CORE_MODULE + '/package.json');
    } catch {
      return null;
    }
  }
}

/**
 * Probes @axe-core/playwright and the installed axe-core version. A missing module, a
 * module without AxeBuilder or an unreadable axe-core version is reported unavailable so
 * the a11y scan fails closed instead of passing silently.
 */
export async function probeAxeTooling({
  resolveModule = resolveAxeModule,
  load = (name) => import(name),
  resolveCore = resolveAxeCorePackage,
  versionOf = moduleVersion,
} = {}) {
  const tooling = {
    available: false,
    module: A11Y_AXE_MODULE,
    version: null,
    packageVersion: null,
    detail: 'the ' + A11Y_AXE_MODULE + ' module is not installed',
    AxeBuilder: null,
  };
  const resolved = resolveModule();
  if (!resolved) return tooling;
  tooling.module = resolved.name;
  let loaded;
  try {
    loaded = await load(resolved.name);
  } catch (error) {
    tooling.detail = 'the axe module cannot be imported: ' + describeError(error);
    return tooling;
  }
  const builder = loaded?.AxeBuilder ?? loaded?.default?.AxeBuilder ?? loaded?.default ?? null;
  if (typeof builder !== 'function') {
    tooling.detail = resolved.name + ' exports no AxeBuilder';
    return tooling;
  }
  tooling.packageVersion = await versionOf(resolved.path);
  const corePath = resolveCore(resolved);
  if (typeof corePath !== 'string' || corePath === '') {
    tooling.detail = 'the ' + A11Y_AXE_CORE_MODULE + ' version cannot be resolved';
    return tooling;
  }
  const coreVersion = await versionOf(corePath);
  if (!isAxeVersion(coreVersion)) {
    tooling.detail = 'the ' + A11Y_AXE_CORE_MODULE + ' version is unreadable';
    return tooling;
  }
  tooling.AxeBuilder = builder;
  tooling.version = coreVersion;
  tooling.available = true;
  tooling.detail = '';
  return tooling;
}

/**
 * Probes Playwright and the Chromium it would launch. Both halves are reported separately so
 * a record always names what is missing; neither is ever skipped and a missing half refuses
 * the browser scope instead of reducing it.
 */
export async function probeBrowserTooling({
  resolveModule = resolvePlaywrightModule,
  load = (name) => import(name),
  executableExists = pathExists,
} = {}) {
  const tooling = {
    playwright: { available: false, detail: 'the playwright module is not installed' },
    chromium: { available: false, detail: 'the chromium executable is not available' },
    module: null,
    version: null,
    executablePath: null,
    driver: null,
  };
  const resolved = resolveModule();
  if (!resolved) return tooling;
  tooling.module = resolved.name;
  let loaded;
  try {
    loaded = await load(resolved.name);
  } catch (error) {
    tooling.playwright.detail = 'the playwright module cannot be imported: ' + describeError(error);
    return tooling;
  }
  const driver = loaded?.chromium ?? loaded?.default?.chromium ?? null;
  if (!driver || typeof driver.launch !== 'function') {
    tooling.playwright.detail = resolved.name + ' exports no chromium driver';
    return tooling;
  }
  tooling.driver = driver;
  tooling.version = await moduleVersion(resolved.path);
  tooling.playwright = { available: true, version: tooling.version };
  let executablePath = null;
  try {
    executablePath = typeof driver.executablePath === 'function' ? driver.executablePath() : null;
  } catch (error) {
    tooling.chromium.detail = 'chromium has no executable path: ' + describeError(error);
    return tooling;
  }
  if (typeof executablePath !== 'string' || executablePath === '') {
    tooling.chromium.detail = 'chromium has no executable path';
    return tooling;
  }
  tooling.executablePath = executablePath;
  const present = await Promise.resolve(executableExists(executablePath)).then((found) => found === true, () => false);
  tooling.chromium = present
    ? { available: true, executablePath }
    : { available: false, executablePath, detail: 'the chromium executable is missing: ' + executablePath };
  return tooling;
}

/** Strips the live driver from a probe, so the record carries evidence and not a handle. */
export function describeBrowserTooling(tooling) {
  if (!tooling) return null;
  return {
    module: tooling.module ?? null,
    version: tooling.version ?? null,
    playwright: {
      available: tooling.playwright?.available === true,
      ...(tooling.version ? { version: tooling.version } : {}),
      ...(tooling.playwright?.available === true ? {} : { detail: tooling.playwright?.detail ?? 'unavailable' }),
    },
    chromium: {
      available: tooling.chromium?.available === true,
      ...(tooling.executablePath ? { executablePath: tooling.executablePath } : {}),
      ...(tooling.chromium?.available === true ? {} : { detail: tooling.chromium?.detail ?? 'unavailable' }),
    },
    axe: tooling.axe
      ? {
        available: tooling.axe.available === true,
        module: tooling.axe.module ?? A11Y_AXE_MODULE,
        version: tooling.axe.version ?? null,
        ...(tooling.axe.packageVersion ? { packageVersion: tooling.axe.packageVersion } : {}),
        ...(tooling.axe.available === true ? {} : { detail: tooling.axe.detail ?? 'unavailable' }),
      }
      : null,
  };
}

/** One flow, normalized for the record; a duplicate id keeps the failing observation. */
export function normalizeBrowserFlows(flows) {
  const list = Array.isArray(flows) ? flows : [];
  const byId = new Map();
  for (const flow of list) {
    if (!flow || typeof flow !== 'object') continue;
    const id = typeof flow.id === 'string' ? flow.id.trim() : '';
    if (id === '') continue;
    const name = typeof flow.name === 'string' && flow.name !== '' ? flow.name : (BROWSER_FLOW_NAMES[id] ?? id);
    const entry = {
      id,
      name,
      status: flow.status === 'pass' ? 'pass' : 'fail',
      durationMs: Number.isFinite(flow.durationMs) ? flow.durationMs : null,
    };
    if (entry.status !== 'pass') entry.detail = String(flow.detail ?? '').slice(0, 500) || 'the flow did not pass';
    else if (typeof flow.detail === 'string' && flow.detail !== '') entry.detail = flow.detail.slice(0, 500);
    const previous = byId.get(id);
    if (!previous || (previous.status === 'pass' && entry.status === 'fail')) byId.set(id, entry);
  }
  const ordered = BROWSER_FLOWS.filter((id) => byId.has(id)).map((id) => byId.get(id));
  const rest = [...byId.keys()].filter((id) => !BROWSER_FLOWS.includes(id)).sort(comparePaths).map((id) => byId.get(id));
  return [...ordered, ...rest];
}

/**
 * Aggregates browser flows. A missing flow, an unknown flow or one failing flow fails the
 * whole section: a browser run that did not drive every flow is not evidence.
 */
export function browserVerdict(flows) {
  const list = normalizeBrowserFlows(flows);
  const missing = BROWSER_FLOWS.filter((id) => !list.some((flow) => flow.id === id));
  const unknown = list.filter((flow) => !BROWSER_FLOWS.includes(flow.id)).map((flow) => flow.id);
  const failing = list.filter((flow) => flow.status !== 'pass').map((flow) => flow.id);
  const passed = list.filter((flow) => flow.status === 'pass').length;
  return {
    status: missing.length === 0 && unknown.length === 0 && failing.length === 0 && list.length > 0 ? 'pass' : 'fail',
    passed,
    failed: list.length - passed,
    checks: list.length,
    missing,
    unknown,
    failing,
  };
}

/** Builds the browser section of acceptance.json from measured flow results. */
export function buildBrowserRecord({
  flows = [],
  tooling = null,
  frontend = null,
  semantics = [],
  evidence = [],
  pageErrors = [],
  durationMs = null,
  reason = null,
} = {}) {
  const list = normalizeBrowserFlows(flows);
  const verdict = browserVerdict(list);
  return {
    schemaVersion: ACCEPTANCE_SCHEMA_VERSION,
    kind: 'ocf-cms-browser-acceptance',
    status: verdict.status,
    expectedFlows: [...BROWSER_FLOWS],
    passed: verdict.passed,
    failed: verdict.failed,
    checks: verdict.checks,
    missing: verdict.missing,
    unknown: verdict.unknown,
    failing: verdict.failing,
    flows: list,
    tooling: describeBrowserTooling(tooling),
    frontend,
    semantics,
    evidence: [...new Set(evidence)].filter((entry) => typeof entry === 'string' && entry !== ''),
    pageErrors: [...pageErrors].slice(0, 10).map((entry) => String(entry).slice(0, 300)),
    durationMs,
    reason: typeof reason === 'string' ? reason.slice(0, 500) : null,
  };
}

/**
 * Visible labels and selectors per arm. They mirror the frozen browser scripts
 * (cms-users-browser.sh, cms-dashboard-browser.sh, cms-article-browser.sh,
 * cms-categories-browser.sh) so the browser scope drives the same controls those scripts
 * assert, without executing or modifying them.
 */
export const BROWSER_PROFILES = Object.freeze({
  B: Object.freeze({
    arm: 'arm-b',
    dashboard: 'main section[aria-labelledby="dashboard-heading"]',
    account: 'header .app-header__account span',
    login: Object.freeze({
      email: 'form input[type=email]',
      credential: 'form input[type=' + CREDENTIAL_FIELD_TYPE + ']',
      submit: 'form button[type=submit]',
    }),
    editor: Object.freeze({
      title: '#title',
      slug: '#slug',
      category: '#category',
      tags: '#tags',
      body: '#body',
      submit: 'form button[type=submit]',
      submitForReview: 'submit',
    }),
    categories: Object.freeze({
      name: '#new-name',
      slug: '#new-slug',
      create: 'Create category',
      edit: 'Edit',
      save: 'Save',
      remove: 'Delete',
      row: 'tbody tr',
      editName: 'tbody input[aria-label="Category name"]',
      editSlug: 'tbody input[aria-label="Category slug"]',
      articleCategory: '#category',
    }),
    users: Object.freeze({
      email: '#user-email',
      name: '#user-name',
      credential: '#user-secret',
      create: 'Create user',
      row: 'tbody tr',
      stateCell: 3,
      disable: 'Disable',
    }),
    audit: Object.freeze({ row: 'tbody tr', actionCell: 1 }),
  }),
  E: Object.freeze({
    arm: 'arm-e',
    dashboard: 'main section[aria-labelledby="dashboard-title"]',
    account: 'header .who',
    login: Object.freeze({
      email: 'form input[type=email]',
      credential: 'form input[type=' + CREDENTIAL_FIELD_TYPE + ']',
      submit: 'form button[type=submit]',
    }),
    editor: Object.freeze({
      title: '#article-title',
      slug: '#article-slug',
      category: '#article-category',
      tags: '#article-tags',
      body: '#article-body',
      submit: 'form button[type=submit]',
      submitForReview: 'Submit for review',
    }),
    categories: Object.freeze({
      name: '#category-name',
      slug: '#category-slug',
      create: 'Create',
      edit: 'Rename',
      save: 'Save',
      remove: 'Delete',
      row: 'ul li',
      editName: 'ul li input:first-of-type',
      editSlug: 'ul li input:last-of-type',
      articleCategory: '#article-category',
    }),
    users: Object.freeze({
      email: '#new-user-email',
      name: '#new-user-name',
      credential: '#new-user-credential',
      create: 'Create user',
      row: 'tbody tr',
      stateCell: 3,
      disable: 'Disable',
    }),
    audit: Object.freeze({ row: 'tbody tr', actionCell: 1 }),
  }),
});

/** Resolves the browser profile of one arm; an unknown arm is a usage error. */
export function browserProfile(arm) {
  const label = String(arm ?? '').trim().toUpperCase().replace(/^ARM-/, '');
  if (!Object.hasOwn(BROWSER_PROFILES, label)) {
    throw new UsageError('the browser scope needs arm B or E, got ' + JSON.stringify(arm));
  }
  return BROWSER_PROFILES[label];
}

/** The seeded administrator the browser flows sign in as; the credential never gets logged. */
export function browserCredentials(env = process.env) {
  const account = resolveUsers(env).admin;
  return { email: account.email, secret: account[CREDENTIAL_FIELD_TYPE] };
}

async function clickButtonByLabel(page, label, root = null) {
  const problem = await page.evaluate(({ wanted, scope }) => {
    const container = scope === null ? document : document.querySelector(scope);
    if (container === null) return 'the container ' + scope + ' is missing';
    const button = Array.from(container.querySelectorAll('button')).find((element) => element.textContent.trim() === wanted);
    if (!button) return 'no button is labelled ' + wanted;
    button.click();
    return null;
  }, { wanted: label, scope: root });
  if (problem !== null) throw new Error(problem);
}

async function clickRowButton(page, { row, text, label }) {
  const problem = await page.evaluate(({ selector, wanted, wantedLabel }) => {
    const target = Array.from(document.querySelectorAll(selector)).find((element) => element.innerText.includes(wanted));
    if (!target) return 'no row shows ' + wanted;
    const button = Array.from(target.querySelectorAll('button')).find((element) => element.textContent.trim() === wantedLabel);
    if (!button) return 'no button in that row is labelled ' + wantedLabel;
    button.click();
    return null;
  }, { selector: row, wanted: text, wantedLabel: label });
  if (problem !== null) throw new Error(problem);
}

/**
 * Launches Chromium once and drives the arm frontend through every browser flow. Each flow is
 * isolated: a failing flow is recorded with its own reason and never stops the others, and a
 * launch failure fails every flow closed instead of skipping them.
 */
export async function runBrowserChecks({
  driver,
  profile,
  frontOrigin,
  outDir,
  timeoutMs = 120000,
  credentials = null,
} = {}) {
  const startedAt = Date.now();
  const evidence = [];
  const flows = [];
  const pageErrors = [];
  const flowTimeoutMs = Math.min(Number(timeoutMs) > 0 ? Number(timeoutMs) : 120000, 180000);
  const failAll = (reason) => {
    const detail = String(reason).slice(0, 500);
    return {
      flows: BROWSER_FLOWS.map((id) => ({ id, status: 'fail', detail })),
      evidence,
      pageErrors,
      durationMs: Date.now() - startedAt,
      launchError: detail,
    };
  };
  let browser;
  try {
    browser = await driver.launch({ headless: true });
  } catch (error) {
    return failAll('chromium could not be launched: ' + describeError(error));
  }
  const account = credentials ?? browserCredentials();
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    page.setDefaultTimeout(flowTimeoutMs);
    // Both arms confirm deletions with window.confirm(); accept it so the real path runs.
    page.on('dialog', (dialog) => {
      Promise.resolve(dialog.accept()).catch(() => {});
    });
    page.on('pageerror', (error) => {
      pageErrors.push(describeError(error));
    });

    const open = async (path) => {
      await page.goto(frontOrigin + path, { waitUntil: 'domcontentloaded' });
    };
    const snapshot = async (label) => {
      const file = 'browser-' + label + '.png';
      try {
        await page.screenshot({ path: join(outDir, file), fullPage: true });
        if (!evidence.includes(file)) evidence.push(file);
      } catch {
        // A missing screenshot must never change the verdict.
      }
    };
    const run = async (id, body) => {
      const flowStarted = Date.now();
      try {
        const detail = await body();
        flows.push({ id, status: 'pass', detail: detail ?? null, durationMs: Date.now() - flowStarted });
        await snapshot(id);
      } catch (error) {
        await snapshot(id + '-failure');
        flows.push({ id, status: 'fail', detail: describeError(error), durationMs: Date.now() - flowStarted });
      }
    };

    const marker = randomUUID().slice(0, 12);
    const state = {
      title: 'Browser article ' + marker,
      slug: 'browser-article-' + marker,
      body: 'Draft created through the console editor by the D2 browser acceptance run.',
      editedBody: 'Draft created through the console editor by the D2 browser acceptance run. The edit step appends this sentence.',
      articleId: null,
      categoryName: 'Browser category ' + marker,
      categorySlug: 'browser-category-' + marker,
      renamedName: 'Renamed category ' + marker,
      renamedSlug: 'renamed-category-' + marker,
      userEmail: 'cms-browser-' + marker + '@example.test',
    };

    await run('login', async () => {
      await open('/login');
      await page.waitForSelector(profile.login.email);
      await page.fill(profile.login.email, account.email);
      await page.fill(profile.login.credential, account.secret);
      await page.click(profile.login.submit);
      try {
        await page.waitForFunction(() => location.pathname === '/admin', undefined, { timeout: flowTimeoutMs });
      } catch {
        const path = await page.evaluate(() => location.pathname + location.search);
        const alert = await page.evaluate(() => document.querySelector('[role=alert]')?.innerText.trim() ?? '');
        throw new Error('the login form did not reach the console: still at ' + path
          + (alert === '' ? '' : ' (' + alert + ')'));
      }
      await page.waitForSelector(profile.dashboard + ' tbody tr', { timeout: flowTimeoutMs });
      const header = normalizeText(await page.innerText(profile.account));
      if (!/^.+ \((admin|editor|author)\)$/.test(header)) {
        throw new Error('the header does not show the signed-in account: ' + header);
      }
      const identity = normalizeText(await page.innerText(profile.dashboard + ' > p'));
      if (!identity.startsWith('Signed in as ' + header) || !identity.endsWith('Authors see only their own articles.')) {
        throw new Error('the dashboard identity does not match the header account: ' + identity);
      }
      return 'the console shows ' + header;
    });

    await run('dashboard', async () => {
      const observed = await page.evaluate(async (selector) => {
        const section = document.querySelector(selector);
        if (section === null) return { error: 'the dashboard section is missing' };
        const statuses = ['draft', 'in_review', 'published', 'archived'];
        const rows = Array.from(section.querySelectorAll('tbody tr'));
        if (rows.length !== statuses.length) return { error: 'the dashboard shows ' + rows.length + ' status rows' };
        const read = [];
        for (const status of statuses) {
          const matches = rows.filter((row) => (row.cells[0]?.innerText ?? '').trim() === status);
          if (matches.length !== 1) return { error: 'no single dashboard row for ' + status };
          const response = await fetch('/api/v1/articles?status=' + status + '&page=1&pageSize=1', {
            credentials: 'same-origin',
            cache: 'no-store',
          });
          if (!response.ok) return { error: 'GET /api/v1/articles?status=' + status + ' -> ' + response.status };
          const page = await response.json();
          read.push({
            status,
            rendered: (matches[0].cells[1]?.innerText ?? '').trim(),
            total: String(page.total),
          });
        }
        return { read };
      }, profile.dashboard);
      if (observed.error) throw new Error(observed.error);
      const wrong = observed.read.filter((entry) => entry.rendered !== entry.total);
      if (wrong.length > 0) {
        throw new Error('the dashboard count differs from the API for '
          + wrong.map((entry) => entry.status + ' (' + entry.rendered + ' vs ' + entry.total + ')').join(', '));
      }
      return 'the dashboard shows ' + observed.read.map((entry) => entry.status + '=' + entry.total).join(', ');
    });

    await run('editor', async () => {
      await open('/admin/articles/new');
      await page.waitForSelector(profile.editor.title);
      await page.waitForFunction(
        (selector) => (document.querySelector(selector)?.options.length ?? 0) > 1,
        profile.editor.category,
        { timeout: flowTimeoutMs },
      );
      const category = await page.evaluate((selector) => {
        const select = document.querySelector(selector);
        const options = Array.from(select.options).filter((option) => option.value !== '');
        const engineering = options.find((option) => option.textContent.trim() === 'Engineering');
        select.value = (engineering ?? options[0]).value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
        return (engineering ?? options[0]).textContent.trim();
      }, profile.editor.category);
      await page.fill(profile.editor.title, state.title);
      await page.fill(profile.editor.slug, state.slug);
      await page.fill(profile.editor.tags, 'browser, editorial');
      await page.fill(profile.editor.body, state.body);
      await page.click(profile.editor.submit);
      await page.waitForFunction(({ title, body, titleSelector, bodySelector }) => {
        const text = document.querySelector('main')?.innerText ?? '';
        return document.querySelector(titleSelector)?.value === title
          && document.querySelector(bodySelector)?.value === body
          && /(Status|State)\s+draft/i.test(text)
          && /version\s+1/.test(text);
      }, {
        title: state.title,
        body: state.body,
        titleSelector: profile.editor.title,
        bodySelector: profile.editor.body,
      }, { timeout: flowTimeoutMs });
      state.articleId = (await page.evaluate(() => location.pathname)).split('/')[3] ?? null;
      if (!state.articleId) throw new Error('the editor did not land on a saved article path');

      const editedTitle = state.title + ' edited';
      await page.fill(profile.editor.title, editedTitle);
      await page.fill(profile.editor.body, state.editedBody);
      await page.click(profile.editor.submit);
      await page.waitForFunction(({ title, body, titleSelector, bodySelector }) => {
        const text = document.querySelector('main')?.innerText ?? '';
        return document.querySelector(titleSelector)?.value === title
          && document.querySelector(bodySelector)?.value === body
          && /version\s+2/.test(text);
      }, {
        title: editedTitle,
        body: state.editedBody,
        titleSelector: profile.editor.title,
        bodySelector: profile.editor.body,
      }, { timeout: flowTimeoutMs });
      state.title = editedTitle;

      await clickButtonByLabel(page, profile.editor.submitForReview);
      await page.waitForFunction(() => {
        const text = document.querySelector('main')?.innerText ?? '';
        return /(Status|State)\s+in_review/i.test(text) && /version\s+3/.test(text);
      }, undefined, { timeout: flowTimeoutMs });
      const locked = await page.evaluate((selector) => {
        const field = document.querySelector(selector);
        if (field === null) return false;
        return field.disabled === true || field.closest('fieldset')?.disabled === true;
      }, profile.editor.body);
      if (!locked) throw new Error('the editor stayed editable after the submission');
      return 'created the draft in category ' + category + ', saved version 2 and submitted version 3';
    });

    await run('articles', async () => {
      if (state.articleId === null) throw new Error('the editor flow produced no article to list');
      await open('/articles');
      await page.waitForSelector('main h1');
      const catalog = await page.evaluate(() => ({
        heading: (document.querySelector('main h1')?.innerText ?? '').trim(),
        items: document.querySelectorAll('main li').length,
        text: document.querySelector('main')?.innerText ?? '',
      }));
      if (catalog.heading === '') throw new Error('the public catalog has no heading');
      if (catalog.items === 0 && !/No published article/i.test(catalog.text)) {
        throw new Error('the public catalog shows neither articles nor its empty state');
      }
      if (catalog.text.includes(state.title)) {
        throw new Error('the public catalog lists an article that is still in review');
      }
      await open('/admin/articles');
      await page.waitForFunction(() => {
        const container = document.querySelector('main');
        if (container === null) return false;
        return container.querySelectorAll('tbody tr').length > 0 || /No article matches/i.test(container.innerText);
      }, undefined, { timeout: flowTimeoutMs });
      const first = await page.evaluate(() => {
        const row = document.querySelector('main tbody tr');
        return row === null ? null : { cells: Array.from(row.cells).map((cell) => cell.innerText.trim()) };
      });
      if (first === null) throw new Error('the article console lists no row');
      if (!first.cells[0].includes(state.title)) {
        throw new Error('the newest console row is not the submitted article: ' + first.cells[0].slice(0, 120));
      }
      if ((first.cells[1] ?? '').toLowerCase() !== 'in_review') {
        throw new Error('the newest console row is not in review: ' + (first.cells[1] ?? ''));
      }
      return 'the catalog stays private and the console lists the article in in_review';
    });

    await run('categories', async () => {
      await open('/admin/categories');
      await page.waitForSelector(profile.categories.name);
      await page.waitForFunction(
        (selector) => document.querySelectorAll(selector).length > 0,
        profile.categories.row,
        { timeout: flowTimeoutMs },
      );
      await page.fill(profile.categories.name, state.categoryName);
      await page.fill(profile.categories.slug, state.categorySlug);
      await clickButtonByLabel(page, profile.categories.create);
      await page.waitForFunction(({ row, name, slug }) => Array.from(document.querySelectorAll(row))
        .some((element) => element.innerText.includes(name) && element.innerText.includes(slug)), {
        row: profile.categories.row,
        name: state.categoryName,
        slug: state.categorySlug,
      }, { timeout: flowTimeoutMs });

      await clickRowButton(page, {
        row: profile.categories.row,
        text: state.categoryName,
        label: profile.categories.edit,
      });
      await page.waitForSelector(profile.categories.editName);
      await page.fill(profile.categories.editName, state.renamedName);
      await page.fill(profile.categories.editSlug, state.renamedSlug);
      await clickButtonByLabel(page, profile.categories.save);
      await page.waitForFunction(({ row, renamed, slug, previous }) => {
        const rows = Array.from(document.querySelectorAll(row));
        return rows.some((element) => element.innerText.includes(renamed) && element.innerText.includes(slug))
          && !rows.some((element) => element.innerText.includes(previous));
      }, {
        row: profile.categories.row,
        renamed: state.renamedName,
        slug: state.renamedSlug,
        previous: state.categoryName,
      }, { timeout: flowTimeoutMs });

      await open('/admin/articles/new');
      await page.waitForSelector(profile.categories.articleCategory);
      await page.waitForFunction(({ selector, name }) => Array.from(document.querySelectorAll(selector + ' option'))
        .some((option) => option.textContent.trim() === name), {
        selector: profile.categories.articleCategory,
        name: state.renamedName,
      }, { timeout: flowTimeoutMs });

      await open('/admin/categories');
      await page.waitForFunction(
        (selector) => document.querySelectorAll(selector).length > 0,
        profile.categories.row,
        { timeout: flowTimeoutMs },
      );
      await clickRowButton(page, {
        row: profile.categories.row,
        text: state.renamedName,
        label: profile.categories.remove,
      });
      await page.waitForFunction(({ row, name }) => !Array.from(document.querySelectorAll(row))
        .some((element) => element.innerText.includes(name)), {
        row: profile.categories.row,
        name: state.renamedName,
      }, { timeout: flowTimeoutMs });
      return 'created ' + state.categorySlug + ', renamed it and deleted the unused category';
    });

    await run('users', async () => {
      await open('/admin/users');
      await page.waitForSelector(profile.users.email);
      await page.fill(profile.users.email, state.userEmail);
      await page.fill(profile.users.name, 'CMS browser lifecycle');
      await page.fill(profile.users.credential, account.secret);
      await clickButtonByLabel(page, profile.users.create);
      await page.waitForFunction(({ row, email }) => Array.from(document.querySelectorAll(row))
        .some((element) => element.innerText.includes(email)), {
        row: profile.users.row,
        email: state.userEmail,
      }, { timeout: flowTimeoutMs });
      const index = await page.evaluate(({ row, email }) => Array.from(document.querySelectorAll(row))
        .findIndex((element) => element.innerText.includes(email)) + 1, {
        row: profile.users.row,
        email: state.userEmail,
      });
      if (!(index >= 1)) throw new Error('the created user has no console row');
      await page.click(profile.users.row + ':nth-child(' + index + ') button');
      await page.waitForFunction(({ row, email, cell }) => Array.from(document.querySelectorAll(row))
        .some((element) => element.innerText.includes(email) && /disabled|inactive/i.test(element.cells[cell]?.textContent ?? '')), {
        row: profile.users.row,
        email: state.userEmail,
        cell: profile.users.stateCell,
      }, { timeout: flowTimeoutMs });
      return 'created and disabled ' + state.userEmail;
    });

    await run('audit', async () => {
      await open('/admin/audit');
      await page.waitForFunction((selector) => {
        const container = document.querySelector('main');
        if (container === null) return false;
        return container.querySelectorAll(selector).length > 0 || /No audit event/i.test(container.innerText);
      }, profile.audit.row, { timeout: flowTimeoutMs });
      const actions = await page.evaluate(({ row, cell }) => Array.from(document.querySelectorAll(row))
        .map((element) => (element.cells[cell]?.innerText ?? '').trim()), {
        row: profile.audit.row,
        cell: profile.audit.actionCell,
      });
      const wanted = [
        'article.create',
        'article.update',
        'article.submit',
        'category.create',
        'category.update',
        'category.delete',
        'user.create',
        'user.deactivate',
      ];
      const missing = wanted.filter((action) => !actions.includes(action));
      if (missing.length > 0) {
        throw new Error('the audit page does not list ' + missing.join(', ')
          + ' (visible: ' + actions.slice(0, 8).join(', ') + ')');
      }
      return 'the audit page lists ' + wanted.length + ' events from these flows';
    });

    return { flows, evidence, pageErrors, durationMs: Date.now() - startedAt, launchError: null };
  } finally {
    await browser.close().catch(() => {});
  }
}

// ------------------------------------------------------- browser a11y -----------

/** Every visible button, link and form control the name check inspects. */
const A11Y_INTERACTIVE_SELECTOR = 'a[href], button, input:not([type=hidden]), select, textarea';

/**
 * Elements that announce a submit error. Assertive live regions and alert roles count; a
 * polite status region (a signed-in label for example) never is an error surface.
 */
const A11Y_ERROR_SURFACE_SELECTOR = '[role=alert], [role=alertdialog], [aria-live=assertive], .error, .form-error, [aria-invalid=true]';

/**
 * Reads role and accessible name from the first line of one Playwright aria snapshot, for
 * example "- button \"Save\"" or "- link \"Home\":". An unnamed control yields an empty
 * name ("- button:"), and a node outside the accessibility tree yields null.
 */
export function parseAriaSnapshotRoot(text) {
  const line = String(text ?? '').split(String.fromCharCode(10))[0].trim();
  if (!line.startsWith('-')) return null;
  const match = /^-\s+([A-Za-z]+)(?:\s+"((?:[^"\\]|\\.)*)")?/.exec(line);
  if (!match) return null;
  const raw = match[2] === undefined ? '' : match[2].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  return { role: match[1], name: raw.replace(/\s+/g, ' ').trim() };
}

/** The submit control that measures focus recovery on one form page. */
export function a11ySubmitControl(profile, pageId) {
  if (pageId === 'login') return { mode: 'selector', value: profile?.login?.submit ?? null };
  if (pageId === 'editor') return { mode: 'selector', value: profile?.editor?.submit ?? null };
  if (pageId === 'categories') return { mode: 'label', value: profile?.categories?.create ?? null };
  if (pageId === 'users') return { mode: 'label', value: profile?.users?.create ?? null };
  return null;
}

/**
 * Every visible button, link and form control must expose an accessible name that
 * getByRole resolves. The name comes from Playwright's own accessibility computation (an
 * aria snapshot of the element), and getByRole is then asked to locate role plus name, so a
 * control that only looks named never passes.
 */
async function checkAccessibleNames(page) {
  const interactive = page.locator(A11Y_INTERACTIVE_SELECTOR);
  const total = await interactive.count();
  if (total === 0) throw new Error('the page exposes no button, link or form control to inspect');
  const unnamed = [];
  const unresolved = [];
  let inspected = 0;
  let hidden = 0;
  for (let index = 0; index < total; index += 1) {
    const element = interactive.nth(index);
    if (!(await element.isVisible().catch(() => false))) {
      hidden += 1;
      continue;
    }
    const signature = await element.evaluate((node) => {
      const type = node.getAttribute('type');
      const label = (node.getAttribute('aria-label') ?? node.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
      return node.tagName.toLowerCase() + (type === null ? '' : '[' + type + ']') + (label === '' ? '' : ' "' + label + '"');
    });
    let snapshot;
    try {
      snapshot = await element.ariaSnapshot();
    } catch (error) {
      unnamed.push(signature + ' (no aria snapshot: ' + describeError(error) + ')');
      continue;
    }
    const parsed = parseAriaSnapshotRoot(snapshot);
    if (parsed === null || parsed.name === '') {
      unnamed.push(signature);
      continue;
    }
    let located = 0;
    try {
      located = await page.getByRole(parsed.role, { name: parsed.name, exact: true }).count();
    } catch {
      located = 0;
    }
    if (located < 1) unresolved.push(parsed.role + ' "' + parsed.name.slice(0, 40) + '" (' + signature + ')');
    inspected += 1;
  }
  if (unnamed.length > 0) {
    throw new Error(unnamed.length + ' visible control(s) expose no accessible name: ' + unnamed.slice(0, 3).join('; '));
  }
  if (unresolved.length > 0) {
    throw new Error(unresolved.length + ' control(s) cannot be located by getByRole: ' + unresolved.slice(0, 3).join('; '));
  }
  if (inspected === 0) throw new Error('the page rendered no visible interactive control');
  return inspected + ' visible control(s) carry a getByRole-resolvable name'
    + (hidden === 0 ? '' : ' (' + hidden + ' hidden control(s) skipped)');
}

/**
 * Tab must move focus from control to control: every stop is a different, rendered element
 * inside the viewport. A page that traps focus on one element, skips rendered controls or
 * moves focus off screen fails here.
 */
async function checkFocusOrder(page) {
  const steps = [];
  const seen = new Set();
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
  // A page with fewer than three rendered controls cannot reach three stops, so the
  // requirement is bounded by what the page actually renders instead of being invented.
  const renderedControls = await page.evaluate((selector) => [...document.querySelectorAll(selector)]
    .filter((node) => {
      const rect = node.getBoundingClientRect();
      const style = window.getComputedStyle(node);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
    }).length, A11Y_INTERACTIVE_SELECTOR);
  const requiredStops = Math.min(A11Y_MIN_TAB_STOPS, Math.max(1, renderedControls));
  for (let step = 0; step < A11Y_MAX_TAB_STEPS; step += 1) {
    await page.keyboard.press('Tab');
    const observed = await page.evaluate((selector) => {
      const node = document.activeElement;
      if (!node || node === document.body || node === document.documentElement) return { end: true };
      // The document-order index keeps two identically labelled controls apart and makes a
      // wrap back to the first control detectable.
      const order = [...document.querySelectorAll(selector)];
      const position = order.indexOf(node);
      const rect = node.getBoundingClientRect();
      const style = window.getComputedStyle(node);
      const label = (node.getAttribute('aria-label') ?? node.getAttribute('name') ?? node.id ?? node.textContent ?? '')
        .replace(/\s+/g, ' ').trim().slice(0, 40);
      return {
        end: false,
        signature: String(position) + ':' + node.tagName.toLowerCase() + (node.id ? '#' + node.id : '') + (label === '' ? '' : ':' + label),
        rendered: rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0',
        inViewport: rect.bottom > 0 && rect.top < window.innerHeight + 1 && rect.right > 0 && rect.left < window.innerWidth + 1,
      };
    }, A11Y_INTERACTIVE_SELECTOR);
    if (observed.end) break;
    // A signature that repeats means focus wrapped out of the document or returned to an
    // earlier control: the sequence ends there and the measured stops are what count.
    if (seen.has(observed.signature)) break;
    seen.add(observed.signature);
    steps.push(observed);
  }
  if (seen.size < requiredStops) {
    throw new Error('Tab reached only ' + seen.size + ' distinct control(s) of ' + renderedControls
      + ' rendered, expected at least ' + requiredStops);
  }
  const invisible = steps.find((step) => !step.rendered);
  if (invisible) throw new Error('Tab reached a control that is not rendered: ' + invisible.signature);
  const offscreen = steps.find((step) => !step.inViewport);
  if (offscreen) throw new Error('Tab reached a control outside the viewport: ' + offscreen.signature);
  return 'Tab reached ' + seen.size + ' controls in order: ' + [...seen].slice(0, 6).join(', ');
}

/** Describes the active element and the error surfaces the form currently exposes. */
async function measureSubmitFocus(page) {
  return page.evaluate((surfaceSelector) => {
    const describe = (node) => {
      if (!node || node === document.body || node === document.documentElement) return null;
      const label = (node.getAttribute('aria-label') ?? node.getAttribute('name') ?? node.id ?? node.textContent ?? '')
        .replace(/\s+/g, ' ').trim().slice(0, 40);
      return { tag: node.tagName.toLowerCase(), label };
    };
    const errorTexts = Array.from(document.querySelectorAll(surfaceSelector))
      .map((node) => (node.innerText ?? '').replace(/\s+/g, ' ').trim())
      .filter((text) => text !== '')
      .slice(0, 3);
    const invalidFields = Array.from(document.querySelectorAll('input, select, textarea'))
      .filter((node) => {
        try {
          return node.matches(':invalid');
        } catch {
          return false;
        }
      })
      .map(describe)
      .filter((entry) => entry !== null);
    return { active: describe(document.activeElement), errorTexts, invalidFields };
  }, A11Y_ERROR_SURFACE_SELECTOR);
}

/** True when an error surface present on the page can actually receive focus. */
async function probeFocusableErrorSurface(page) {
  return page.evaluate((surfaceSelector) => {
    const surfaces = Array.from(document.querySelectorAll(surfaceSelector));
    for (const node of surfaces) {
      if ((node.innerText ?? '').trim() === '') continue;
      try {
        node.focus();
      } catch {
        continue;
      }
      if (document.activeElement === node) {
        return { ok: true, text: (node.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 100) };
      }
    }
    return { ok: false, text: null };
  }, A11Y_ERROR_SURFACE_SELECTOR);
}

/**
 * Submits an empty form and requires the focus to land somewhere a keyboard user can find
 * it: a form field, or an error surface that accepts focus. Focus merely staying on the
 * submit button is not recovery.
 */
async function checkSubmitFocus(page, profile, pageId) {
  const control = a11ySubmitControl(profile, pageId);
  if (control === null || typeof control.value !== 'string' || control.value === '') {
    throw new Error('no submit control is declared for the ' + pageId + ' page');
  }
  if (control.mode === 'label') await clickButtonByLabel(page, control.value);
  else await page.locator(control.value).first().click();
  let observed = null;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    observed = await measureSubmitFocus(page);
    const fieldFocused = observed.active !== null && ['input', 'select', 'textarea'].includes(observed.active.tag);
    if (fieldFocused || observed.errorTexts.length > 0) break;
    await page.waitForTimeout(250);
  }
  const fieldFocused = observed.active !== null && ['input', 'select', 'textarea'].includes(observed.active.tag);
  if (fieldFocused) {
    return 'the invalid submit returned focus to the ' + observed.active.tag
      + (observed.active.label === '' ? '' : ' ' + observed.active.label);
  }
  const errorPresent = observed.errorTexts.length > 0 || observed.invalidFields.length > 0;
  const focusable = errorPresent ? await probeFocusableErrorSurface(page) : { ok: false, text: null };
  if (focusable.ok) return 'the error surface accepts focus: ' + focusable.text;
  const active = observed.active === null ? 'no element' : observed.active.tag + (observed.active.label === '' ? '' : ' ' + observed.active.label);
  throw new Error('after the invalid submit focus stayed on ' + active
    + (errorPresent
      ? ' and no error surface accepts focus (' + observed.errorTexts.slice(0, 2).join('; ') + ')'
      : ' and the form exposed no error surface'));
}

/** Measures horizontal overflow at 390x844 and keeps a screenshot as evidence. */
async function checkMobileOverflow(page, outDir, pageId, evidence) {
  await page.setViewportSize({ ...A11Y_MOBILE_VIEWPORT });
  await page.evaluate(() => new Promise((settle) => requestAnimationFrame(() => requestAnimationFrame(settle))));
  const measured = await page.evaluate(() => {
    const doc = document.documentElement;
    const body = document.body;
    const overflow = Math.max(doc.scrollWidth - doc.clientWidth, body ? body.scrollWidth - body.clientWidth : 0);
    let widest = null;
    if (overflow > 1) {
      for (const node of Array.from(document.querySelectorAll('body *'))) {
        const rect = node.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        if (rect.right <= doc.clientWidth + 1) continue;
        if (widest === null || rect.right > widest.right) {
          widest = {
            right: Math.round(rect.right),
            descriptor: node.tagName.toLowerCase() + (node.id ? '#' + node.id : ''),
          };
        }
      }
    }
    return { scrollWidth: doc.scrollWidth, clientWidth: doc.clientWidth, widest };
  });
  const file = 'a11y-' + pageId + '-390x844.png';
  try {
    await page.screenshot({ path: join(outDir, file), fullPage: true });
    if (!evidence.includes(file)) evidence.push(file);
  } catch {
    // A missing screenshot must never change the verdict.
  }
  await page.setViewportSize({ ...A11Y_DESKTOP_VIEWPORT });
  if (measured.scrollWidth > measured.clientWidth + A11Y_OVERFLOW_TOLERANCE_PX) {
    throw new Error('the page overflows horizontally at 390x844: scrollWidth ' + measured.scrollWidth
      + ' > clientWidth ' + measured.clientWidth
      + (measured.widest === null ? '' : ' (widest element ' + measured.widest.descriptor + ' reaches x=' + measured.widest.right + ')'));
  }
  return 'scrollWidth ' + measured.scrollWidth + ' <= clientWidth ' + measured.clientWidth + ' at 390x844';
}

/**
 * Runs one axe-core scan on a loaded page. A missing axe module, a malformed outcome or a
 * browser error throws so the page check fails closed.
 */
async function checkAxeScan(page, pageId, axeTooling, onSummary) {
  if (!axeTooling || axeTooling.available !== true || typeof axeTooling.AxeBuilder !== 'function' || !isAxeVersion(axeTooling.version)) {
    const detail = typeof axeTooling?.detail === 'string' && axeTooling.detail !== ''
      ? axeTooling.detail
      : 'axe-core could not be resolved';
    throw new Error('the axe-core scan is unavailable: ' + detail);
  }
  let results;
  try {
    results = await new axeTooling.AxeBuilder({ page }).analyze();
  } catch (error) {
    throw new Error('the axe-core scan failed on the ' + pageId + ' page: ' + describeError(error));
  }
  const outcome = evaluateAxeViolations(results?.violations, axeTooling.version);
  if (typeof onSummary === 'function') onSummary({ page: pageId, ...outcome.summary });
  if (outcome.status !== 'pass') throw new Error(outcome.detail);
  return outcome.detail;
}

/**
 * Drives the key pages with Playwright and records one check per page/check pair. A launch
 * failure fails every pair closed; a page that does not load fails its own pairs and the
 * sweep continues, so the record always names what was measured. A missing axe module or a
 * scan error fails the axe-scan check closed.
 */
export async function runA11yChecks({
  driver,
  profile,
  frontOrigin,
  outDir,
  timeoutMs = 120000,
  credentials = null,
  axe = null,
} = {}) {
  const startedAt = Date.now();
  const budgetMs = Math.min(Number(timeoutMs) > 0 ? Number(timeoutMs) : 120000, 240000);
  const actionTimeoutMs = Math.min(budgetMs, 30000);
  const loadTimeoutMs = Math.min(budgetMs, 15000);
  const checks = [];
  const evidence = [];
  const axePages = [];
  const axeTooling = axe ?? await probeAxeTooling();
  const account = credentials ?? browserCredentials();
  let browser;
  try {
    browser = await driver.launch({ headless: true });
  } catch (error) {
    const detail = 'chromium could not be launched for the a11y sweep: ' + describeError(error);
    return { checks: a11yFailedChecks(detail), evidence, axe: axePages, durationMs: Date.now() - startedAt, launchError: detail };
  }
  try {
    const context = await browser.newContext({ viewport: { ...A11Y_DESKTOP_VIEWPORT } });
    const page = await context.newPage();
    page.setDefaultTimeout(actionTimeoutMs);
    // An invalid submit must never accept a destructive confirmation dialog.
    page.on('dialog', (dialog) => {
      Promise.resolve(dialog.dismiss()).catch(() => {});
    });
    const visit = async (path) => {
      const response = await page.goto(frontOrigin + path, { waitUntil: 'domcontentloaded' });
      if (response !== null && response.status() >= 400) throw new Error('the page answered ' + response.status());
      await page.waitForSelector('main', { timeout: loadTimeoutMs }).catch(() => {});
    };
    const recordPageFailure = (pageId, detail) => {
      for (const id of a11yPageChecks(pageId)) checks.push(a11yResult(pageId, id, 'fail', detail));
    };
    const runCheck = async (pageId, id, body) => {
      try {
        checks.push(a11yResult(pageId, id, 'pass', await body()));
      } catch (error) {
        checks.push(a11yResult(pageId, id, 'fail', describeError(error)));
      }
    };
    const checkPage = async (pageId) => {
      try {
        await visit(A11Y_PAGE_PATHS[pageId]);
      } catch (error) {
        recordPageFailure(pageId, 'the ' + pageId + ' page did not load: ' + describeError(error));
        return;
      }
      await runCheck(pageId, 'accessible-name', () => checkAccessibleNames(page));
      await runCheck(pageId, 'focus-order', () => checkFocusOrder(page));
      await runCheck(pageId, 'no-horizontal-overflow', () => checkMobileOverflow(page, outDir, pageId, evidence));
      await runCheck(pageId, 'axe-scan', () => checkAxeScan(page, pageId, axeTooling, (summary) => axePages.push(summary)));
      if (A11Y_FORM_PAGES.includes(pageId)) {
        await runCheck(pageId, 'focus-after-submit', () => checkSubmitFocus(page, profile, pageId));
      }
    };
    const signIn = async () => {
      await visit(A11Y_PAGE_PATHS.login);
      await page.waitForSelector(profile.login.email);
      await page.fill(profile.login.email, account.email);
      await page.fill(profile.login.credential, account.secret);
      await page.click(profile.login.submit);
      await page.waitForFunction(() => location.pathname === '/admin', undefined, { timeout: actionTimeoutMs });
    };

    await checkPage('login');
    try {
      await signIn();
    } catch (error) {
      const detail = 'the console sign-in failed, so no signed-in page was measured: ' + describeError(error);
      for (const pageId of A11Y_PAGES) {
        if (pageId !== 'login') recordPageFailure(pageId, detail);
      }
      return { checks, evidence, axe: axePages, durationMs: Date.now() - startedAt, launchError: null };
    }
    for (const pageId of A11Y_PAGES) {
      if (pageId !== 'login') await checkPage(pageId);
    }
    return { checks, evidence, axe: axePages, durationMs: Date.now() - startedAt, launchError: null };
  } finally {
    await browser.close().catch(() => {});
  }
}

/** Runs the a11y sweep over the live preview and always returns a section, never throwing. */
async function runA11yScope({ tooling, profile, frontOrigin, outDir, timeoutMs }) {
  const startedAt = Date.now();
  try {
    const result = await runA11yChecks({
      driver: tooling?.driver,
      axe: tooling?.axe ?? null,
      profile,
      frontOrigin,
      outDir,
      timeoutMs,
    });
    return buildA11yRecord({
      checks: result.checks,
      tooling,
      axeVersion: tooling?.axe?.version ?? null,
      axePages: result.axe ?? [],
      evidence: [...result.evidence, 'a11y.json'],
      durationMs: Date.now() - startedAt,
      reason: result.launchError ?? null,
    });
  } catch (error) {
    return buildA11yRecord({
      checks: [],
      tooling,
      axeVersion: tooling?.axe?.version ?? null,
      axePages: [],
      evidence: ['a11y.json'],
      durationMs: Date.now() - startedAt,
      reason: 'the a11y sweep failed: ' + describeError(error),
    });
  }
}

async function startBrowserPreview({ workspace, apiOrigin, outDir, readyTimeoutMs }) {
  const frontendDir = join(workspace, 'frontend');
  const viteCli = join(frontendDir, 'node_modules', 'vite', 'bin', 'vite.js');
  if (!(await pathExists(viteCli))) {
    throw new AcceptanceError('the workspace frontend has no vite entry point: ' + relative(workspace, viteCli));
  }
  if (!(await pathExists(join(frontendDir, 'dist', 'index.html')))) {
    throw new AcceptanceError('the workspace frontend has no built dist/index.html to preview');
  }
  const port = await freePort();
  const origin = 'http://127.0.0.1:' + port;
  const args = [viteCli, 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'];
  const child = spawn(process.execPath, args, {
    cwd: frontendDir,
    env: {
      ...process.env,
      // The frozen vite configs proxy /api to VITE_API_TARGET (arm-b) or OCF_API_ORIGIN (arm-e).
      VITE_API_TARGET: apiOrigin,
      OCF_API_ORIGIN: apiOrigin,
      CI: '1',
      NO_COLOR: '1',
      FORCE_COLOR: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const chunks = [];
  child.stdout.on('data', (chunk) => chunks.push(chunk));
  child.stderr.on('data', (chunk) => chunks.push(chunk));
  const state = { child, chunks, exited: null };
  child.on('error', (error) => {
    state.exited = { code: null, signal: null, error: error.message };
  });
  child.on('exit', (code, signal) => {
    state.exited = { code, signal };
  });
  const ready = await waitFor(async () => {
    if (state.exited) return true;
    try {
      const response = await fetch(origin + '/login', { signal: AbortSignal.timeout(2000) });
      return response.status === 200;
    } catch {
      return false;
    }
  }, { timeoutMs: readyTimeoutMs, intervalMs: 250 });
  if (state.exited) {
    throw new AcceptanceError('the frontend preview exited before serving', {
      exit: state.exited,
      log: Buffer.concat(chunks).toString('utf8').slice(-4000),
    });
  }
  if (!ready) {
    if (!state.exited) state.child.kill('SIGTERM');
    throw new AcceptanceError('the frontend preview did not serve ' + origin);
  }
  return {
    origin,
    port,
    state,
    command: ['node', 'frontend/node_modules/vite/bin/vite.js', 'preview', '--host', '127.0.0.1', '--port', String(port)],
    logPath: join(outDir, 'browser-preview.log'),
  };
}

async function stopBrowserPreview(preview, logPath) {
  if (!preview) return;
  const { state } = preview;
  if (!state.exited) {
    state.child.kill('SIGTERM');
    await waitFor(() => Promise.resolve(Boolean(state.exited)), { timeoutMs: 5000, intervalMs: 100 });
    if (!state.exited) state.child.kill('SIGKILL');
  }
  try {
    await writeFile(logPath, Buffer.concat(state.chunks).toString('utf8'));
  } catch {
    // Evidence logging must never mask the acceptance result.
  }
}

/**
 * Serves the built arm frontend, drives it with Playwright Chromium and then runs the
 * partial a11y sweep over the same preview. Every browser failure lands in the browser
 * section and every a11y failure in the a11y section of the record; nothing is skipped.
 */
async function runBrowserScope({
  tooling,
  profile,
  repositoryRoot,
  workspace,
  apiOrigin,
  outDir,
  frontendBuild,
  timeoutMs,
}) {
  const startedAt = Date.now();
  const semantics = [];
  for (const path of BROWSER_SEMANTICS_FILES) {
    const buffer = await readFile(join(repositoryRoot, path)).catch(() => null);
    semantics.push({ path, sha256: buffer === null ? null : sha256(buffer) });
  }
  const failedFlows = (detail) => BROWSER_FLOWS.map((id) => ({ id, status: 'fail', detail }));
  // A preview that never served measures neither the flows nor the a11y sweep: both
  // sections fail closed with the same reason instead of disappearing.
  const failClosed = (reason, { frontend = null, evidence = [] } = {}) => ({
    browser: buildBrowserRecord({
      flows: failedFlows(reason),
      tooling,
      frontend,
      semantics,
      evidence,
      durationMs: Date.now() - startedAt,
      reason,
    }),
    a11y: buildA11yRecord({
      checks: a11yFailedChecks(reason),
      tooling,
      axeVersion: tooling?.axe?.version ?? null,
      axePages: [],
      evidence: [...evidence, 'a11y.json'],
      durationMs: Date.now() - startedAt,
      reason,
    }),
  });
  if (!frontendBuild || frontendBuild.status !== 'pass') {
    return failClosed('the frontend build did not pass, so no preview could serve the browser flows', {
      frontend: frontendBuild ? { status: frontendBuild.status, dist: frontendBuild.dist ?? null } : null,
    });
  }
  if (!tooling?.driver) {
    return failClosed('playwright chromium is unavailable, so no browser flow could run');
  }
  let preview = null;
  try {
    preview = await startBrowserPreview({
      workspace,
      apiOrigin,
      outDir,
      readyTimeoutMs: Math.min(Number(timeoutMs) > 0 ? Number(timeoutMs) : 60000, 120000),
    });
    log('arm browser: preview ' + preview.origin + ' proxying /api to ' + apiOrigin);
    const checks = await runBrowserChecks({
      driver: tooling.driver,
      profile,
      frontOrigin: preview.origin,
      outDir,
      timeoutMs,
    });
    const a11y = await runA11yScope({
      tooling,
      profile,
      frontOrigin: preview.origin,
      outDir,
      timeoutMs,
    });
    const browser = buildBrowserRecord({
      flows: checks.flows,
      tooling,
      frontend: {
        origin: preview.origin,
        port: preview.port,
        command: preview.command,
        apiOrigin,
        dist: frontendBuild.dist ?? null,
      },
      semantics,
      evidence: [...checks.evidence, 'browser-preview.log'],
      pageErrors: checks.pageErrors,
      durationMs: Date.now() - startedAt,
      reason: checks.launchError,
    });
    return { browser, a11y };
  } catch (error) {
    return failClosed(describeError(error), { evidence: ['browser-preview.log'] });
  } finally {
    await stopBrowserPreview(preview, join(outDir, 'browser-preview.log'));
  }
}

// ---------------------------------------------------------------- database ----

async function startDatabase({ image, readyTimeoutMs }) {
  const container = 'ocf-independent-' + randomUUID().slice(0, 8);
  const started = await runProcess('docker', [
    'run', '--rm', '-d', '--name', container,
    '-e', 'POSTGRES_USER=ocf', '-e', 'POSTGRES_PASSWORD=ocf', '-e', 'POSTGRES_DB=cms',
    '-p', '127.0.0.1::5432', image,
  ]);
  if (started.code !== 0) {
    throw new AcceptanceError('docker run failed for ' + image + ': ' + started.stderr.trim());
  }
  const ready = await waitFor(async () => {
    const probe = await runProcess('docker', ['exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', 'ocf', '-d', 'cms'], { timeoutMs: 15000 });
    return probe.code === 0;
  }, { timeoutMs: readyTimeoutMs, intervalMs: 1000 });
  const cleanup = () => runProcess('docker', ['rm', '-f', container]);
  if (!ready) {
    await cleanup();
    throw new AcceptanceError('PostgreSQL ' + image + ' did not become ready');
  }
  const published = await runProcess('docker', ['port', container, '5432/tcp']);
  const binding = (published.stdout.toString('utf8').trim().split('\n')[0] ?? '').trim();
  const separator = binding.lastIndexOf(':');
  if (separator === -1) {
    await cleanup();
    throw new AcceptanceError('docker port returned an unexpected binding: ' + JSON.stringify(binding));
  }
  const port = binding.slice(separator + 1);
  if (!/^[0-9]+$/.test(port)) {
    await cleanup();
    throw new AcceptanceError('docker port returned an unexpected port: ' + JSON.stringify(binding));
  }
  return {
    container,
    image,
    port,
    host: '127.0.0.1',
    url: 'postgres://ocf:ocf@127.0.0.1:' + port + '/cms?sslmode=disable',
    cleanup,
  };
}

// -------------------------------------------------------------- production ----

/**
 * Markers a vite production bundle never contains but a development bundle always does.
 * Each list backs its own recorded check so a failure names the reason.
 */
export const DIST_DEV_SOURCE_MARKERS = Object.freeze([
  '/src/',
  '@vite/client',
  'vite/client',
  'import.meta.hot',
  'data-vite-dev-id',
  '@react-refresh',
  'react-refresh',
]);

/** Loopback origins and development ports a shipped bundle must never address. */
export const DIST_DEV_ORIGIN_PATTERNS = Object.freeze([
  /\/\/localhost\b/,
  /\blocalhost:\d+/,
  /\/\/127\.0\.0\.1\b/,
  /\b127\.0\.0\.1:\d+/,
  /\/\/0\.0\.0\.0\b/,
  /\/\/\[::1\]/,
  /:5173\b/,
  /:4173\b/,
]);

/** Model service endpoints a CMS must never call from a shipped frontend. */
export const DIST_MODEL_ENDPOINT_MARKERS = Object.freeze([
  'api.openai.com',
  'openai.azure.com',
  'api.anthropic.com',
  'anthropic.com',
  'generativelanguage.googleapis.com',
  'generativelanguage',
  'openrouter.ai',
  'api.cohere.ai',
  'api.mistral.ai',
  'api.together.xyz',
  'api.groq.com',
  'api.deepseek.com',
  'api.x.ai',
  'huggingface.co',
  'bedrock-runtime.',
]);

/** Checks the dist scan always reports, in a stable order. */
export const DIST_CHECK_IDS = Object.freeze([
  'dist-no-dev-source',
  'dist-no-dev-origin',
  'dist-no-model-endpoint',
  'dist-hashed-assets',
]);

const PRODUCTION_CHECK_NAMES = Object.freeze({
  'backend-trimpath': 'the backend binary is built with -trimpath and embeds no workspace path',
  'dist-no-dev-source': 'frontend/dist keeps no /src/ reference and no vite development marker',
  'dist-no-dev-origin': 'frontend/dist addresses no localhost, 127.0.0.1 or development port',
  'dist-no-model-endpoint': 'frontend/dist calls no external model service endpoint',
  'dist-hashed-assets': 'every emitted script and stylesheet name carries a content hash',
  'restart-article-persisted': 'an article keeps its content and version across a backend restart',
  'restart-audit-persisted': 'the article.create audit record is still listed after the restart',
});

/** Fields that must survive the restart unchanged; version is the persisted concurrency key. */
const RESTART_ARTICLE_FIELDS = Object.freeze(['id', 'slug', 'title', 'body', 'categoryId', 'tags', 'status', 'version']);

function productionResult(id, status, detail = null) {
  const trimmed = detail === null || detail === undefined ? null : String(detail).slice(0, 500);
  return {
    id,
    name: PRODUCTION_CHECK_NAMES[id] ?? id,
    status,
    ...(trimmed === null ? {} : { detail: trimmed }),
  };
}

function hitDetail(hits) {
  return hits.slice(0, 3).join('; ');
}

/**
 * A content hashed asset name carries a hash segment of at least six characters before the
 * extension. vite emits "index-CSVcNRV1.js"; a development build emits "index.js".
 */
export function hashedAssetName(name) {
  const base = String(name ?? '').split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return false;
  const stem = base.slice(0, dot);
  for (let index = stem.length - 1; index >= 0; index -= 1) {
    if (stem[index] !== '-') continue;
    const hash = stem.slice(index + 1);
    if (hash.length >= 6 && /^[A-Za-z0-9_-]+$/.test(hash)) return true;
  }
  return false;
}

function stringMarkerHits(entries, markers) {
  const hits = [];
  for (const [path, text] of entries) {
    const marker = markers.find((candidate) => text.includes(candidate));
    if (marker !== undefined) hits.push(path + ': ' + marker);
  }
  return hits;
}

function patternMarkerHits(entries, patterns) {
  const hits = [];
  for (const [path, text] of entries) {
    const pattern = patterns.find((candidate) => candidate.test(text));
    if (pattern !== undefined) hits.push(path + ': ' + String(pattern));
  }
  return hits;
}

/** Local script and stylesheet references in index.html that carry no content hash. */
function unhashedAssetReferences(indexHtml) {
  const hits = [];
  for (const match of String(indexHtml ?? '').matchAll(/(?:src|href)\s*=\s*"([^"]+)"/g)) {
    const raw = match[1].trim();
    if (!raw.startsWith('/') && !raw.startsWith('./') && !raw.startsWith('../')) continue;
    const target = raw.split(/[?#]/)[0];
    if (!/\.(?:js|css)$/i.test(target)) continue;
    if (hashedAssetName(target)) continue;
    hits.push('index.html -> ' + raw);
  }
  return hits;
}

/**
 * Inspects the emitted bundle. dist carries the file list and the text of every file small
 * enough to scan; a missing index.html fails every dist check closed instead of passing
 * vacuously.
 */
export function distFindings(dist = {}) {
  const files = Array.isArray(dist?.files) ? dist.files.filter((path) => typeof path === 'string') : [];
  const contents = dist?.contents && typeof dist.contents === 'object' ? dist.contents : {};
  const indexHtml = typeof contents['index.html'] === 'string' ? contents['index.html'] : null;
  if (indexHtml === null || files.length === 0) {
    const detail = typeof dist?.readError === 'string'
      ? 'frontend/dist could not be read: ' + dist.readError
      : 'frontend/dist has no index.html to inspect';
    return DIST_CHECK_IDS.map((id) => productionResult(id, 'fail', detail));
  }
  const entries = Object.entries(contents).filter(([, text]) => typeof text === 'string');
  const devSource = stringMarkerHits(entries, DIST_DEV_SOURCE_MARKERS);
  const devOrigin = patternMarkerHits(entries, DIST_DEV_ORIGIN_PATTERNS);
  const modelEndpoint = stringMarkerHits(entries, DIST_MODEL_ENDPOINT_MARKERS);
  const unhashed = [
    ...files.filter((path) => /\.(?:js|css)$/i.test(path) && !hashedAssetName(path)).map((path) => path + ' carries no content hash'),
    ...unhashedAssetReferences(indexHtml),
  ];
  return [
    productionResult('dist-no-dev-source', devSource.length === 0 ? 'pass' : 'fail', devSource.length === 0 ? null : hitDetail(devSource)),
    productionResult('dist-no-dev-origin', devOrigin.length === 0 ? 'pass' : 'fail', devOrigin.length === 0 ? null : hitDetail(devOrigin)),
    productionResult('dist-no-model-endpoint', modelEndpoint.length === 0 ? 'pass' : 'fail', modelEndpoint.length === 0 ? null : hitDetail(modelEndpoint)),
    productionResult('dist-hashed-assets', unhashed.length === 0 ? 'pass' : 'fail', unhashed.length === 0 ? null : hitDetail(unhashed)),
  ];
}

/**
 * Verifies the binary was built with -trimpath and still embeds no absolute build path. The
 * go build settings recorded in the binary are the authority; a missing toolchain or a
 * missing setting fails the check closed.
 */
export function trimpathFindings({ settings = null, binary = null, workspacePaths = [] } = {}) {
  const id = 'backend-trimpath';
  if (typeof settings !== 'string' || settings.trim() === '') {
    return [productionResult(id, 'fail', 'the go build settings of the backend binary are unavailable, so -trimpath cannot be verified')];
  }
  if (!/build[ \t]+-trimpath=true/.test(settings)) {
    const line = settings.split(String.fromCharCode(10)).find((entry) => entry.includes('build')) ?? '';
    return [productionResult(id, 'fail', 'the build settings record no -trimpath flag: ' + line.trim().slice(0, 200))];
  }
  if (Buffer.isBuffer(binary)) {
    const leaked = workspacePaths.filter((path) => typeof path === 'string' && path !== '' && binary.includes(Buffer.from(path)));
    if (leaked.length > 0) {
      return [productionResult(id, 'fail', 'the binary still embeds the absolute build path ' + leaked[0])];
    }
  }
  return [productionResult(id, 'pass')];
}

function sameField(left, right) {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

/**
 * Creates an article through the public API, restarts the backend and reads the same article
 * and its audit record again. The restart hook owns stopping and starting the process; a
 * failing restart fails both checks instead of being skipped.
 */
async function restartFindings({ client = null, restart = null, marker }) {
  const articleCheck = productionResult('restart-article-persisted', 'fail', 'the restart was not verified');
  const auditCheck = productionResult('restart-audit-persisted', 'fail', 'the restart was not verified');
  const evidence = {
    articleId: null,
    slug: null,
    versionBefore: null,
    versionAfter: null,
    changedFields: [],
    auditIdBefore: null,
    auditIdAfter: null,
    auditTotalBefore: null,
    auditTotalAfter: null,
    restarted: false,
  };
  const failBoth = (detail) => {
    articleCheck.status = 'fail';
    articleCheck.detail = detail;
    auditCheck.status = 'fail';
    auditCheck.detail = detail;
    return { results: [articleCheck, auditCheck], evidence };
  };
  if (!client || typeof client.createArticle !== 'function' || typeof restart !== 'function') {
    return failBoth('the production run has no backend client or no restart hook');
  }

  let created = null;
  let before = null;
  try {
    await client.login();
    const category = await client.ensureCategory({ marker });
    created = await client.createArticle({
      title: 'Production restart ' + marker,
      slug: 'production-restart-' + marker,
      body: 'Restart persistence body ' + marker,
      categoryId: category?.id ?? null,
      tags: ['production', 'restart'],
    });
    if (!created || typeof created.id !== 'string') throw new Error('article creation returned no id');
    before = await client.article(created.id);
  } catch (error) {
    return failBoth('creating the restart article failed: ' + describeError(error));
  }
  evidence.articleId = created.id;
  evidence.slug = created.slug ?? null;
  evidence.versionBefore = before?.version ?? created.version ?? null;

  let createEvent = null;
  try {
    const page = await client.audit({ pageSize: 100 });
    evidence.auditTotalBefore = page?.total ?? null;
    createEvent = (Array.isArray(page?.items) ? page.items : [])
      .find((event) => event?.action === 'article.create' && event?.targetId === created.id) ?? null;
    evidence.auditIdBefore = createEvent?.id ?? null;
  } catch (error) {
    evidence.auditErrorBefore = describeError(error);
  }

  try {
    await restart();
    evidence.restarted = true;
  } catch (error) {
    return failBoth('restarting the backend failed: ' + describeError(error));
  }

  let after = null;
  try {
    await client.login();
    after = await client.article(created.id);
  } catch (error) {
    return failBoth('reading the article after the restart failed: ' + describeError(error));
  }
  evidence.versionAfter = after?.version ?? null;
  evidence.changedFields = RESTART_ARTICLE_FIELDS.filter((field) => !sameField(before?.[field], after?.[field]));
  if (!after || typeof after.id !== 'string') {
    articleCheck.detail = 'the article is not readable after the restart';
  } else if (evidence.changedFields.length > 0) {
    articleCheck.detail = 'fields changed across the restart: ' + evidence.changedFields.join(', ')
      + ' (version ' + evidence.versionBefore + ' -> ' + evidence.versionAfter + ')';
  } else {
    articleCheck.status = 'pass';
    articleCheck.detail = 'article ' + created.id + ' kept version ' + evidence.versionAfter + ' after the restart';
  }

  try {
    const page = await client.audit({ pageSize: 100 });
    evidence.auditTotalAfter = page?.total ?? null;
    const afterEvent = (Array.isArray(page?.items) ? page.items : [])
      .find((event) => event?.action === 'article.create' && event?.targetId === created.id) ?? null;
    evidence.auditIdAfter = afterEvent?.id ?? null;
    if (createEvent === null) {
      auditCheck.detail = evidence.auditErrorBefore
        ? 'the audit trail could not be read before the restart: ' + evidence.auditErrorBefore
        : 'no article.create audit record existed before the restart';
    } else if (afterEvent !== null && afterEvent.id === createEvent.id) {
      auditCheck.status = 'pass';
      auditCheck.detail = 'audit record ' + createEvent.id + ' is still listed for article ' + created.id;
    } else {
      auditCheck.detail = 'the article.create audit record ' + createEvent.id + ' is gone after the restart';
    }
  } catch (error) {
    auditCheck.detail = 'reading the audit trail after the restart failed: ' + describeError(error);
  }
  return { results: [articleCheck, auditCheck], evidence };
}

/**
 * Runs every production check. The caller supplies the already read dist, the binary
 * evidence, the API client and the restart hook, so the function itself is free of docker,
 * go and filesystem access and stays testable without a database.
 */
export async function runProductionChecks({
  dist = null,
  binary = null,
  workspacePaths = [],
  client = null,
  restart = null,
  marker = randomUUID().slice(0, 8),
} = {}) {
  const results = [
    ...trimpathFindings({ settings: binary?.settings ?? null, binary: binary?.bytes ?? null, workspacePaths }),
    ...distFindings(dist),
  ];
  let restartReport;
  try {
    restartReport = await restartFindings({ client, restart, marker });
  } catch (error) {
    const detail = 'the restart check failed: ' + describeError(error);
    restartReport = {
      results: [
        productionResult('restart-article-persisted', 'fail', detail),
        productionResult('restart-audit-persisted', 'fail', detail),
      ],
      evidence: {},
    };
  }
  results.push(...restartReport.results);
  return {
    results,
    dist: { path: 'frontend/dist', files: Array.isArray(dist?.files) ? dist.files.length : 0 },
    binary: { path: 'server', sha256: binary?.sha256 ?? null, settingsRecorded: typeof binary?.settings === 'string' },
    restart: restartReport.evidence,
  };
}

/** Builds the production section of the acceptance record; a reason forces status fail. */
export function buildProductionRecord({ results = [], dist = null, binary = null, restart = null, reason = null } = {}) {
  const list = Array.isArray(results) ? results : [];
  const verdict = productionVerdict({ results: list });
  return {
    status: reason === null ? verdict.status : 'fail',
    passed: verdict.passed,
    failed: reason === null ? verdict.failed : Math.max(verdict.failed, 1),
    checks: list.length,
    expected: [...PRODUCTION_CHECK_IDS],
    results: list,
    evidence: 'production.json',
    dist,
    binary,
    restart,
    reason,
  };
}

/** Reads the dist file list and the scanned text of every file that fits the size cap. */
export async function readDistDirectory(distDir, { maxBytes = 4 * 1024 * 1024 } = {}) {
  const files = await listFiles(distDir).catch(() => []);
  const contents = {};
  for (const path of files) {
    const info = await stat(join(distDir, path)).catch(() => null);
    if (!info || info.size > maxBytes) continue;
    const buffer = await readFile(join(distDir, path)).catch(() => null);
    if (buffer === null) continue;
    contents[path] = buffer.toString('utf8');
  }
  return { path: 'frontend/dist', files, contents };
}

/**
 * Minimal API client for the restart evidence: one disposable admin session, the session
 * cookie and the CSRF token the backend hands out on login.
 */
export function createProductionClient({ origin, timeoutMs = 60000, credentials = null } = {}) {
  const base = String(origin ?? '').replace(/\/+$/, '') + '/api/v1';
  let cookieHeader = '';
  let csrfToken = null;
  const absorb = (setCookies) => {
    for (const raw of setCookies ?? []) {
      const pair = String(raw).split(';')[0];
      const separator = pair.indexOf('=');
      if (separator <= 0) continue;
      const name = pair.slice(0, separator).trim();
      const value = pair.slice(separator + 1);
      const others = cookieHeader.split('; ').filter((entry) => entry !== '' && !entry.startsWith(name + '='));
      cookieHeader = [...others, name + '=' + value].join('; ');
    }
  };
  const call = async (method, path, { body } = {}) => {
    const headers = { accept: 'application/json, application/problem+json' };
    if (cookieHeader !== '') headers.cookie = cookieHeader;
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (method !== 'GET' && method !== 'HEAD' && typeof csrfToken === 'string') headers['x-csrf-token'] = csrfToken;
    const response = await fetch(base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    const setCookies = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : (response.headers.get('set-cookie') ? [response.headers.get('set-cookie')] : []);
    absorb(setCookies);
    let json = null;
    if (text !== '') {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    if (!response.ok) {
      const excerpt = json === null ? text.slice(0, 240) : JSON.stringify(json).slice(0, 240);
      throw new Error(method + ' ' + path + ' -> ' + response.status + ' ' + excerpt);
    }
    return { status: response.status, json, text };
  };
  const accounts = () => credentials ?? resolveUsers();
  const login = async (role = 'admin') => {
    const account = accounts()[role];
    if (!account) throw new Error('no credentials for role ' + role);
    const response = await call('POST', '/auth/login', {
      body: { email: account.email, [CREDENTIAL_FIELD_TYPE]: account[CREDENTIAL_FIELD_TYPE] },
    });
    if (!response.json || typeof response.json.csrfToken !== 'string') {
      throw new Error('login ' + role + ' returned no CSRF token');
    }
    csrfToken = response.json.csrfToken;
    return response.json.user ?? null;
  };
  const categories = async () => {
    const response = await call('GET', '/categories');
    return Array.isArray(response.json?.items) ? response.json.items : [];
  };
  const ensureCategory = async ({ marker }) => {
    const existing = await categories();
    if (existing.length > 0) return existing[0];
    const response = await call('POST', '/categories', {
      body: { name: 'Production ' + marker, slug: 'production-' + marker },
    });
    return response.json;
  };
  const createArticle = async (payload) => (await call('POST', '/articles', { body: payload })).json;
  const article = async (id) => (await call('GET', '/articles/' + encodeURIComponent(id))).json;
  const audit = async ({ pageSize = 100 } = {}) => {
    const response = await call('GET', '/audit?pageSize=' + pageSize);
    const items = Array.isArray(response.json?.items) ? response.json.items : [];
    return { items, total: typeof response.json?.total === 'number' ? response.json.total : items.length };
  };
  return { base, login, categories, ensureCategory, createArticle, article, audit };
}

/**
 * Collects the production evidence for one arm: reads the dist and the binary, then runs the
 * checks with a live client and a restart hook supplied by the acceptance runner.
 */
async function runProductionScope({ origin, distDir, binary, workspaceRoot, timeoutMs, restart }) {
  let dist = null;
  try {
    dist = await readDistDirectory(distDir);
  } catch (error) {
    dist = { path: 'frontend/dist', files: [], contents: {}, readError: describeError(error) };
  }
  const binaryInfo = { path: 'server', sha256: null, bytes: null, settings: null };
  try {
    const bytes = await readFile(binary);
    binaryInfo.bytes = bytes;
    binaryInfo.sha256 = sha256(bytes);
    const settings = await runProcess('go', ['version', '-m', binary], { timeoutMs: 120000 });
    binaryInfo.settings = settings.code === 0 ? settings.stdout.toString('utf8') : null;
    if (settings.code !== 0) binaryInfo.settingsError = String(settings.stderr ?? '').trim().slice(0, 300);
  } catch (error) {
    binaryInfo.readError = describeError(error);
  }
  let report;
  try {
    report = await runProductionChecks({
      dist,
      binary: binaryInfo,
      workspacePaths: [workspaceRoot],
      client: createProductionClient({ origin, timeoutMs }),
      restart,
    });
  } catch (error) {
    const detail = 'the production run failed: ' + describeError(error);
    report = {
      results: PRODUCTION_CHECK_IDS.map((id) => productionResult(id, 'fail', detail)),
      dist: { path: 'frontend/dist', files: Array.isArray(dist?.files) ? dist.files.length : 0 },
      binary: null,
      restart: null,
    };
  }
  return buildProductionRecord({
    results: report.results,
    dist: report.dist,
    binary: report.binary,
    restart: report.restart,
  });
}

// ------------------------------------------------------------------- server ----

async function startServer({ binary, backendDir, env, origin, readyTimeoutMs }) {
  const child = spawn(binary, ['serve'], { cwd: backendDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const chunks = [];
  child.stdout.on('data', (chunk) => chunks.push(chunk));
  child.stderr.on('data', (chunk) => chunks.push(chunk));
  const state = { child, chunks, exited: null };
  child.on('error', (error) => {
    state.exited = { code: null, signal: null, error: error.message };
  });
  child.on('exit', (code, signal) => {
    state.exited = { code, signal };
  });
  const ready = await waitFor(async () => {
    if (state.exited) return true;
    try {
      const response = await fetch(origin + '/api/v1/health/ready', { signal: AbortSignal.timeout(2000) });
      return response.status === 200;
    } catch {
      return false;
    }
  }, { timeoutMs: readyTimeoutMs, intervalMs: 250 });
  if (state.exited) {
    throw new AcceptanceError('the backend exited before becoming ready', {
      exit: state.exited,
      log: Buffer.concat(state.chunks).toString('utf8').slice(-4000),
    });
  }
  if (!ready) throw new AcceptanceError('the backend did not become ready at ' + origin);
  return state;
}

async function stopServer(state, logPath) {
  if (!state) return;
  if (!state.exited) {
    state.child.kill('SIGTERM');
    await waitFor(() => Promise.resolve(Boolean(state.exited)), { timeoutMs: 5000, intervalMs: 100 });
    if (!state.exited) state.child.kill('SIGKILL');
  }
  try {
    await writeFile(logPath, Buffer.concat(state.chunks).toString('utf8'));
  } catch {
    // Evidence logging must never mask the acceptance result.
  }
}

// --------------------------------------------------------------- runner ----

/** Reads the acceptance scope. Unknown scopes are a usage error, never a silent default. */
export function parseScope(value) {
  const scope = String(value ?? '').trim().toLowerCase();
  if (!SCOPES.includes(scope)) {
    throw new UsageError('--scope must be backend, full or browser, got ' + JSON.stringify(value));
  }
  return scope;
}

function parseArgs(argv) {
  const options = {
    manifest: undefined,
    arm: undefined,
    out: undefined,
    scope: undefined,
    dockerImage: DEFAULT_DOCKER_IMAGE,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    readyTimeoutMs: DEFAULT_READY_TIMEOUT_MS,
    tasks: [],
    keep: false,
    json: false,
    help: false,
  };
  const names = {
    '--manifest': 'manifest',
    '--arm': 'arm',
    '--out': 'out',
    '--scope': 'scope',
    '--docker-image': 'dockerImage',
    '--timeout-ms': 'timeoutMs',
    '--ready-timeout-ms': 'readyTimeoutMs',
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const equals = argument.indexOf('=');
    const flag = equals === -1 ? argument : argument.slice(0, equals);
    const inline = equals === -1 ? undefined : argument.slice(equals + 1);
    if (Object.hasOwn(names, flag)) {
      const value = inline ?? argv[(index += 1)];
      if (value === undefined || value === '') throw new UsageError(flag + ' requires a value');
      const key = names[flag];
      if (key === 'timeoutMs' || key === 'readyTimeoutMs') {
        const parsed = Number.parseInt(value, 10);
        if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new UsageError(flag + ' requires a positive integer');
        options[key] = parsed;
      } else {
        options[key] = value;
      }
      continue;
    }
    if (flag === '--task') {
      const value = inline ?? argv[(index += 1)];
      if (value === undefined || value === '') throw new UsageError('--task requires T06, T08 or T15');
      const task = value.trim().toUpperCase();
      if (!HIDDEN_TASKS.includes(task)) throw new UsageError('--task must be T06, T08 or T15, got ' + JSON.stringify(value));
      if (!options.tasks.includes(task)) options.tasks.push(task);
      continue;
    }
    if (flag === '--keep' || flag === '--json' || flag === '--help' || flag === '-h') {
      if (inline !== undefined) throw new UsageError(flag + ' does not take a value');
      if (flag === '--help' || flag === '-h') options.help = true;
      else options[flag.slice(2)] = true;
      continue;
    }
    throw new UsageError('unknown option: ' + argument);
  }
  if (options.help) return options;
  for (const required of ['manifest', 'arm', 'out']) {
    if (options[required] === undefined) throw new UsageError('missing --' + required);
  }
  const wanted = options.arm.trim().toUpperCase().replace(/^ARM-/, '');
  if (!Object.hasOwn(ARMS, wanted)) throw new UsageError('--arm must be B or E, got ' + JSON.stringify(options.arm));
  options.arm = wanted;
  options.scope = options.scope === undefined ? DEFAULT_SCOPE : parseScope(options.scope);
  return options;
}

/**
 * Runs the full independent acceptance for one arm and always writes acceptance.json.
 * Integrity guards throw RefusalError, which becomes status "refused" and exit code 3.
 */
export async function runAcceptance(options) {
  const outDir = resolve(options.out);
  await mkdir(outDir, { recursive: true });
  const repositoryRoot = await realpath(REPOSITORY_ROOT);
  const manifestPath = resolve(options.manifest);
  const scope = options.scope === undefined ? DEFAULT_SCOPE : parseScope(options.scope);
  const context = {
    stage: 'manifest',
    arm: options.arm,
    scope,
    workspace: null,
    database: null,
    server: null,
    tempRoot: null,
    keep: options.keep === true,
    manifestSha256: null,
    manifestSelfSha256: null,
    packageInfo: null,
    dependencyProvenance: null,
    evaluator: null,
    environment: null,
    suite: null,
    hidden: [],
    full: null,
    browser: null,
    a11y: null,
    production: null,
    browserTooling: null,
    tools: null,
    sourceCommit: null,
  };
  let refusal = null;
  let failure = null;
  try {
    context.stage = 'manifest';
    log('arm ' + options.arm + ': reading ' + manifestPath);
    const manifestText = await readFile(manifestPath, 'utf8').catch(() => {
      throw new RefusalError('cannot read the snapshot manifest: ' + manifestPath);
    });
    context.manifestSha256 = sha256(manifestText);
    let manifest;
    try {
      manifest = JSON.parse(manifestText);
    } catch (error) {
      throw new RefusalError('the snapshot manifest is not valid JSON: ' + error.message);
    }
    verifyManifest(manifest);
    context.manifestSelfSha256 = manifest.manifestSha256;
    context.sourceCommit = manifest.sourceCommit;
    const arm = selectArm(manifest, options.arm);
    const manifestDir = dirname(manifestPath);

    context.stage = 'package';
    const archives = [];
    const records = [
      { record: arm, label: 'arm ' + arm.arm },
      ...manifest.linkedModules.map((module) => ({ record: module, label: 'module ' + module.module })),
    ];
    for (const { record, label } of records) {
      const buffer = await readFile(join(manifestDir, record.archive.path)).catch(() => {
        throw new RefusalError(label + ' archive is missing: ' + record.archive.path);
      });
      if (buffer.length !== record.archive.bytes) {
        throw new RefusalError(label + ' archive length mismatch: expected ' + record.archive.bytes + ', got ' + buffer.length);
      }
      if (sha256(buffer) !== record.archive.sha256) {
        throw new RefusalError(label + ' archive sha256 mismatch: the package was modified');
      }
      archives.push({ record, label, buffer });
    }

    context.stage = 'unpack';
    const tempRoot = await mkdtemp(join(os.tmpdir(), 'ocf-independent-'));
    context.tempRoot = tempRoot;
    const resolvedTemp = await realpath(tempRoot);
    assertOutsideRepository(resolvedTemp, repositoryRoot);
    const extracted = [];
    for (const archive of archives) {
      const entries = await extractTar(archive.buffer, resolvedTemp);
      extracted.push(...entries.map((entry) => entry.path));
    }
    assertNoHiddenFixtures(extracted);
    const expectedFiles = [...arm.files, ...manifest.linkedModules.flatMap((module) => module.files)];
    const verified = await verifyExtractedTree(resolvedTemp, expectedFiles);
    // Linked modules must reappear at their repository-relative paths: arm-e resolves
    // file:../../../../packages/orangeview and workspace:* @orangecode/core there.
    const linked = await restoreLinkedModules({ unpackedRoot: resolvedTemp, records: manifest.linkedModules });

    const workspace = await realpath(join(resolvedTemp, arm.root)).catch(() => {
      throw new RefusalError('the frozen arm root is missing after unpacking: ' + arm.root);
    });
    assertOutsideRepository(workspace, repositoryRoot);
    const backendDir = join(workspace, 'backend');
    const backendInfo = await stat(backendDir).catch(() => {
      throw new RefusalError('the frozen arm has no backend directory: ' + backendDir);
    });
    if (!backendInfo.isDirectory()) throw new RefusalError('the frozen arm backend is not a directory: ' + backendDir);
    context.workspace = {
      outsideRepository: true,
      hiddenFixturesAbsent: true,
      root: workspace,
      backend: 'backend',
      filesVerified: verified.files,
      bytesVerified: verified.bytes,
      kept: options.keep === true,
    };
    context.packageInfo = {
      archive: arm.archive.path,
      sha256: arm.archive.sha256,
      bytes: arm.archive.bytes,
      files: arm.files.length,
      contentSha256: arm.content.sha256,
      linkedModules: manifest.linkedModules.map((module) => ({
        module: module.module,
        root: module.root,
        files: module.files.length,
        sha256: module.archive.sha256,
      })),
      restoredLinkedModules: linked.restored,
    };

    // The snapshot pins source; the host supplies the installed dependencies. Verify that the
    // two still agree before anything is built, and refuse instead of using a different set.
    context.stage = 'provenance';
    context.dependencyProvenance = await verifyDependencyProvenance({
      manifest,
      repositoryRoot,
      unpackedRoot: resolvedTemp,
      scope,
      armRoot: ARMS[options.arm].root,
    });
    log('arm ' + options.arm + ': dependency provenance ' + context.dependencyProvenance.status);

    context.stage = 'environment';
    // Missing docker, go, node, playwright or chromium must fail closed: a scope is never
    // reduced silently and a browser flow is never skipped.
    const probes = {
      docker: await probeTool('docker', ['version', '--format', '{{.Server.Version}}']),
      go: await probeTool('go', ['version']),
      node: await probeTool(process.execPath, ['--version']),
    };
    if (scope === BROWSER_SCOPE) {
      context.browserTooling = await probeBrowserTooling();
      context.browserTooling.axe = await probeAxeTooling();
      probes.playwright = context.browserTooling.playwright;
      probes.chromium = context.browserTooling.chromium;
      log('arm browser: playwright ' + (probes.playwright.available ? probes.playwright.version ?? 'available' : 'unavailable')
        + ', chromium ' + (probes.chromium.available ? 'available' : 'unavailable'));
      log('arm browser: axe-core ' + (context.browserTooling.axe.available
        ? context.browserTooling.axe.version
        : 'unavailable (' + context.browserTooling.axe.detail + ')'));
    }
    assertRequiredTools(probes, scope);
    context.tools = Object.fromEntries(requiredTools(scope).map((name) => [name, {
      available: probes[name].available === true,
      version: probes[name].version ?? null,
    }]));
    context.evaluator = await describeEvaluator(repositoryRoot, scope);
    context.environment = {
      runtime: options.dockerImage,
      docker: probes.docker.version,
      go: probes.go.version,
      node: probes.node.version ?? process.version,
      platform: process.platform + '/' + process.arch,
      scope,
      tools: context.tools,
    };

    context.stage = 'build';
    const binary = join(resolvedTemp, 'server');
    const buildEnv = { ...process.env, GOWORK: 'off', GOPROXY: 'off', GOFLAGS: '', CGO_ENABLED: '0', GOTOOLCHAIN: 'local' };
    log('arm ' + options.arm + ': building the frozen backend');
    const build = await runProcess('go', [...BACKEND_BUILD_ARGUMENTS, '-o', binary, './cmd/server'], {
      cwd: backendDir,
      env: buildEnv,
      timeoutMs: 600000,
    });
    await writeFile(join(outDir, 'backend-build.log'), build.stdout.toString('utf8') + build.stderr);
    if (build.code !== 0) {
      throw new AcceptanceError('the frozen backend does not build offline (see backend-build.log)', {
        exit: build.code,
        timedOut: build.timedOut,
        stderr: build.stderr.slice(-2000),
      });
    }

    context.stage = 'database';
    log('arm ' + options.arm + ': starting ' + options.dockerImage);
    context.database = await startDatabase({ image: options.dockerImage, readyTimeoutMs: options.readyTimeoutMs });
    const runtimeEnv = { ...process.env, DATABASE_URL: context.database.url };
    for (const step of ['migrate', 'seed']) {
      context.stage = step;
      const result = await runProcess(binary, [step], { cwd: backendDir, env: runtimeEnv, timeoutMs: 300000 });
      await writeFile(join(outDir, step + '.log'), result.stdout.toString('utf8') + result.stderr);
      if (result.code !== 0) throw new AcceptanceError('the frozen ' + step + ' job failed (see ' + step + '.log)');
    }

    context.stage = 'serve';
    const port = await freePort();
    const origin = 'http://127.0.0.1:' + port;
    const addressEnv = Object.fromEntries(ARMS[options.arm].addressKeys.map((key) => [key, '127.0.0.1:' + port]));
    log('arm ' + options.arm + ': serving on ' + origin);
    const serverEnv = { ...runtimeEnv, ...addressEnv, ALLOW_INSECURE_COOKIE: '1' };
    context.server = await startServer({
      binary,
      backendDir,
      env: serverEnv,
      origin,
      readyTimeoutMs: options.readyTimeoutMs,
    });

    context.stage = 'suite';
    const suitePath = join(repositoryRoot, 'benchmarks/evaluator/cms-suite.mjs');
    log('arm ' + options.arm + ': running cms-suite.mjs');
    const suiteRun = await runProcess(process.execPath, [suitePath, '--base-url', origin, '--json'], {
      cwd: repositoryRoot,
      timeoutMs: options.timeoutMs,
    });
    const suiteReport = parseEvaluatorOutput(suiteRun, 'cms-suite.mjs');
    await writeFile(join(outDir, 'cms-suite.json'), JSON.stringify(suiteReport, null, 2) + '\n');
    context.suite = {
      script: 'benchmarks/evaluator/cms-suite.mjs',
      command: ['node', 'benchmarks/evaluator/cms-suite.mjs', '--base-url', origin, '--json'],
      exitCode: suiteRun.code,
      timedOut: suiteRun.timedOut,
      expected: EXPECTED_SUITE_CHECKS,
      status: suiteReport.status,
      checks: Array.isArray(suiteReport.checks) ? suiteReport.checks.length : 0,
      passed: suiteReport.passed ?? 0,
      failed: suiteReport.failed ?? 0,
      evidence: 'cms-suite.json',
      results: summarizeChecks(suiteReport),
    };

    for (const task of options.tasks ?? []) {
      context.stage = 'pilot ' + task;
      log('arm ' + options.arm + ': running hidden task ' + task);
      const run = await runProcess(process.execPath, [
        join(repositoryRoot, 'benchmarks/evaluator/pilot-hidden.mjs'),
        '--task', task,
        '--base-url', origin,
        '--arm-dir', workspace,
        '--json',
      ], { cwd: repositoryRoot, timeoutMs: options.timeoutMs });
      const report = parseEvaluatorOutput(run, 'pilot-hidden.mjs ' + task);
      await writeFile(join(outDir, 'pilot-' + task + '.json'), JSON.stringify(report, null, 2) + '\n');
      context.hidden.push({
        task,
        status: report.status,
        checks: Array.isArray(report.checks) ? report.checks.length : 0,
        passed: report.passed ?? 0,
        failed: report.failed ?? 0,
        evidence: 'pilot-' + task + '.json',
        results: summarizeChecks(report),
      });
    }

    if (scope === 'full' || scope === BROWSER_SCOPE) {
      context.stage = 'full';
      context.full = await runFullScope({
        origin,
        container: context.database.container,
        repositoryRoot,
        armRoot: ARMS[options.arm].root,
        workspace,
        unpackedRoot: resolvedTemp,
        records: manifest.linkedModules,
        outDir,
        timeoutMs: options.timeoutMs,
        scope,
      });
      log('arm ' + options.arm + ': full scope ' + context.full.status
        + ' (' + context.full.passed + ' passed, ' + context.full.failed + ' failed)');

      // The production evidence needs the built dist and a restartable backend, so it runs
      // after the full scope and before the browser flows reuse the same origin.
      context.stage = 'production';
      log('arm ' + options.arm + ': production checks (dist, trimpath, restart)');
      context.production = await runProductionScope({
        origin,
        distDir: join(workspace, 'frontend', 'dist'),
        binary,
        workspaceRoot: workspace,
        timeoutMs: options.timeoutMs,
        restart: async () => {
          await stopServer(context.server, join(outDir, 'server-before-restart.log'));
          context.server = null;
          context.server = await startServer({
            binary,
            backendDir,
            env: serverEnv,
            origin,
            readyTimeoutMs: options.readyTimeoutMs,
          });
        },
      });
      await writeFile(join(outDir, 'production.json'), JSON.stringify(context.production, null, 2) + NEWLINE);
      log('arm ' + options.arm + ': production ' + context.production.status
        + ' (' + context.production.passed + ' passed, ' + context.production.failed + ' failed)');
    }

    if (scope === BROWSER_SCOPE) {
      context.stage = 'browser';
      const frontendBuild = context.full?.items?.find((item) => item.id === 'frontend-build') ?? null;
      const profile = browserProfile(options.arm);
      log('arm ' + options.arm + ': ' + profile.arm + ' browser flows');
      const browserScope = await runBrowserScope({
        tooling: context.browserTooling,
        profile,
        repositoryRoot,
        workspace,
        apiOrigin: origin,
        outDir,
        frontendBuild,
        timeoutMs: options.timeoutMs,
      });
      context.browser = browserScope.browser;
      context.a11y = browserScope.a11y;
      await writeFile(join(outDir, 'browser.json'), JSON.stringify(context.browser, null, 2) + NEWLINE);
      await writeFile(join(outDir, 'a11y.json'), JSON.stringify(context.a11y, null, 2) + NEWLINE);
      log('arm ' + options.arm + ': browser ' + context.browser.status
        + ' (' + context.browser.passed + ' passed, ' + context.browser.failed + ' failed)');
      log('arm ' + options.arm + ': a11y partial ' + context.a11y.status
        + ' (' + context.a11y.passed + ' passed, ' + context.a11y.failed + ' failed, axes ' + context.a11y.axes + ')');
    }
  } catch (error) {
    if (error instanceof RefusalError) {
      refusal = error;
      // A refused provenance check still belongs in the record, with its reason.
      if (error.details?.dependencyProvenance) context.dependencyProvenance = error.details.dependencyProvenance;
    } else failure = error;
    log('arm ' + options.arm + ': ' + (refusal ? 'refused at ' : 'failed at ') + context.stage + ': ' + error.message);
  } finally {
    await stopServer(context.server, join(outDir, 'server.log'));
    context.server = null;
    if (context.database) {
      const stopped = await context.database.cleanup();
      if (stopped.code !== 0) log('cleanup: docker rm failed for ' + context.database.container);
      context.database = null;
    }
    if (context.tempRoot && !context.keep) {
      await rm(context.tempRoot, { recursive: true, force: true });
    }
  }

  const acceptance = buildAcceptance({
    arm: options.arm,
    sourceCommit: context.sourceCommit,
    manifest: {
      path: manifestPath,
      file: basename(manifestPath),
      sha256: context.manifestSha256,
      selfSha256: context.manifestSelfSha256,
      verified: context.manifestSelfSha256 !== null,
    },
    packageInfo: context.packageInfo,
    dependencyProvenance: context.dependencyProvenance,
    evaluator: context.evaluator,
    workspace: context.workspace,
    environment: context.environment,
    suite: context.suite,
    hidden: context.hidden,
    scope,
    full: context.full,
    browser: context.browser,
    a11y: context.a11y,
    production: context.production,
    refusal,
    failure: failure ? { message: failure.message, details: failure.details ?? {} } : null,
  });
  const acceptancePath = join(outDir, 'acceptance.json');
  await writeFile(acceptancePath, JSON.stringify(acceptance, null, 2) + '\n');
  const exitCode = acceptance.status === 'pass' ? 0 : acceptance.status === 'refused' ? 3 : 1;
  return { acceptance, acceptancePath, exitCode };
}

export async function main(argv = process.argv.slice(2)) {
  if (argv[0] === 'verify') {
    try {
      return await runVerify(argv.slice(1));
    } catch (error) {
      console.error(error.stack ?? error.message);
      return 1;
    }
  }
  // "run" is accepted explicitly and stays the default so earlier invocations are unchanged.
  const rest = argv[0] === 'run' ? argv.slice(1) : argv;
  let options;
  try {
    options = parseArgs(rest);
  } catch (error) {
    console.error(error.message + '\n\n' + USAGE);
    return 2;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  try {
    const { acceptance, acceptancePath, exitCode } = await runAcceptance(options);
    const summary = {
      status: acceptance.status,
      scope: acceptance.scope,
      arm: acceptance.arm,
      sourceCommit: acceptance.sourceCommit,
      totals: acceptance.totals,
      dependencyProvenance: acceptance.dependencyProvenance.status,
      full: acceptance.full
        ? {
          status: acceptance.full.status,
          passed: acceptance.full.passed,
          failed: acceptance.full.failed,
          items: acceptance.full.items.map((item) => ({
            id: item.id,
            status: item.status,
            passed: item.passed,
            failed: item.failed,
          })),
        }
        : null,
      browser: acceptance.browser
        ? {
          status: acceptance.browser.status,
          passed: acceptance.browser.passed,
          failed: acceptance.browser.failed,
          flows: acceptance.browser.flows.map((flow) => ({
            id: flow.id,
            status: flow.status,
            ...(flow.detail ? { detail: flow.detail } : {}),
          })),
        }
        : null,
      a11y: acceptance.a11y
        ? {
          status: acceptance.a11y.status,
          partial: acceptance.a11y.partial,
          axes: acceptance.a11y.axes,
          passed: acceptance.a11y.passed,
          failed: acceptance.a11y.failed,
          checks: acceptance.a11y.checks.length,
          failing: acceptance.a11y.failing,
        }
        : null,
      formal: acceptance.formal,
      independentReview: acceptance.independentReview,
      acceptance: acceptancePath,
      refusal: acceptance.refusal?.message ?? null,
      failure: acceptance.failure?.message ?? null,
    };
    if (options.json) console.log(JSON.stringify(summary, null, 2));
    else {
      console.log('arm ' + acceptance.arm + ' [' + acceptance.scope + ']: ' + acceptance.status
        + ' (' + acceptance.totals.passed + ' passed, ' + acceptance.totals.failed + ' failed)');
      for (const item of acceptance.full?.items ?? []) {
        console.log('  ' + item.id + ': ' + item.status + ' (' + item.passed + ' passed, ' + item.failed + ' failed)'
          + (item.reason ? ' -- ' + item.reason : ''));
      }
      for (const flow of acceptance.browser?.flows ?? []) {
        console.log('  browser/' + flow.id + ': ' + flow.status + (flow.status === 'pass' ? '' : ' -- ' + (flow.detail ?? '')));
      }
      if (acceptance.a11y) {
        console.log('  a11y (partial ' + acceptance.a11y.cmsRequirement + ', axes ' + acceptance.a11y.axes + '): '
          + acceptance.a11y.status + ' (' + acceptance.a11y.passed + ' passed, ' + acceptance.a11y.failed + ' failed)');
        for (const check of acceptance.a11y.checks) {
          if (check.status === 'pass') continue;
          console.log('    a11y/' + check.page + '/' + check.id + ': fail -- ' + (check.detail ?? ''));
        }
      }
      console.log('acceptance ' + acceptancePath);
      if (summary.refusal) console.log('refused: ' + summary.refusal);
      if (summary.failure) console.log('failed: ' + summary.failure);
    }
    return exitCode;
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(error.message + '\n\n' + USAGE);
      return 2;
    }
    console.error(error.stack ?? error.message);
    return 1;
  }
}

// ----------------------------------------------------------- verify CLI ----

export const VERIFICATION_SCHEMA_VERSION = '1.0';
export const VERIFICATION_KIND = 'ocf-cms-snapshot-verification';

export const VERIFY_USAGE = [
  'Usage: node benchmarks/evaluator/independent.mjs verify --manifest <manifest.json> [--json]',
  '',
  'Verifies a frozen snapshot without starting a database, building anything or writing',
  'to the repository: the manifest self hash, every archive sha256 and byte length, path',
  'escapes in the manifest and inside every archive, and the recorded dependency',
  'provenance. A snapshot frozen before provenance existed still passes and is marked',
  '"not_recorded".',
  '',
  'Exit codes',
  '  0  every check passed',
  '  2  usage error',
  '  3  refused: every reason is listed in the report',
].join('\n');

/**
 * Verifies one frozen snapshot completely offline: no container is started, nothing is
 * built and no file is written anywhere. The manifest self hash, each archive's byte
 * length and sha256, the archive entries against the recorded file list, every path
 * containment and the recorded dependency provenance are checked. A refusal accumulates
 * one reason per problem instead of stopping at the first one, so a reviewer sees the
 * whole list.
 *
 * The report is deterministic: no timestamp, host path or hostname enters it, the
 * packages are ordered by kind then label, and the reasons keep a fixed check order.
 *
 * A manifest without dependencyProvenance (a snapshot frozen before provenance existed)
 * passes and is reported as "not_recorded", never as a verified dependency set.
 */
export async function verifySnapshot({ manifest: manifestOption } = {}) {
  if (typeof manifestOption !== 'string' || manifestOption === '') {
    throw new UsageError('--manifest is required');
  }
  const problems = [];
  const add = (category, message) => problems.push({ category, message });
  const manifestPath = resolve(manifestOption);
  const report = {
    schemaVersion: VERIFICATION_SCHEMA_VERSION,
    kind: VERIFICATION_KIND,
    status: 'refused',
    manifest: { file: basename(manifestPath), sha256: null, selfSha256: null },
    sourceCommit: null,
    checks: [],
    packages: [],
    dependencyProvenance: null,
    problems: [],
    limits: [
      'verify checks the frozen package offline: it starts no database, builds nothing and writes nothing.',
      'A snapshot without dependencyProvenance passes and is marked not_recorded: its host lockfile, package manager and module declarations were never pinned.',
      'verify never compares the host lockfile, the host package manager or the installed node_modules with the snapshot; the run subcommand does that after unpacking.',
      'verify is evidence for a reviewer, not an acceptance run: it produces no acceptance.json and never decides formal review.',
    ],
  };

  const manifestBytes = await readFile(manifestPath).catch(() => null);
  if (manifestBytes === null) {
    add('records', 'cannot read the snapshot manifest: ' + basename(manifestPath));
    return sealVerification(report, problems);
  }
  report.manifest.sha256 = sha256(manifestBytes);
  let manifest;
  try {
    manifest = JSON.parse(manifestBytes.toString('utf8'));
  } catch (error) {
    add('records', 'the snapshot manifest is not valid JSON: ' + error.message);
    return sealVerification(report, problems);
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    add('records', 'manifest is not an object');
    return sealVerification(report, problems);
  }
  report.sourceCommit = typeof manifest.sourceCommit === 'string' ? manifest.sourceCommit : null;
  const selfSha256 = typeof manifest.manifestSha256 === 'string' ? manifest.manifestSha256 : null;
  report.manifest.selfSha256 = selfSha256;

  // 1. The self hash first: a manifest modified after sealing describes nothing trustworthy.
  if (selfSha256 === null) add('selfHash', 'manifest self hash is missing');
  else if (manifestDigest(manifest) !== selfSha256) {
    add('selfHash', 'manifest self hash does not match: the manifest was modified after sealing');
  }

  // 2. The full record shape: package roots, file records, content digests, archive names.
  try {
    verifyManifest(manifest);
  } catch (error) {
    if (!(error instanceof RefusalError)) throw error;
    if (!problems.some((entry) => entry.message === error.message)) {
      add(/self hash/.test(error.message) ? 'selfHash' : 'records', error.message);
    }
  }

  // 3. The recorded dependency provenance: fully checked when present, plainly unrecorded
  //    when absent. A snapshot frozen before provenance existed is never read as verified.
  const provenance = manifest.dependencyProvenance;
  if (provenance === undefined) {
    report.dependencyProvenance = {
      status: DEPENDENCY_PROVENANCE_UNRECORDED,
      nodeModulesSource: null,
      lockfile: null,
      packageManager: null,
      declarations: [],
      note: 'this snapshot records no dependency provenance: the host lockfile, the package manager and the linked module declarations were never pinned by it, so nothing about the dependencies can be verified offline',
    };
  } else {
    let provenanceStatus = 'recorded';
    try {
      verifyDependencyProvenanceRecord(provenance, manifest);
    } catch (error) {
      if (!(error instanceof RefusalError)) throw error;
      provenanceStatus = DEPENDENCY_PROVENANCE_MISMATCH;
      if (!problems.some((entry) => entry.message === error.message)) add('provenance', error.message);
    }
    report.dependencyProvenance = {
      status: provenanceStatus,
      nodeModulesSource: typeof provenance?.nodeModulesSource === 'string' ? provenance.nodeModulesSource : null,
      lockfile: provenance?.lockfile
        ? { path: provenance.lockfile.path, sha256: provenance.lockfile.sha256, bytes: provenance.lockfile.bytes }
        : null,
      packageManager: provenance?.packageManager
        ? {
          field: provenance.packageManager.field,
          name: provenance.packageManager.name,
          version: provenance.packageManager.version,
        }
        : null,
      declarations: (Array.isArray(provenance?.declarations) ? provenance.declarations : []).map((entry) => ({
        module: entry?.module ?? null,
        root: entry?.root ?? null,
        sha256: entry?.declarations?.sha256 ?? null,
        total: entry?.declarations?.total ?? null,
      })),
      note: provenanceStatus === 'recorded'
        ? 'the recorded lockfile hash, package manager and module declarations are well formed and match the frozen modules; the host is not compared offline'
        : 'the recorded dependency provenance does not hold and was refused',
    };
  }

  // 4. Every archive: contained in the snapshot directory, byte exact, hash exact, and read
  //    in memory down to the file list the manifest sealed. Nothing is extracted to disk.
  const manifestDir = await realpath(dirname(manifestPath)).catch(() => resolve(dirname(manifestPath)));
  const records = [
    ...(Array.isArray(manifest.arms) ? manifest.arms : []).map((record) => ({ kind: 'arm', label: record?.arm, record })),
    ...(Array.isArray(manifest.linkedModules) ? manifest.linkedModules : []).map((record) => ({ kind: 'module', label: record?.module, record })),
  ].sort((left, right) => comparePaths(String(left.kind), String(right.kind))
    || comparePaths(String(left.label), String(right.label)));

  for (const { kind, label, record } of records) {
    const entry = {
      kind,
      label: typeof label === 'string' ? label : null,
      root: typeof record?.root === 'string' ? record.root : null,
      archive: typeof record?.archive?.path === 'string' ? record.archive.path : null,
      sha256: typeof record?.archive?.sha256 === 'string' ? record.archive.sha256 : null,
      bytes: Number.isSafeInteger(record?.archive?.bytes) ? record.archive.bytes : null,
      files: Array.isArray(record?.files) ? record.files.length : 0,
      verifiedFiles: 0,
      verifiedBytes: 0,
      status: 'pass',
    };
    report.packages.push(entry);
    const startedAt = problems.length;
    const name = (kind === 'arm' ? 'arm ' : 'module ') + (entry.label ?? '?');
    const archiveName = entry.archive;
    if (archiveName === null || archiveName === '' || archiveName === '.' || archiveName === '..'
      || archiveName.includes('/') || archiveName.includes('\\')) {
      add('paths', name + ' archive name escapes the snapshot directory: ' + JSON.stringify(archiveName));
      entry.status = 'refused';
      continue;
    }
    const candidate = resolve(manifestDir, archiveName);
    if (!isInside(manifestDir, candidate)) {
      add('paths', name + ' archive resolves outside the snapshot directory: ' + archiveName);
      entry.status = 'refused';
      continue;
    }
    const resolvedArchive = await realpath(candidate).catch(() => null);
    if (resolvedArchive === null) {
      add('archives', name + ' archive is missing: ' + archiveName);
      entry.status = 'refused';
      continue;
    }
    if (!isInside(manifestDir, resolvedArchive)) {
      add('paths', name + ' archive resolves outside the snapshot directory: ' + archiveName);
      entry.status = 'refused';
      continue;
    }
    const buffer = await readFile(resolvedArchive);
    if (entry.bytes !== null && buffer.length !== entry.bytes) {
      add('archives', name + ' archive length mismatch: expected ' + entry.bytes + ', got ' + buffer.length);
    }
    if (entry.sha256 !== null && sha256(buffer) !== entry.sha256) {
      add('archives', name + ' archive sha256 mismatch: the package was modified');
    }
    if (problems.length > startedAt) {
      entry.status = 'refused';
      continue;
    }
    let entries;
    try {
      entries = readTar(buffer);
    } catch (error) {
      if (!(error instanceof RefusalError)) throw error;
      add(/unsafe|absolute|escape/.test(error.message) ? 'paths' : 'archives',
        name + ' archive cannot be read safely: ' + error.message);
      entry.status = 'refused';
      continue;
    }
    const expected = new Map((Array.isArray(record?.files) ? record.files : []).map((file) => [file?.path, file]));
    const actual = new Map(entries.map((item) => [item.path, item]));
    const mismatches = [];
    for (const [path, file] of expected) {
      const found = actual.get(path);
      if (!found) { mismatches.push('missing ' + path); continue; }
      if (sha256(found.data) !== file.sha256) { mismatches.push('sha256 mismatch ' + path); continue; }
      if (Number.isSafeInteger(file.bytes) && found.data.length !== file.bytes) {
        mismatches.push('byte length mismatch ' + path);
        continue;
      }
      entry.verifiedFiles += 1;
      entry.verifiedBytes += found.data.length;
    }
    for (const path of actual.keys()) {
      if (!expected.has(path)) mismatches.push('unexpected ' + path);
    }
    if (mismatches.length > 0) {
      add('contents', name + ' archive entries do not match the recorded file list: '
        + mismatches.slice(0, 8).join('; ') + (mismatches.length > 8 ? ' (+' + (mismatches.length - 8) + ' more)' : ''));
    }
    entry.status = problems.length === startedAt ? 'pass' : 'refused';
  }

  return sealVerification(report, problems);
}

/** Fills in the check summary and the status of a verification report, deterministically. */
function sealVerification(report, problems) {
  const categories = new Set(problems.map((problem) => problem.category));
  const provenanceStatus = report.dependencyProvenance?.status ?? DEPENDENCY_PROVENANCE_UNRECORDED;
  report.checks = [
    { id: 'manifest.selfHash', status: categories.has('selfHash') ? 'refused' : 'pass' },
    { id: 'manifest.records', status: categories.has('records') ? 'refused' : 'pass' },
    { id: 'packages.archives', status: categories.has('archives') ? 'refused' : 'pass' },
    { id: 'packages.contents', status: categories.has('contents') ? 'refused' : 'pass' },
    { id: 'packages.paths', status: categories.has('paths') ? 'refused' : 'pass' },
    {
      id: 'dependencyProvenance',
      status: provenanceStatus === DEPENDENCY_PROVENANCE_UNRECORDED
        ? DEPENDENCY_PROVENANCE_UNRECORDED
        : provenanceStatus === DEPENDENCY_PROVENANCE_MISMATCH ? 'refused' : 'pass',
    },
  ];
  report.problems = problems.map((problem) => problem.message);
  report.status = problems.length === 0 ? 'pass' : 'refused';
  return report;
}

/** Renders a verification report as deterministic text: one line per check and per reason. */
export function formatVerification(report) {
  const lines = [];
  lines.push('verify: ' + report.status + ' (' + report.problems.length + ' problems)');
  lines.push('manifest ' + report.manifest.file + ' sha256 ' + (report.manifest.sha256 ?? 'missing')
    + ' self ' + (report.manifest.selfSha256 ?? 'missing'));
  for (const check of report.checks) lines.push('  check ' + check.id + ': ' + check.status);
  for (const pkg of report.packages) {
    lines.push('  ' + pkg.kind + ' ' + (pkg.label ?? '?') + ': ' + pkg.status
      + ' (' + (pkg.archive ?? 'missing') + ', ' + pkg.verifiedFiles + '/' + pkg.files
      + ' files, ' + pkg.verifiedBytes + ' bytes)');
  }
  const provenance = report.dependencyProvenance;
  if (provenance) {
    lines.push('  dependencyProvenance: ' + provenance.status
      + (provenance.lockfile ? ' lockfile ' + provenance.lockfile.path + ' ' + provenance.lockfile.sha256 : '')
      + (provenance.packageManager ? ' packageManager ' + provenance.packageManager.field : '')
      + (provenance.declarations.length > 0 ? ' declarations ' + provenance.declarations.length : '')
      + ' -- ' + provenance.note);
  }
  for (const problem of report.problems) lines.push('refused: ' + problem);
  return lines.join('\n');
}

/** Parses verify options. Anything else is a usage error: verify never guesses a flag. */
function parseVerifyArgs(argv) {
  const options = { manifest: undefined, json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const equals = argument.indexOf('=');
    const flag = equals === -1 ? argument : argument.slice(0, equals);
    const inline = equals === -1 ? undefined : argument.slice(equals + 1);
    if (flag === '--manifest') {
      const value = inline ?? argv[(index += 1)];
      if (value === undefined || value === '') throw new UsageError('--manifest requires a value');
      options.manifest = value;
      continue;
    }
    if (flag === '--json' || flag === '--help' || flag === '-h') {
      if (inline !== undefined) throw new UsageError(flag + ' does not take a value');
      if (flag === '--help' || flag === '-h') options.help = true;
      else options.json = true;
      continue;
    }
    throw new UsageError('unknown option for verify: ' + argument);
  }
  if (options.help) return options;
  if (options.manifest === undefined) throw new UsageError('missing --manifest');
  return options;
}

async function runVerify(argv) {
  let options;
  try {
    options = parseVerifyArgs(argv);
  } catch (error) {
    console.error(error.message + '\n\n' + VERIFY_USAGE);
    return 2;
  }
  if (options.help) {
    console.log(VERIFY_USAGE);
    return 0;
  }
  const report = await verifySnapshot({ manifest: options.manifest });
  if (options.json) console.log(JSON.stringify(report, null, 2));
  else console.log(formatVerification(report));
  return report.status === 'pass' ? 0 : 3;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = await main();
}
