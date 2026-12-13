# RFC-0004 — OrangeServe Go backend framework

Status: proposed (spec rev 0.3.0-draft; product target: v0.1 core) | Product: OrangeServe

## 1. Scope and design philosophy
Idiomatic Go, explicit composition, standard `net/http` handler/middleware and context. Use a currently supported stable Go version at M0; standard `http.ServeMux` method/path patterns (Go 1.22+ capability). Do not write a custom router, ORM, dependency injection container, custom Go compiler, or dynamic controller reflection. Use `pgx`/`sqlc` (or `database/sql` + generated query layer, chosen at M0), PostgreSQL, explicit versioned migrations, `log/slog`, and an OpenAPI code generator verified in M0. Prefer `go test`, `httptest`, fuzzing, and `-race`. Standard `http.Handler` interoperability is mandatory. No Node or LLM required to run compiled services. The Go module builds independently with `GOWORK=off`.

## 2. Layering, composition, and Go visibility semantics
```
cmd/server/main.go                 # composition root: config + explicit DI wiring
internal/features/articles/
  feature.json                     # slim boundary manifest (dependencies + optional publicSymbols)
  public.go                        # exported cross-feature contract (or dedicated contract/ subpackage)
  service.go                       # business use cases and invariants
  model.go                         # domain model where useful
  ports.go                         # consumer-owned repository interfaces where useful
  handler.go                       # HTTP transport adapter
  repository.go                    # feature-owned SQL adapter if simple
  service_test.go handler_test.go
internal/platform/{db,auth,log,clock}/
internal/shared/
internal/generated/                # generator-owned DTOs/registry (no manual edits)
```
Do not force all filenames into tiny features. Explicit dependencies are passed to constructors; `context.Context` is the first argument and never stored in structs.

**Resolving Go package exports vs `publicSymbols`:**
Go enforces visibility at the package boundary, so constructors and handler registration functions in `internal/features/<id>` must be exported for `cmd/server` wiring even when they are not meant for other features. To avoid dual-semantics conflict, OCF adopts one clean rule (choose default in M0 ADR):
1. **Default (Composition-root exemption):** `cmd/server` (the declared composition root) is explicitly exempt from cross-feature `publicSymbols` checks; all **cross-feature** imports (`internal/features/A` -> `internal/features/B`) are restricted to symbols listed in `B/feature.json#publicSymbols` (and must declare `serve:B` in `A/feature.json#dependencies`).
2. **Native-Go alternative:** Features may place cross-feature types/interfaces in a dedicated `contract/` subpackage and keep handlers/repos in `internal/`, letting the Go compiler enforce isolation natively.

## 3. Operation contract & OpenAPI M0 codegen spike
Illustrative target API, not compiling implementation:
```go
type CreateArticleInput struct { Title string; Body string }
type ArticleService struct { repo ArticleRepository; clock Clock }
func (s *ArticleService) Create(ctx context.Context, in CreateArticleInput) (Article, error) {
    return s.repo.Create(ctx, in)
}
// Composition root: explicit route metadata + typed operation adapter
op := orangeserve.Operation[CreateArticleInput, Article]{
    ID: "articles.create", HTTPOperationID: "createArticle",
    Execute: svc.Create, Validate: validateCreateArticle,
}
orangeserve.Register(mux, routeMetadata, op, options)
```
Design top-level generic functions/options with input bind/validate, explicit auth callback, execute, output encode/validate, and normalized errors; no runtime reflection-based route discovery. The Go analyzer auto-indexes `orangeserve.Register` calls and `HTTPOperationID` bindings so features do not need to duplicate operation lists in `feature.json`.

**Mandatory M0 OpenAPI codegen spike:** `benchmark/cms.openapi.json` starts on OpenAPI `3.1.1`. During M0, the implementer MUST run a real code-generation spike against the pinned Go and TypeScript generators. If the pinned Go generator has incomplete or lossy 3.1.1 support, record an M0 ADR and downgrade the shared contract to **OpenAPI 3.0.3** before freezing—never ship silent lossy codegen.

Lifecycle: recover + request ID -> request limits / context deadline -> authentication -> authorization -> bind + strict JSON validation (reject unknown keys, trailing tokens, oversize bodies, wrong content-type) -> service -> explicit service-owned transaction -> encode response -> safe logging/metrics. Use standard `http.Handler`, request context cancellation, graceful shutdown with bounded timeout, and server `ReadHeaderTimeout`/`IdleTimeout`/`WriteTimeout`. Never log credentials, request bodies, raw DB errors, or stack traces to clients.

## 4. Error and auth protocol
Use canonical RFC 9457-style `application/problem+json` (`type, title, status, code, requestId, detail?`). OrangeServe supports standard HTTP error mappings (`400/401/403/404/409/413/415/422/428/429/500/503`); for the benchmark CMS contract (`benchmark/01-cms-spec.md`), all syntax, schema, and parameter validation failures map uniformly to **`400 VALIDATION_ERROR`** (no `422` in CMS). Preserve `errors.Is`/`errors.As` internally; no panic for expected business errors. Include `X-Request-ID` in responses and logs. Never infer permissions from frontend metadata. Authenticate with secure server-stored sessions (hashed opaque IDs), Argon2id password hashing, `HttpOnly`/`Secure`/`SameSite=Lax` cookies (explicit test-only HTTP exception, never production default), CSRF header validation on state-changing authenticated requests, origin checks, and parameterized SQL.

## 5. Analyzer, build, and optional extensions
The Go analyzer binary uses `go/packages` with workspace/module root, build tags, and `GOOS`/`GOARCH`. It indexes AST/types, imports, declarations, named calls, explicit `orangeserve.Register` operations, and `*_test.go` files, marking dynamic interfaces/reflect/build-excluded files `unknown` as needed. It emits the shared IR protocol, checks declared dependencies, enforces cross-feature `publicSymbols` (with `cmd/server` exemption), detects cycles, and verifies OpenAPI `operationId` mapping without executing target code.

`ocf build --stack serve` wraps native `go build`; output is a deployable binary/OCI image with zero Node or LLM dependencies. `go test ./...` and `GOWORK=off go test ./...` are required. Optional post-v0.1 Dev Runtime Observer / debug bridge is deferred out of v0.1 core; if added later, it must be behind a separate build tag and proven absent from production binaries.

## 6. Acceptance IDs
| ID | Required evidence |
|---|---|
| OS-01 | Standalone Go scaffold builds/tests/runs without Node/LLM runtime; native `http.Handler` adapter works |
| OS-02 | Typed operation registry validates requests and returns safe structured errors; malformed JSON, extra keys, oversized payload and invalid enum tested |
| OS-03 | Cancellation/deadline, graceful shutdown, transaction rollback, concurrent requests and `-race` tested |
| OS-04 | Unauthorized access, ownership, state transitions, CSRF, SQL injection and log redaction tests fail closed |
| OS-05 | Deterministic OpenAPI-derived DTO/registry metadata, duplicate route/op rejection and drift detection (verified in M0 codegen spike) |
| OS-06 | Analyzer resolves static imports/symbols; cross-feature private access rejected while `cmd/server` wiring allowed; dynamic uncertainty surfaced |
| OS-07 | Context/impact includes service, handler, contract, tests and provenance; build tag ambiguity triggers conservative fallback |
| OS-08 | Independent Go module works with `GOWORK=off`; pinned dependency audit, zero unresolved high/critical reachable vulns |
| OS-09 | Production binary excludes dev-only tools and has zero model/Node runtime dependency |
| OS-10 | Same CMS contract, migrations, and functional/security behavior pass external evaluator parity against baseline (runtime load guardrails evaluated separately in M6) |
