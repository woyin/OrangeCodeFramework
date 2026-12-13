#!/bin/sh
# Real frontend navigation capture (02-experiment §6, M6) on production containers.
#
# This script replays the production deployment sequence of
# benchmarks/deploy/smoke.sh step for step (same compose.yaml, Dockerfile,
# nginx.conf, OCF_* environment, and build/migrate/seed/start commands) without
# modifying that file. smoke.sh cannot be reused directly because its EXIT trap
# removes the stack before any browser measurement could run; here the stack is
# kept up, measured, and then removed.
#
# Per arm, in one process, serially:
#   1. build the arm frontend and backend exactly as smoke.sh does,
#   2. start nginx + backend + postgres, migrate and seed,
#   3. verify the public API over HTTP (list + one detail document),
#   4. verify the real browser flow: /articles waits for the API-backed list,
#      clicks the first detail link, and confirms the rendered content matches
#      the API document,
#   5. run benchmarks/analysis/frontend-measure.mjs navigate (10 cold + 10 warm),
#   6. run benchmarks/analysis/frontend-measure.mjs size over the same dist, because
#      a navigate-only receipt cannot carry initial JS gzip/brotli bytes,
#   7. tear the stack down and record a receipt. The receipt is written even when a
#      measurement step failed; the run then exits 1 instead of dying without one.
#
# EVIDENCE_DIR must be a path that does not exist yet. Reuse is refused on
# purpose: an interrupted run leaves per-step files behind ("<step>.exit",
# *.stdout/stderr, metric receipts), summary.mjs reads every step exit it finds,
# and a rerun into the same directory would mix the stale steps of the earlier
# attempt into the new receipt. To retry, pass a new path; nothing is overwritten.
#
# mkdir without -p is the atomic gate: it fails with EEXIST for an existing
# directory, an existing file, a symlink to a directory (with or without a
# trailing slash) and a dangling symlink, and it never follows a symlink in the
# final path component, so the check cannot be raced. The stat pre-check below
# is not the gate; it only separates "path already exists" from "this path
# cannot be created" so the rejection names the real cause.
#
# Writes only inside EVIDENCE_DIR. Never touches repository sources.
set -eu
if [ "$#" -ne 1 ] || [ -z "$1" ]; then
  printf '%s\n' 'Usage: sh benchmarks/analysis/frontend-run.sh NEW_EVIDENCE_DIR' >&2
  exit 2
fi
root=$(CDPATH= cd "$(dirname "$0")/../.." && pwd)
if [ -e "$1" ] || [ -L "$1" ]; then
  printf 'refusing to reuse existing EVIDENCE_DIR: %s\n' "$1" >&2
  printf '%s\n' 'pass a new, non-existent directory; nothing was written' >&2
  exit 2
fi
mkdir "$1" || {
  printf 'refusing EVIDENCE_DIR that could not be created: %s\n' "$1" >&2
  printf '%s\n' 'the parent directory must exist; nothing was written' >&2
  exit 2
}
evidence=$(CDPATH= cd "$1" && pwd)
measure="$root/benchmarks/analysis/frontend-measure.mjs"
selector='main a[href^="/articles/"]'

project=''
dir=''
cleaned=0

compose() { docker compose -p "$project" -f "$root/benchmarks/deploy/compose.yaml" "$@"; }

run() {
  label=$1
  shift
  printf '%s\n' "$@" > "$dir/$label.argv"
  rc=0
  "$@" > "$dir/$label.stdout" 2> "$dir/$label.stderr" || rc=$?
  printf '%s\n' "$rc" > "$dir/$label.exit"
  return "$rc"
}

cleanup() {
  if [ "$cleaned" -eq 1 ]; then return 0; fi
  cleaned=1
  if [ -z "$project" ]; then return 0; fi
  run cleanup compose down --volumes --rmi local || true
}

# The EXIT trap must not rewrite the run's exit status: a failed step exits
# non-zero and a partial capture that still wrote its receipt must stay partial.
# cleanup() always returns 0 and records teardown's own rc in
# "$dir/cleanup.exit", which summary.mjs counts, so teardown failure is reported
# without masking the status that got us here. INT/TERM turn into explicit exits
# that re-enter this one teardown path, so signals keep their 130/143 status too.
trap 'exit_status=$?; cleanup; exit "$exit_status"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

capture_arm() {
  arm=$1
  case $arm in
    B) slug=arm-b ;;
    E) slug=arm-e ;;
    *) printf '%s\n' 'arm must be B or E' >&2; exit 2 ;;
  esac
  app="$root/benchmarks/apps/$slug"
  dir="$evidence/$slug"
  mkdir -p "$dir"
  project="ocf-nav-$slug-$(node -p 'require("node:crypto").randomBytes(6).toString("hex")')"
  cleaned=0
  export OCF_CMS_DIST="$dir/build"
  export OCF_BACKEND_DOCKERFILE="$root/benchmarks/deploy/Dockerfile"
  export OCF_DB_SECRET=$(node -p 'require("node:crypto").randomBytes(24).toString("hex")')
  mkdir -p "$OCF_CMS_DIST"
  printf '%s\n' "$project" > "$dir/project.id"

  # 1. production build (typecheck + vite). --outDir keeps repo dist/ untouched.
  (
    cd "$app/frontend"
    run frontend-types ./node_modules/.bin/vue-tsc --noEmit
    run frontend-build ./node_modules/.bin/vite build --outDir "$OCF_CMS_DIST/dist" --emptyOutDir
  )
  arch=$(docker version --format '{{.Server.Arch}}')
  (
    cd "$app/backend"
    export GOOS=linux GOARCH="$arch" CGO_ENABLED=0 GOWORK=off
    run backend go build -trimpath -mod=readonly -o "$OCF_CMS_DIST/server" ./cmd/server
  )

  # 2. same orchestration as smoke.sh.
  run config compose config --quiet
  run image compose build backend
  run database compose up -d --wait postgres
  run migrate compose run --rm --no-deps backend migrate
  run seed compose run --rm --no-deps backend seed
  run start compose up -d --no-build --wait --wait-timeout 45
  base="http://$(compose port frontend 80)"
  printf '%s\n' "$base" > "$dir/base.url"
  run ready curl --retry 10 --retry-connrefused --retry-delay 1 --max-time 5 -fsS "$base/api/v1/health/ready"
  run route curl --max-time 5 -fsS "$base/articles"
  run fallback cmp "$OCF_CMS_DIST/dist/index.html" "$dir/route.stdout"

  # 3. API success verified over HTTP: list document and one detail document.
  run api-list curl --max-time 10 -fsS "$base/api/v1/public/articles"
  run api-list-check node -e 'const assert=require("node:assert/strict"); const d=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); assert.ok(Array.isArray(d.items)&&d.items.length>0,"no published items"); for (const item of d.items) { assert.ok(typeof item.slug==="string"&&item.slug.length>0,"item slug"); assert.ok(typeof item.title==="string"&&item.title.length>0,"item title"); }' "$dir/api-list.stdout"
  slug=$(node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).items[0].slug)' "$dir/api-list.stdout")
  printf '%s\n' "$slug" > "$dir/api-detail.slug"
  run api-detail curl --max-time 10 -fsS "$base/api/v1/public/articles/$slug"
  run api-detail-check node -e 'const assert=require("node:assert/strict"); const d=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); const slug=process.argv[2]; assert.equal(d.slug,slug,"detail slug"); assert.ok(typeof d.title==="string"&&d.title.length>0,"detail title"); assert.ok(typeof d.body==="string"&&d.body.length>0,"detail body");' "$dir/api-detail.stdout" "$slug"

  # 4. real browser flow: wait for the rendered list, click a detail, confirm content.
  cat > "$dir/flow-check.mjs" <<'OCF_FLOW'
import { writeFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';

const [base, out, arm] = process.argv.slice(2);
const receipt = {
  schemaVersion: '1.0',
  kind: 'frontend-navigation-flow-receipt',
  arm,
  url: base + '/articles',
  condition: 'headless chromium, viewport 1280x800, no throttling, cold context',
  status: 'fail',
  checks: {},
  timingsMs: {},
  api: [],
  details: {},
};
const failures = [];
const check = (ok, name) => { receipt.checks[name] = Boolean(ok); if (!ok) failures.push(name); };
const norm = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
const pathOf = (url) => { try { return new URL(url).pathname; } catch { return url; } };

let browser;
try {
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, locale: 'en-US', timezoneId: 'UTC' });
  const page = await context.newPage();
  page.on('response', (response) => {
    const pathname = pathOf(response.url());
    if (pathname.startsWith('/api/v1/public/articles')) receipt.api.push({ pathname, status: response.status() });
  });

  const started = Date.now();
  const listResponse = page.waitForResponse(
    (response) => pathOf(response.url()) === '/api/v1/public/articles', { timeout: 30000 });
  await page.goto(base + '/articles', { waitUntil: 'load', timeout: 60000 });
  const list = await listResponse;
  const listBody = await list.json();
  receipt.timingsMs.listApiMs = Date.now() - started;

  const link = page.locator('main a[href^="/articles/"]');
  await link.first().waitFor({ state: 'visible', timeout: 30000 });
  receipt.timingsMs.listRenderedMs = Date.now() - started;
  receipt.details.linkCount = await link.count();
  receipt.details.href = await link.first().getAttribute('href');
  receipt.details.listItemCount = Array.isArray(listBody.items) ? listBody.items.length : null;

  const clickStarted = Date.now();
  const detailResponse = page.waitForResponse(
    (response) => /^\/api\/v1\/public\/articles\/[^/]+$/.test(pathOf(response.url())), { timeout: 30000 });
  await link.first().click();
  await page.waitForURL((url) => /^\/articles\/[^/]+$/.test(pathOf(url)), { timeout: 30000 });
  receipt.timingsMs.detailNavigateMs = Date.now() - clickStarted;
  const detail = await detailResponse;
  const detailBody = await detail.json();

  const heading = page.locator('main h1').first();
  await heading.waitFor({ state: 'visible', timeout: 30000 });
  const domTitle = norm(await heading.innerText());
  const domArticle = norm(await page.locator('main article').first().innerText());
  receipt.details.domTitle = domTitle;
  receipt.details.apiTitle = detailBody.title;
  receipt.details.apiSlug = detailBody.slug;
  receipt.details.detailUrl = page.url();
  receipt.details.domArticleChars = domArticle.length;

  const expectedSlug = decodeURIComponent(String(receipt.details.href ?? '').replace('/articles/', ''));
  check(list.status() === 200, 'listApiStatus200');
  check(Array.isArray(listBody.items) && listBody.items.length > 0, 'listApiHasPublishedItems');
  check(receipt.details.linkCount > 0, 'listRenderedDetailLinks');
  check(detail.status() === 200, 'detailApiStatus200');
  check(detailBody.slug === expectedSlug, 'detailSlugMatchesClickedLink');
  check(domTitle === norm(detailBody.title), 'domTitleMatchesApiTitle');
  check(domArticle.includes(norm(detailBody.body).slice(0, 60)), 'domBodyContainsApiBody');
  check(pathOf(page.url()) === '/articles/' + detailBody.slug, 'detailUrlMatchesApiSlug');
  check(domArticle.length > 0, 'detailContentRendered');
  receipt.status = failures.length === 0 ? 'pass' : 'fail';
  receipt.failures = failures;
} catch (error) {
  receipt.error = error instanceof Error ? error.message : String(error);
  receipt.failures = failures;
} finally {
  if (browser) await browser.close();
  await writeFile(out, JSON.stringify(receipt, null, 2) + '\n', 'utf8');
}
process.exit(receipt.status === 'pass' ? 0 : 1);
OCF_FLOW
  # A failed measurement step still reaches the receipt: its exit code lands in
  # "$dir/<label>.exit" and the receipt judges it, so the run reports instead of
  # dying without evidence.
  run flow node "$dir/flow-check.mjs" "$base" "$dir/flow-check.json" "$arm" || true

  # 5. the §6 protocol measurement through the shared tool.
  run navigate node "$measure" navigate --arm "$arm" --url "$base/articles" \
    --cold 10 --warm 10 --action-selector "$selector" --action-expect-url '/articles/' \
    --out "$dir/navigate.json" --json || true

  # 6. §6 asset weight from the same production dist.
  run size node "$measure" size --arm "$arm" --dist "$OCF_CMS_DIST/dist" \
    --out "$dir/size.json" --json || true

  # 7. teardown and receipt.
  cleanup
}

capture_arm B
capture_arm E
cat > "$evidence/summary.mjs" <<'OCF_SUMMARY'
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const root = process.argv[2];
const arms = [['B', 'arm-b'], ['E', 'arm-e']];
const steps = ['frontend-types', 'frontend-build', 'backend', 'config', 'image', 'database',
  'migrate', 'seed', 'start', 'ready', 'route', 'fallback', 'api-list', 'api-list-check',
  'api-detail', 'api-detail-check', 'flow', 'navigate', 'size', 'cleanup'];

const summary = {
  schemaVersion: '1.0',
  kind: 'frontend-navigation-capture-receipt',
  experimentStatus: 'partial',
  notes: [
    'navigate and size are separate frontend-measure modes; each mode receipt is partial on its own and together they cover the 02-experiment §6 frontend metrics',
  ],
  unresolved: [],
  arms: {},
};
let failed = 0;

for (const [label, slug] of arms) {
  const dir = path.join(root, slug);
  const read = (name) => {
    try { return JSON.parse(readFileSync(path.join(dir, name), 'utf8')); } catch { return null; }
  };
  const exitOf = (name) => {
    try { return Number(readFileSync(path.join(dir, name + '.exit'), 'utf8').trim()); } catch { return null; }
  };
  const nav = read('navigate.json');
  const size = read('size.json');
  const flow = read('flow-check.json');

  // A metric stays unresolved only when neither mode receipt carries it.
  const navMissing = (nav && nav.unmeasured) || ['navigate receipt missing'];
  const sizeMissing = (size && size.unmeasured) || ['size receipt missing'];
  const unresolved = navMissing.filter((item) => sizeMissing.includes(item));
  for (const item of unresolved) summary.unresolved.push(label + ': ' + item);

  const stepExits = {};
  for (const name of steps) {
    stepExits[name] = exitOf(name);
    if (stepExits[name] !== 0) failed += 1;
  }
  if (!flow || flow.status !== 'pass') failed += 1;
  if (!nav || nav.status === 'not_run') failed += 1;
  if (!size || size.status === 'not_run') failed += 1;

  const cold = nav ? nav.measurements.navigation.cold : null;
  const warm = nav ? nav.measurements.navigation.warm : null;
  const assets = size ? size.measurements.assets : null;
  summary.arms[slug] = {
    arm: label,
    baseUrl: existsSync(path.join(dir, 'base.url'))
      ? readFileSync(path.join(dir, 'base.url'), 'utf8').trim() : null,
    navigate: {
      status: nav ? nav.status : null,
      runs: nav ? nav.protocol.runs : null,
      unmeasured: nav ? nav.unmeasured : null,
      deviations: nav ? nav.deviations : null,
      cold: cold ? {
        ttfbP50: cold.ttfbMs.p50,
        lcpP50: cold.lcpMs.p50,
        loadP95: cold.loadMs.p95,
        scriptedP95: cold.scriptedNavigationMs.p95,
        heapP50: cold.jsHeapUsedBytes.p50,
        missingAlt: cold.a11y.imagesMissingAlt,
      } : null,
      warm: warm ? {
        lcpP50: warm.lcpMs.p50,
        loadP95: warm.loadMs.p95,
        scriptedP95: warm.scriptedNavigationMs.p95,
      } : null,
    },
    assets: assets ? {
      status: size.status,
      distDir: assets.distDir,
      initialJs: {
        files: assets.initialJs.files,
        rawBytes: assets.initialJs.rawBytes,
        gzipBytes: assets.initialJs.gzipBytes,
        brotliBytes: assets.initialJs.brotliBytes,
      },
      initialCss: {
        files: assets.initialCss.files,
        rawBytes: assets.initialCss.rawBytes,
        gzipBytes: assets.initialCss.gzipBytes,
        brotliBytes: assets.initialCss.brotliBytes,
      },
      unresolvedReferences: assets.unresolved,
    } : null,
    flow: {
      status: flow ? flow.status : null,
      checks: flow ? flow.checks : null,
      failures: (flow && flow.failures) || [],
      timingsMs: flow ? flow.timingsMs : null,
      details: flow ? flow.details : null,
      error: flow ? flow.error : null,
    },
    steps: stepExits,
  };
}

const complete = failed === 0 && summary.unresolved.length === 0;
summary.experimentStatus = complete ? 'measured' : 'partial';
writeFileSync(path.join(root, 'receipt.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');
process.exit(complete ? 0 : 1);
OCF_SUMMARY
node "$evidence/summary.mjs" "$evidence"
printf '%s\n' "$evidence"
