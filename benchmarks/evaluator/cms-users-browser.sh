#!/bin/sh
set -eu

arm="$1"
api="$2"
evidence="$3"
root=$(CDPATH= cd "$(dirname "$0")/../.." && pwd)
case "$arm" in
  arm-b) email='#user-email'; name='#user-name'; credential='#user-secret' ;;
  arm-e) email='#new-user-email'; name='#new-user-name'; credential='#new-user-credential' ;;
  *) exit 2 ;;
esac
port=$(node --input-type=module -e 'import {createServer} from "node:net"; const s=createServer(); s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()});')
session="ocf-users-$port"
front="http://127.0.0.1:$port"
browser() { agent-browser --session "$session" "$@"; }
cd "$root/benchmarks/apps/$arm/frontend"
VITE_API_TARGET="$api" OCF_API_ORIGIN="$api" node node_modules/vite/bin/vite.js preview --host 127.0.0.1 --port "$port" --strictPort > "$evidence/browser-preview.log" 2>&1 &
preview=$!
cleanup() {
  browser close >/dev/null 2>&1 || true
  kill "$preview" 2>/dev/null || true
  wait "$preview" 2>/dev/null || true
}
trap cleanup EXIT
for attempt in $(seq 1 30); do
  if curl --max-time 1 -fsS "$front/login" >/dev/null 2>&1; then break; fi
  sleep 1
done
admin_email=$(cd "$root" && node --input-type=module -e 'import {resolveUsers} from "./benchmarks/evaluator/cms-suite.mjs"; console.log(resolveUsers().admin.email)')
admin_secret=$(cd "$root" && node --input-type=module -e 'import {resolveUsers} from "./benchmarks/evaluator/cms-suite.mjs"; console.log(resolveUsers().admin.password)')
browser open "$front/admin/users"
browser wait 'form input[type=email]'
browser press Tab
browser wait --fn 'document.activeElement?.textContent.trim() === "Skip to content"'
browser press Enter
browser wait --fn 'document.activeElement?.matches("main")'
browser set viewport 390 844
browser fill 'form input[type=email]' "$admin_email"
browser fill 'form input[type=password]' 'invalid-local-fixture-credential'
browser press Enter
browser wait '[role=alert]'
browser snapshot -i > "$evidence/login-error.snapshot"
browser --json a11y > "$evidence/login-error-axe.json"
browser fill 'form input[type=password]' "$admin_secret"
browser press Enter
browser wait "$email"
browser --json a11y > "$evidence/users-axe.json"
new_email="cms-ui-$(node -p 'require("node:crypto").randomUUID()')@example.test"
browser fill "$email" "$new_email"
browser fill "$name" 'CMS browser lifecycle'
browser fill "$credential" "$admin_secret"
browser click 'form button[type=submit]'
browser wait --text "$new_email"
browser snapshot -i > "$evidence/users-created.snapshot"
row=$(browser eval "Array.from(document.querySelectorAll('tbody tr')).findIndex(row=>row.textContent.includes('$new_email'))+1")
case "$row" in ''|0|*[!0-9]*) exit 1 ;; esac
browser click "tbody tr:nth-child($row) button"
browser wait --fn "Array.from(document.querySelectorAll('tbody tr')).some(row => row.textContent.includes('$new_email') && /disabled|inactive/i.test(row.cells[3].textContent))"
browser get text "tbody tr:nth-child($row) td:nth-child(4)" > "$evidence/user-state.txt"
rg -qi 'disabled|inactive' "$evidence/user-state.txt"
browser snapshot -i > "$evidence/users-disabled.snapshot"

audit_page() {
  label="$1"
  browser wait 'main h1'
  browser wait --fn '!document.querySelector("main [role=status]")'
  browser eval '({width:document.documentElement.scrollWidth,viewport:innerWidth})' > "$evidence/$label.overflow.json"
  browser --json a11y > "$evidence/$label-axe.json"
  browser snapshot -i > "$evidence/$label.snapshot"
}
. "$root/benchmarks/evaluator/cms-dashboard-browser.sh"
for route in articles admin/articles admin/articles/new admin/categories admin/audit; do
  browser open "$front/$route"
  audit_page "$(printf '%s' "$route" | tr / -)"
done
browser open "$front/articles"
browser wait 'main a[href^="/articles/"]'
browser click 'main a[href^="/articles/"]'
audit_page article-detail
browser open "$front/admin/articles"
browser wait 'main a[href$="/edit"]'
browser click 'main a[href$="/edit"]'
audit_page article-edit
node --input-type=module -e '
  import { readFileSync } from "node:fs";
  for (const path of process.argv.slice(1)) {
    const audit = JSON.parse(readFileSync(path));
    if (!audit.success || audit.data.violations.some(({impact}) => ["serious", "critical"].includes(impact))) {
      console.error(path, audit.data?.violations.map(({id, impact}) => ({id, impact})));
      process.exitCode = 1;
    }
  }
' "$evidence"/*-axe.json
node --input-type=module -e '
  import { readFileSync } from "node:fs";
  for (const path of process.argv.slice(1)) {
    const { viewport, width } = JSON.parse(readFileSync(path));
    if (viewport !== 390 || !Number.isFinite(width) || width > viewport) {
      console.error(path, { viewport, width });
      process.exitCode = 1;
    }
  }
' "$evidence"/*.overflow.json

. "$root/benchmarks/evaluator/cms-article-browser.sh"
. "$root/benchmarks/evaluator/cms-categories-browser.sh"
