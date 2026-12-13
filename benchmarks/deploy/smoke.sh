#!/bin/sh
set -eu
if [ "$#" -ne 2 ]; then
  printf '%s\n' 'Usage: sh benchmarks/deploy/smoke.sh B|E NEW_EVIDENCE_DIR' >&2
  exit 2
fi
case $1 in B) arm=arm-b ;; E) arm=arm-e ;; *) exit 2 ;; esac
root=$(CDPATH= cd "$(dirname "$0")/../.." && pwd)
mkdir "$2"
evidence=$(CDPATH= cd "$2" && pwd)
app="$root/benchmarks/apps/$arm"
export OCF_CMS_DIST="$evidence/build"
export OCF_BACKEND_DOCKERFILE="$root/benchmarks/deploy/Dockerfile"
export OCF_DB_SECRET=$(node -p 'require("node:crypto").randomBytes(24).toString("hex")')
project="ocf-$arm-$(node -p 'require("node:crypto").randomBytes(6).toString("hex")')"
compose() { docker compose -p "$project" -f "$root/benchmarks/deploy/compose.yaml" "$@"; }
run() {
  label=$1
  shift
  printf '%s\n' "$@" > "$evidence/$label.argv"
  rc=0
  "$@" > "$evidence/$label.stdout" 2> "$evidence/$label.stderr" || rc=$?
  printf '%s\n' "$rc" > "$evidence/$label.exit"
  return "$rc"
}
cleanup() { run cleanup compose down --volumes --rmi local; }
mkdir "$OCF_CMS_DIST"
(cd "$app/frontend" && run frontend npm run build)
cp -R "$app/frontend/dist" "$OCF_CMS_DIST/dist"
arch=$(docker version --format '{{.Server.Arch}}')
(cd "$app/backend" && export GOOS=linux GOARCH="$arch" CGO_ENABLED=0 GOWORK=off && run backend go build -trimpath -mod=readonly -o "$OCF_CMS_DIST/server" ./cmd/server)
run config compose config --quiet
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
run image compose build backend
run database compose up -d --wait postgres
run migrate compose run --rm --no-deps backend migrate
run seed compose run --rm --no-deps backend seed
run start compose up -d --no-build --wait --wait-timeout 45
base="http://$(compose port frontend 80)"
run ready curl --retry 10 --retry-connrefused --retry-delay 1 --max-time 5 -fsS "$base/api/v1/health/ready"
run route curl --max-time 5 -fsS "$base/admin/articles/new"
run fallback cmp "$OCF_CMS_DIST/dist/index.html" "$evidence/route.stdout"
run qualification node "$root/benchmarks/evaluator/cms-suite.mjs" --base-url "$base" --json
run workflow node "$root/benchmarks/evaluator/cms-workflow.mjs" --base-url "$base" --json
run restart compose restart backend
run articles curl --retry 10 --retry-connrefused --retry-delay 1 --max-time 5 -fsS "$base/api/v1/public/articles"
run verify node -e 'const assert=require("node:assert/strict"); const data=JSON.parse(require("node:fs").readFileSync(process.argv[1])); assert.ok(data.items.length > 0);' "$evidence/articles.stdout"
printf '%s\n' "$evidence"
