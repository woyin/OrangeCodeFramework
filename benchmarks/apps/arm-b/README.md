# OrangeCMS — M4 Primary Control Arm B

Arm B is the **non-OCF best-practice control** for the M4 CMS benchmark: a Go
service that routes with **Gin v1.12.0** over `net/http` and persists to
PostgreSQL (pgx), plus a native Vue 3 SPA. It does not import
OrangeCodeFramework, OrangeServe, or OrangeView. It implements the frozen wire
contract in `benchmark/cms.openapi.json` and the rules in
`benchmark/01-cms-spec.md`.

## Layout

```
benchmarks/apps/arm-b/
├── backend/
│   ├── cmd/server/main.go            # migrate | seed | serve (default)
│   └── internal/
│       ├── api/                      # Gin router, problem envelope, auth, CSRF, handlers
│       ├── auth/                     # Argon2id hashing, opaque session tokens
│       ├── config/                   # environment configuration
│       ├── domain/                   # entities, roles, workflow/audit enums
│       ├── httpx/                    # RFC 9457 problem, JSON, request id, escaping
│       └── store/                    # PostgreSQL persistence (pgx/v5 + transactions)
└── frontend/                         # Vue 3 + Vite + TypeScript SPA
    └── src/{api,router,stores,views}
```

## Prerequisites

| Tool | Version used |
|---|---|
| Go | 1.27.5 (`GOWORK=off`, the module is standalone) |
| Node.js | 26.15.0 |
| pnpm | 10.32.1 |
| Docker | for the PostgreSQL 17.12 qualification run |

## Backend

Environment:

| Variable | Required | Meaning |
|---|---|---|
| `DATABASE_URL` | yes | PostgreSQL connection string |
| `ADDR` / `OCF_ADDR` | no | listen address, default `127.0.0.1:8080` |
| `ALLOW_INSECURE_COOKIE` | no | set to `1` for local HTTP so the session cookie omits `Secure` |
| `SESSION_TTL` | no | session lifetime, default `8h` |
| `SEED_PASSWORD` | no | overrides the seeded account secret |

```bash
cd benchmarks/apps/arm-b/backend
export GOWORK=off
export DATABASE_URL='postgres://orangecms:benchmark@127.0.0.1:55432/orangecms?sslmode=disable'

go build ./...                      # compile
go vet ./...                        # static checks
go test -race ./...                 # unit tests; the PostgreSQL tests skip without DATABASE_URL
DATABASE_URL=... go test -race ./... # also runs the store integration tests

go build -o /tmp/armb-server ./cmd/server
/tmp/armb-server migrate            # apply the schema (idempotent)
/tmp/armb-server seed               # insert the deterministic dataset (idempotent)
ADDR=127.0.0.1:18080 ALLOW_INSECURE_COOKIE=1 /tmp/armb-server serve
```

### Routing and dependencies

`go.mod` pins `github.com/gin-gonic/gin v1.12.0` exactly (the version in
`docs/benchmark-design.md`). The engine is built with `gin.New()` — Gin's own
logger and recovery middleware are not installed, because the surrounding
`net/http` chain keeps the existing request-id, panic-recovery and access-log
behaviour for every route.

```
Handler() = withRequestID( withRecovery( withLogging( gin.Engine ) ) )
gin.Engine
├── NoRoute  -> 404 NOT_FOUND problem        (unmatched path)
├── NoMethod -> 405 METHOD_NOT_ALLOWED problem (known path, unsupported method)
└── Group("/api/v1", publishPathValues)
    ├── health, auth, me, public, articles, categories, users, audit
    └── GET handlers are also registered for HEAD, as net/http method patterns do
```

Route handlers stay plain `net/http` functions. Gin only selects the handler and
publishes its route parameters via `Request.SetPathValue`, so the handlers and
validators keep reading `r.PathValue("id")`/`r.PathValue("slug")` and the auth,
CSRF and permission checks are unchanged. `RedirectTrailingSlash` and
`RedirectFixedPath` are disabled so an unmatched path or method always yields the
problem envelope instead of a redirect, and `SetTrustedProxies(nil)` keeps
`X-Forwarded-For` out of the login rate limiter.

Direct dependencies: `github.com/gin-gonic/gin v1.12.0`,
`github.com/jackc/pgx/v5 v5.13.0`, `golang.org/x/crypto v0.61.0`. Pinning Gin
also pulls Gin's transitive tree (validator, sonic, protobuf, bson, quic-go) into
`go.sum`; those modules are needed by Gin's binding packages and are licence-checked
in `docs/benchmark-design.md`.

### Seeded accounts

Every seeded account uses the benchmark secret (the evaluator default
`CMS_USER_PASSWORD`, here `Benchmark-Passw0rd-1`):

| Email | Role | Active |
|---|---|---|
| admin@example.com | admin | yes |
| admin2@example.com | admin | yes |
| editor@example.com | editor | yes |
| editor2@example.com | editor | yes |
| author@example.com | author | yes |
| author2@example.com | author | yes |
| author3@example.com | author | yes |
| author4@example.com | author | yes |
| disabled@example.com | author | **no** |

Seed data also contains four categories and three articles (two published, one
draft) with fixed identifiers and fixed timestamps, so repeated `seed` runs add
nothing.

## Frontend

```bash
cd benchmarks/apps/arm-b/frontend
pnpm install --ignore-workspace     # standalone project, outside the repo workspace
pnpm exec vue-tsc --noEmit          # strict type check, exit 0
pnpm exec vite build                # production build, exit 0

# dev server with the /api proxy (default target http://127.0.0.1:8080)
VITE_API_TARGET=http://127.0.0.1:18080 pnpm exec vite --port 5173 --strictPort
```

Pages:

| Path | Purpose |
|---|---|
| `/articles` | public catalogue: search, category filter, paging |
| `/articles/:slug` | public reader; drafts and archived articles render a 404 view |
| `/login` | keyboard-accessible form, generic invalid-credentials message, local-only redirect |
| `/admin` | dashboard: article counts by accessible status, current user |
| `/admin/articles` | console list with status/search/category filters and paging |
| `/admin/articles/new`, `/admin/articles/:id/edit` | editor with version display, conflict reload, workflow buttons, delete confirmation, unsaved-changes guard |
| `/admin/categories` | create, rename, delete; explains `CATEGORY_IN_USE` |
| `/admin/users` | admin-only create/disable; explains self-disable and last-admin protection |
| `/admin/audit` | admin-only paginated audit log |

## API contract (22 operations, base path `/api/v1`)

| Method | Path | Notes |
|---|---|---|
| GET | `/health/live` | `{"status":"ok"}` |
| GET | `/health/ready` | database ping, `503 SERVICE_UNAVAILABLE` when down |
| POST | `/auth/login` | `401 INVALID_CREDENTIALS` for unknown email, wrong password and disabled account |
| POST | `/auth/logout` | `204`, requires CSRF, revokes the session |
| GET | `/me` | `{user, csrfToken}` |
| GET | `/public/articles` | published only, `publishedAt desc, id asc` |
| GET | `/public/articles/{slug}` | published only, HTML-escaped body |
| GET | `/public/categories` | anonymous, `name asc, id asc` |
| GET | `/articles` | console list, `updatedAt desc, id asc`, authors see their own |
| POST | `/articles` | creates draft v1, `ETag "1"` |
| GET | `/articles/{id}` | includes `ETag` |
| PUT / PATCH | `/articles/{id}` | draft only, `If-Match` required |
| DELETE | `/articles/{id}` | draft only, `204`, audit retained |
| POST | `/articles/{id}/transition` | `submit`, `approve`, `reject`, `archive` |
| GET | `/articles/{id}/revisions` | additive revision history (not part of the frozen OpenAPI) |
| POST | `/articles/{id}/revisions/{version}/restore` | additive restore of an earlier revision |
| GET | `/categories` | console list, authenticated |
| POST | `/categories` | editor or admin |
| PUT / PATCH | `/categories/{id}` | editor or admin |
| DELETE | `/categories/{id}` | `409 CATEGORY_IN_USE` when referenced |
| GET | `/users` | admin only, `createdAt desc, id asc` |
| POST | `/users` | admin only, `409 EMAIL_CONFLICT` on duplicate email |
| PATCH | `/users/{id}` | admin only, self-disable and last-admin protected |
| GET | `/audit` | admin only, `timestamp desc, id asc` |

Error precedence is enforced by construction: `415` and `413` are decided
before authentication, then `401`, then `403` (CSRF before role), then `404`,
then `428`, then `400`, then domain `409`. Every response carries
`X-Request-ID`, and every error body is `application/problem+json` with exactly
`type, title, status, code, requestId` and an optional `detail`.

Security behaviours implemented and covered by the acceptance suite:

- Argon2id (64 MiB, 2 passes, 4 lanes) hashes; the encoded hash records its own parameters.
- Opaque 256-bit session tokens; only the SHA-256 hash is stored.
- Session cookie `HttpOnly`, `SameSite=Lax`, `Secure` unless `ALLOW_INSECURE_COOKIE=1`.
- Per-session CSRF secret required in `X-CSRF-Token` on every authenticated mutation.
- Optimistic locking: `SELECT … FOR UPDATE` plus `WHERE version = $expected`, so two
  concurrent writes yield exactly one `200` and one `409 VERSION_CONFLICT`.
- Audit rows are written in the same transaction as the mutation, so a rejected
  mutation never appends a success event.

## Qualification (real PostgreSQL 17.12)

```bash
# 1. temporary database
docker run -d --name armb-pg \
  -e POSTGRES_USER=orangecms -e POSTGRES_PASSWORD=benchmark -e POSTGRES_DB=orangecms \
  -p 55432:5432 postgres:17.12
until docker exec armb-pg pg_isready -U orangecms -d orangecms; do sleep 1; done

# 2. schema, seed, server
export DATABASE_URL='postgres://orangecms:benchmark@127.0.0.1:55432/orangecms?sslmode=disable'
cd benchmarks/apps/arm-b/backend
GOWORK=off go build -o /tmp/armb-server ./cmd/server
/tmp/armb-server migrate
/tmp/armb-server seed
ADDR=127.0.0.1:18080 ALLOW_INSECURE_COOKIE=1 /tmp/armb-server serve &

# 3. external acceptance suite (from the repository root)
cd -
node benchmarks/evaluator/cms-suite.mjs --base-url http://127.0.0.1:18080 --json
echo "suite exit=$?"     # 0 means every check passed

# 4. cleanup
docker rm -f armb-pg
```

Expected result: `"status": "pass"`, `passed: 71`, `failed: 0`, exit code `0`.

## Known limits

- The Gin route table is covered by `internal/api/router_test.go`: it asserts every
  frozen operation (plus the two additive revision operations) is registered, that
  path parameters reach the handlers, and that 404/405 answer the problem envelope.
- `HEAD` is registered explicitly alongside every read operation because Gin, unlike
  `net/http` method patterns, does not serve `HEAD` from a `GET` route.

- `GET /articles/{id}/revisions` and the restore endpoint are additive; the frozen
  OpenAPI lists 22 operations and does not describe them.
- The backend serves only JSON. In production a reverse proxy serves the built
  SPA from `frontend/dist` and forwards `/api` to the Go process, which is what the
  Vite dev proxy emulates locally.
- Login rate limiting is an in-process counter (30 failed attempts per minute per
  client address). A multi-instance deployment needs a shared store.
