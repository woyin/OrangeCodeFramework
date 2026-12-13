#!/bin/sh
# Verify the common runtime fixture and both workloads against disposable PostgreSQL.
set -eu
if [ "$#" -ne 1 ]; then
  printf '%s\n' 'Usage: sh benchmarks/analysis/runtime-smoke.sh NEW_EVIDENCE_DIR' >&2
  exit 2
fi
root=$(CDPATH= cd "$(dirname "$0")/../.." && pwd)
mkdir "$1"
evidence=$(CDPATH= cd "$1" && pwd)
cd "$root"
container=
server=
cleanup() {
  if [ -n "$server" ]; then kill "$server" 2>/dev/null || true; wait "$server" 2>/dev/null || true; fi
  if [ -n "$container" ]; then docker rm -f "$container" >/dev/null; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
container=$(docker run --rm -d -e POSTGRES_USER=ocf -e POSTGRES_PASSWORD=ocf -e POSTGRES_DB=cms -p 127.0.0.1::5432 postgres:17.12)
psql_local() { docker exec -i "$container" psql -X -qAt -v ON_ERROR_STOP=1 -U ocf "$@"; }
wait_for() {
  tries=0
  until "$@" >/dev/null 2>&1; do
    tries=$((tries + 1))
    if [ "$tries" -ge 30 ]; then return 1; fi
    sleep 1
  done
}
wait_for docker exec "$container" pg_isready -h 127.0.0.1 -U ocf -d cms
bind=$(docker port "$container" 5432/tcp)
for db in seed b e; do psql_local -d cms -c "CREATE DATABASE $db"; done
for arm in b e; do
  (cd "benchmarks/apps/arm-$arm/backend" && GOWORK=off go build -mod=readonly -trimpath -o "$evidence/server-$arm" ./cmd/server)
  DATABASE_URL="postgres://ocf:ocf@$bind/$arm?sslmode=disable" "$evidence/server-$arm" migrate > "$evidence/$arm.migrate.log" 2>&1
done
DATABASE_URL="postgres://ocf:ocf@$bind/seed?sslmode=disable" "$evidence/server-b" migrate > "$evidence/seed.migrate.log" 2>&1
DATABASE_URL="postgres://ocf:ocf@$bind/seed?sslmode=disable" "$evidence/server-b" seed > "$evidence/seed.log" 2>&1
fixture_hash=$(psql_local -d seed -c "SELECT password_hash FROM users WHERE email='admin@example.com'")
test -n "$fixture_hash"
fixture_credential=$(node --input-type=module -e 'import {DEFAULT_USERS} from "./benchmarks/evaluator/cms-suite.mjs"; console.log(DEFAULT_USERS.admin.password)')
printf '%s\n' 'archived|2000' 'categories|100' 'draft|2000' 'in_review|3000' 'published|3000' 'users|100' > "$evidence/expected.counts"
for arm in b e; do
  psql_local -d "$arm" -v "fixture_hash=$fixture_hash" < benchmarks/analysis/runtime-seed.sql > "$evidence/$arm.load.log" 2>&1
  if psql_local -d "$arm" -v "fixture_hash=$fixture_hash" < benchmarks/analysis/runtime-seed.sql > "$evidence/$arm.repeat.log" 2>&1; then exit 1; else printf '%s\n' "$?" > "$evidence/$arm.repeat.exit"; fi
  psql_local -d "$arm" -c "SELECT 'users', count(*) FROM users UNION ALL SELECT 'categories', count(*) FROM categories UNION ALL SELECT status, count(*) FROM articles GROUP BY status ORDER BY 1;" > "$evidence/$arm.counts"
  diff -u "$evidence/expected.counts" "$evidence/$arm.counts"
  psql_local -d "$arm" -c "SELECT md5(string_agg(row(id,title,slug,body,category_id,author_id,status,version,created_at,updated_at,published_at)::text,E'\\n' ORDER BY id)) FROM articles;" > "$evidence/$arm.digest"
done
diff -u "$evidence/b.digest" "$evidence/e.digest"
test "$(psql_local -d b -c 'SELECT count(*) FROM article_revisions')" = 10000
for arm in b e; do
  port=$(node -e 'const s=require("node:net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()});')
  base="http://127.0.0.1:$port"
  DATABASE_URL="postgres://ocf:ocf@$bind/$arm?sslmode=disable" ADDR="127.0.0.1:$port" OCF_ADDR="127.0.0.1:$port" ALLOW_INSECURE_COOKIE=1 "$evidence/server-$arm" serve > "$evidence/$arm.server.log" 2>&1 &
  server=$!
  wait_for curl --max-time 1 -fsS "$base/api/v1/health/ready"
  for mode in seeded-read seeded-mixed; do
    rc=0
    node scripts/bench.mjs runtime --arm "$(printf '%s' "$arm" | tr 'be' 'BE')" --base-url "$base" \
      --mode open-loop --rates 20 --duration-sec 1 --workload "$mode" \
      --auth-email runtime-1@example.test --auth-password "$fixture_credential" \
      --out "$evidence/$arm.$mode.json" --json > "$evidence/$arm.$mode.log" 2>&1 || rc=$?
    printf '%s\n' "$rc" > "$evidence/$arm.$mode.exit"
    test "$rc" = 0
  done
  test "$(psql_local -d "$arm" -c "SELECT count(*) FROM articles WHERE slug LIKE 'runtime-load-%' AND status = 'draft'")" = 2
  kill "$server"
  wait "$server"
  server=
done
printf '%s\n' "$evidence"
