# RFC-0001 — OrangeCodeFramework architecture

Status: proposed | Applies to OrangeView, OrangeServe, OrangeCore

## 1. Thesis and non-goals
Existing frameworks optimize human productivity and runtime. OCF hypothesizes that a structured, locally queryable engineering model plus executable constraints improves agent task success and reduces exploration, rework, and architecture drift. These are hypotheses, not guaranteed benefits. Human maintainability, interoperability, security, and runtime efficiency are non-negotiable. No AI call is required for building or running an application. No new template language, database engine, browser, HTTP router implementation, general AI agent, or vector database in v1. Native escape hatches are supported but indexed and policy-checked. OCF does not replace a coding agent or enforce all business semantics automatically.

## 2. Product surfaces and architecture

```
Agents / humans / CI
          | CLI + MCP (same typed services, local by default)
OrangeCore: config -> discover -> link -> IR -> graph -> policies
                     |              |             |
                generators      context      verify/metrics
                     |              |             |
       OrangeView adapter         shared        OrangeServe adapter
     Vue/Vite/TS/Vue Router    OpenAPI + IDs   Go/net/http/AST/types
                     |              |             |
        static web assets <------ HTTP ------> compiled Go service
```

OrangeCore is a TypeScript CLI/control plane running at build/dev time, with a Go analyzer binary using standard Go tools and a JSON protocol. Do not require Node on the production server or Go compiler in frontend runtime. Each framework independently adoptable: OrangeServe exposes native `go` commands and module, OCF CLI optional for serving; OrangeView supports any compatible API. Cross-stack integration is optional and uses OpenAPI + stable IDs, not shared runtime. Core orchestrator never embeds model APIs. A Go-only developer may install the OCF CLI/analyzer for advanced engineering tools; disclose this dependency as adoption cost. No reverse dependency from shared core to frontend/backend runtime.

## 3. Responsibilities
| Subsystem | MUST do | MUST NOT do |
|---|---|---|
| Protocol/schema | Version manifests, diagnostics, graph & verification envelopes; validate references | duplicate canonical business contracts |
| Discovery/linker | Resolve features, entrypoints, source symbols, declared dependencies; produce deterministic IR | invent edges from vague text |
| Graph/context | Exact/inferred/unknown edges, impact closure, bounded contexts, provenance | imply dynamic behavior is completely known |
| Compiler | Generate routing/registries/clients/metadata in owned directories; preserve source | overwrite user code, evaluate arbitrary manifest expressions |
| Policy | enforce layer/public API boundaries, cycle detection, quality adapters | count hints as proved semantics |
| Verify | orchestrate native test/build/lint, map acceptance IDs, report actual evidence | bypass gates, modify tests |
| Agent interface | CLI, JSON, optional STDIO MCP; schemas + safe operations | arbitrary shell or write tools by default |
| Observer | dev-only operation traces, errors, UI/API correlations, bounded redacted event stream | emit private payloads by default; ship bridge in prod |
| Metrics | record actual framework/agent costs and benchmark outcomes | estimate hidden provider token usage as measured |

## 4. Repository layout (implementation target)
```
OrangeCodeFramework/
  AGENTS.md README.md START_HERE.md specs/ contracts/ benchmark/ templates/
  packages/
    core/             # config, IR, graph, policy, diagnostics
    cli/              # ocf, scaffolding, verify orchestration
    orangeview/       # TS runtime + adapter + Vite plugin (split only as needed)
    mcp/              # thin optional adapter
    create-ocf/       # standalone/full-stack templates
  go/
    orangeserve/      # independently importable Go module, runtime
    analyzer/         # Go binary using go/packages, AST, types
  examples/           # minimal independent frontend, backend, full-stack
  benchmarks/        # independent evaluator & app recipes; not same as benchmark/ specs
    evaluator/       # locked external test runner; hidden cases outside agent workspace
    apps/            # equivalent apps, per-arm clean repo snapshots
    analysis/        # scripts and report generation
  docs/adr/ docs/STATUS.md
  .github/workflows/
  pnpm-workspace.yaml package.json
  go.work             # optional dev only; modules build with GOWORK=off
```
Keep monorepo package count small until real boundaries justify splitting. Publish no packages until owner authorizes. Candidate npm scope `@orangecode/*`, Go module path supplied by owner; during development use workspace-local packages and a documented placeholder module path. Do not claim namespace availability. Use semver; protocol version separate from package version; additive minor fields, breaking major migration, unsupported version diagnostic. A versioned migration tool may be added later; v0.1 fail fast rather than guess.

## 5. Application layout and ownership
```
app/
  ocf.config.json
  api/openapi.json              # HTTP wire contract, canonical
  frontend/src/app/             # composition root
  frontend/src/features/<id>/   # feature.json, index.ts, views, operations, tests
  frontend/src/platform/        # auth/http/config
  frontend/src/shared/          # business-agnostic helpers/components
  backend/cmd/server/           # composition root, explicit DI
  backend/internal/features/<id>/  # feature.json, domain, service, ports, tests
  backend/internal/platform/    # db, logging, auth implementations
  backend/internal/shared/      # business-agnostic primitives
  frontend/.ocf/generated/      # generator-owned, reproducible
  backend/internal/generated/   # generator-owned Go files, reproducible
  .ocf/cache/ .ocf/reports/      # derived, never authoritative
  tests/e2e/ migrations/ deploy/
```
Canonical HTTP types in OpenAPI; generated clients/DTOs are derivatives. Business invariants in feature manifest references, domain source and tests; rule descriptions are intent, not executable proof. Feature exports via explicit public entrypoints; no private imports across features. Platform never depends on features; shared never depends on platform/features; features may use platform/shared or declared public feature interfaces. App wires implementations, dependencies and adapters. Go packages may use interfaces at consumers; feature-owned infrastructure adapters may implement local ports. Do not force every feature into five layers; small features can be a few files. Cross-stack feature keys are `view:<id>` and `serve:<id>`; operations have globally stable IDs or stack-qualified IDs (HTTP operationId canonical); distinguish declarations from inferred edges.

## 6. Build and runtime invariants
- Inputs: manifests + code + contracts + config + locked tools. Build from clean checkout, regenerate derived files, check deterministic outputs. Runtime production bundles contain no dev observer, MCP or context index. Dependency install may need network; compilation after install is offline.
- Vite plugin performs deterministic discovery and generated registry integration; Go uses `go generate` or explicit `ocf generate`, never implicit side effects on `go build`. Both expose `--check` for stale outputs. Generated Go and TS artifacts may be checked in if consumers need normal toolchains; choose consistent policy in M0, enforce clean regenerate diff. Do not rely on inaccessible dot directories in Go imports.
- Source maps and stable IDs connect generated nodes to source. Graph cache keys include relative file hashes, schema version, analyzer version, relevant config and lock hashes. Rebuild atomically; invalidate on deletions, renames, config changes; return stale flag if source changed during analysis. Unknown edges trigger conservative verification fallback.
- Project config is declarative JSON; no loading arbitrary code for inspection. Plugin extensions are explicit trusted dependencies executed only by authorized build/verification, not manifest evaluation. Local-only default for tools; no remote telemetry by default.

## 7. Alternatives and design decisions
Forking Vue or implementing custom Go networking adds risk and biases tests. Reuse established runtimes; primary Go transport `net/http` ServeMux (supported release selected M0); chi may be optional adapter if justified. Vue SPA first, SSR later; compare Nuxt in SPA/static deployment, not SSR against SPA. Use exact dependency pins at implementation; avoid unverified current version numbers in spec. Choose JSON as canonical manifest (YAML accepted later via strict parser to same JSON schema, duplicate keys and tags rejected). No embedding or semantic LLM summaries required. Initial quality and benchmark thresholds are proposals, not universal standards. All changes must be recorded before experiments freeze.
