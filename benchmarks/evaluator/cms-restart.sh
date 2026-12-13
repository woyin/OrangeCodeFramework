#!/bin/sh
set -eu

if [ "$#" -ne 2 ]; then
  printf '%s
' 'Usage: sh benchmarks/evaluator/cms-restart.sh B|E NEW_EVIDENCE_DIR' >&2
  exit 2
fi
case "$1" in
  B) arm=arm-b; address_key=ADDR ;;
  E) arm=arm-e; address_key=OCF_ADDR ;;
  *) exit 2 ;;
esac
root=$(CDPATH= cd "$(dirname "$0")/../.." && pwd)
mkdir "$2"
evidence=$(CDPATH= cd "$2" && pwd)
backend="$root/benchmarks/apps/$arm/backend"
binary="$evidence/server"
server_pid=
container=
cleanup() {
  if [ -n "$server_pid" ]; then
    kill "$server_pid" 2>/dev/null || true
    wait "$server_pid" 2>/dev/null || true
  fi
  if [ -n "$container" ]; then docker rm -f "$container" >/dev/null; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

run() {
  label="$1"
  shift
  printf '%s
' "$@" > "$evidence/$label.argv"
  rc=0
  "$@" > "$evidence/$label.stdout" 2> "$evidence/$label.stderr" || rc=$?
  printf '%s
' "$rc" > "$evidence/$label.exit"
  return "$rc"
}
wait_for() {
  attempt=0
  until "$@" >/dev/null 2>&1; do
    attempt=$((attempt + 1))
    if [ "$attempt" -ge 60 ]; then return 1; fi
    sleep 1
  done
}

cd "$backend"
export GOWORK=off
run build go build -mod=readonly -trimpath -o "$binary" ./cmd/server
run postgres docker run --rm -d -e POSTGRES_USER=ocf -e POSTGRES_PASSWORD=ocf -e POSTGRES_DB=cms -p 127.0.0.1::5432 postgres:17.12
read -r container < "$evidence/postgres.stdout"
run ready wait_for docker exec "$container" pg_isready -h 127.0.0.1 -U ocf -d cms
bind=$(docker port "$container" 5432/tcp)
export DATABASE_URL="postgres://ocf:ocf@$bind/cms?sslmode=disable"
run migrate "$binary" migrate
run seed "$binary" seed
seed_snapshot="SELECT jsonb_build_object(
  'users', (SELECT jsonb_agg(jsonb_build_array(email, display_name, role, active, created_at) ORDER BY email) FROM users),
  'categories', (SELECT jsonb_agg(jsonb_build_array(slug, name) ORDER BY slug) FROM categories),
  'articles', (SELECT jsonb_agg(jsonb_build_array(a.slug, a.title, a.body, c.slug, u.email, a.status, a.version, a.created_at, a.published_at, to_jsonb(a.tags)) ORDER BY a.slug)
    FROM articles a JOIN categories c ON c.id = a.category_id JOIN users u ON u.id = a.author_id));"
run seed-snapshot-before docker exec "$container" psql -X -v ON_ERROR_STOP=1 -U ocf -d cms -Atq -c "$seed_snapshot"
run migrate-repeat "$binary" migrate
run seed-repeat "$binary" seed
run seed-snapshot-after docker exec "$container" psql -X -v ON_ERROR_STOP=1 -U ocf -d cms -Atq -c "$seed_snapshot"
run seed-idempotent cmp "$evidence/seed-snapshot-before.stdout" "$evidence/seed-snapshot-after.stdout"

port=$(node --input-type=module -e 'import {createServer} from "node:net"; const s=createServer(); s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()});')
base="http://127.0.0.1:$port/api/v1"
for phase in before after; do
  env "$address_key=127.0.0.1:$port" ALLOW_INSECURE_COOKIE=1 "$binary" serve > "$evidence/$phase.server.log" 2>&1 &
  server_pid=$!
  run "$phase-ready" wait_for curl --max-time 1 --fail --silent "$base/health/ready"
  if [ "$phase" = before ]; then
    run qualification node "$root/benchmarks/evaluator/cms-suite.mjs" --base-url "http://127.0.0.1:$port" --json
    run categories node "$root/benchmarks/evaluator/cms-categories.mjs" --base-url "http://127.0.0.1:$port" --json
    run audit-db node "$root/benchmarks/evaluator/cms-audit-db.mjs" --base-url "http://127.0.0.1:$port" --container "$container" --json
    run users node "$root/benchmarks/evaluator/cms-users.mjs" "http://127.0.0.1:$port"
    if [ "${CMS_BROWSER_TEST:-0}" = 1 ]; then
      run browser sh "$root/benchmarks/evaluator/cms-users-browser.sh" "$arm" "http://127.0.0.1:$port" "$evidence"
      run browser-coverage node "$root/scripts/browser-coverage.mjs" "${arm#arm-}" --api "http://127.0.0.1:$port"
    fi
    # A unique article marker makes a fallback to seeded or in-memory data observable.
    marker=$(node -p 'require("node:crypto").randomUUID()')
    run mark docker exec "$container" psql -v ON_ERROR_STOP=1 -U ocf -d cms -Atq -c \
      "UPDATE articles SET title = 'OCF restart $marker' WHERE id = (SELECT id FROM articles WHERE status = 'published' ORDER BY slug LIMIT 1) RETURNING slug;"
    read -r slug < "$evidence/mark.stdout"
    test -n "$slug"
  fi
  run "$phase-article" curl --max-time 5 --fail --silent --show-error "$base/public/articles/$slug"
  kill "$server_pid"
  run "$phase-exit" wait "$server_pid"
  server_pid=
done
run persisted node -e 'const fs=require("node:fs"),assert=require("node:assert/strict");const [before,after,marker]=process.argv.slice(1);const first=JSON.parse(fs.readFileSync(before));const second=JSON.parse(fs.readFileSync(after));assert.equal(first.title,"OCF restart "+marker);assert.deepEqual(second,first);' "$evidence/before-article.stdout" "$evidence/after-article.stdout" "$marker"
printf '%s\n' "$evidence"
