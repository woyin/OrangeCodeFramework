# RFC-0004 — OrangeServe Go backend framework

Status: proposed | Product: OrangeServe

## 1. Scope and design philosophy
Idiomatic Go, explicit composition, standard `net/http` handler/middleware and context. Use a currently supported stable Go version at M0; standard ServeMux method/path patterns (Go 1.22+ capability). Do not write a router, ORM, dependency injection container, custom Go compiler or dynamic controller reflection. Use pgx/sqlc (or database/sql + generated query layer, chosen M0), PostgreSQL, migrations, slog, OpenAPI generator with verified 3.1 support. Prefer `go test`, httptest, fuzzing and race detector. Standard handler interoperability is mandatory. No Node or LLM required to run compiled service. Go module builds independently of monorepo workspaces.

## 2. Layering and composition
```
cmd/server/main.go                 # config + explicit composition
internal/features/articles/
  feature.json
  public.go                        # exported cross-feature contract
  service.go                       # business use cases and invariants
  model.go                         # domain model where useful
  ports.go                         # consumer-owned repository interfaces where useful
  handler.go                       # HTTP transport adapter
  repository.go                    # feature-owned SQL adapter if simple
  service_test.go handler_test.go
internal/platform/{db,auth,log,clock}/
internal/shared/
internal/generated/                 # generated DTOs/registry (no manual edits)
```
Do not force all filenames into each tiny feature. Domain/service can be independent of transport. Use concrete types until interface aids testability or multiple implementations. Explicit dependencies passed to constructors; context as first argument, never stored in service. No global DI or service locator. `public.go` is convention, package exports alone are not feature permission; analyzer enforces declared public symbol allowlist (Go exports from same package may require explicit `publicSymbols` or isolated facade package; choose and test M0). Cross-feature use via public contract only; no direct access to another feature's repository/DB internals.

## 3. Operation contract
Illustrative target API, not compiling implementation:
```
type CreateArticleInput struct { Title string; Body string }
type ArticleService struct { repo ArticleRepository; clock Clock }
func (s *ArticleService) Create(ctx context.Context, in CreateArticleInput) (Article, error) {
    // domain validation and authorized transaction
    return s.repo.Create(ctx, in)
}
// Composition root: explicit route metadata + typed operation adapter
op := orangeserve.Operation[CreateArticleInput, Article]{
    ID: "articles.create", Execute: svc.Create,
    Validate: validateCreateArticle,
}
orangeserve.Register(mux, routeMetadata, op, options)
```
Design typed functions/options with input bind/validate, explicit auth callback, execute, output encode/validate, normalized errors and observer hooks. Use top-level generic functions (Go methods cannot declare independent type params); no runtime reflection-based route discovery. Generate transport registry and DTOs from OpenAPI + manifests; keep business service logic handwritten. Validate content type, request size, JSON body, unknown keys, trailing tokens and required values; path/query parsing explicit. If standard tooling cannot support 3.1 features, select interoperable subset or documented contract downgrade via ADR before freeze; no silent lossy generation.

Lifecycle: recover and request ID -> request limits / context deadline -> authentication -> authorization -> bind + validate -> service -> transaction -> encode response -> safe logging/metrics. Exact ordering of auth and bind may differ for resource-level checks; enforce before mutation/reading protected data. Use standard `http.Handler`, request context cancellation, graceful shutdown with bounded timeout, server read header/idle/write timeouts, health/readiness. Use response validation in dev/test plus cheap necessary prod validation. Handle serialization before committing status where practical. Do not log bodies, credentials, raw DB errors or stack traces to clients. Retry only explicit safe/idempotent operations. No exactly-once guarantee; support explicit idempotency key for selected writes later. Transaction boundaries set by service; no implicit per-request transaction; rollback on error/panic, test cancellation. Outbound external calls with deadlines.

## 4. Error and auth protocol
Use canonical API problem object from benchmark OpenAPI (RFC 9457-style fields), map safe codes to HTTP 400/401/403/404/409/413/415/422/429/500 as appropriate. Preserve errors.Is/As in internal chain; no panic for expected business error. Request ID in response and logs. Never infer permissions from frontend metadata. Authenticate with secure session or approved token strategy; deny default, check resource ownership/state in service, fail closed on config errors, no data leakage for unauthenticated/unauthorized actors. Explicit middleware extension order and tests. Use password hashing library, session cookie HttpOnly Secure (TLS), SameSite, CSRF on state-changing authenticated requests, origin checks; benchmark uses same-origin reverse proxy, test-only HTTP cookie exception explicitly configured, no production insecure default. Parameterized SQL; no raw interpolation. Migrations versioned, run explicitly, transactional when possible.

## 5. Analyzer and build
Go analyzer binary uses go/packages with workspace/module root, build tags and target GOOS/GOARCH. Read AST/types, imports, declarations, named function calls, explicit registered operations, test files; mark dynamic interfaces/reflect/build excluded files unknown as needed. Emit same graph protocol, relative paths, stable IDs, source locations. Check declared dependencies, public API, cycles, OpenAPI operation ID mapping. Do not execute target service or arbitrary generator while scanning. `go generate` allowed only explicit trusted command; generation deterministic. `ocf build --stack serve` wraps native build; output deployable binary/OCI image with no dev agent tools; graceful shutdown tests. `go test ./...` and `GOWORK=off go test ./...` required. Runtime structured logging/trace with request ID and operation ID; production metrics optional, debug bridge separate build-tag or separate dev binary with artifact check. Go-only users can use framework without OrangeView; document how to register raw handler and migrate off OCF.

## 6. Acceptance IDs
| ID | Required evidence |
|---|---|
| OS-01 | Standalone Go scaffold builds/tests/runs without Node/LLM runtime; native http.Handler adapter works |
| OS-02 | Typed operation registry validates requests/returns safe structured errors; malformed JSON, extra keys, oversized payload and invalid enum tested |
| OS-03 | Cancellation/deadline, graceful shutdown, transaction rollback, concurrent requests and race detector tested |
| OS-04 | Unauthorized access, ownership, state transitions, CSRF, SQL injection and redaction tests fail closed |
| OS-05 | Deterministic OpenAPI-derived DTO/client metadata, duplicate route/op rejection and drift detection |
| OS-06 | Analyzer resolves static imports/symbols; private cross-feature access and bad manifest rejected; dynamic uncertainty surfaced |
| OS-07 | Context/impact includes service, handler, contract, tests and provenance; build tag ambiguity conservative fallback |
| OS-08 | Independent go module works GOWORK=off; pinned dependency audit, no high/critical reachable unresolved vulns |
| OS-09 | Dev observation correlated with frontend request; production artifact excludes debug bridge; no production model dependency |
| OS-10 | Same CMS contract, migrations, behavior and load profile pass external evaluator against baseline |
