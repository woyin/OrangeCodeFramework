# RFC-0002 — Shared protocols, context and agent interface

Status: proposed. `contracts/*.schema.json` are draft executable subsets; implementation must extend tests and freeze v1 contracts before use.

## 1. Manifest / semantic layer
Feature manifests named `feature.json` at feature root. Validate JSON Schema 2020-12, reject unknown keys, duplicate IDs and references; reject duplicate JSON keys via strict parser. Relative paths use `/`, canonical workspace-relative after resolution, no absolute path, `..`, escape symlink, URL or shell expression. A reference `path#symbol` points to static public symbol or documented local symbol; no evaluation. Manifest declares stable `schemaVersion`, `id`, `stack`, purpose, public entrypoint, dependencies, routes, operations, rules, acceptance IDs and test refs. `feature.example.json` illustrates. Missing references produce diagnostics; all source locations use relative path and one-based lines/columns. Feature, route, operation and permission IDs are ASCII lower-case slugs with dots/hyphens. Feature keys are stack-qualified globally. Rule and acceptance IDs follow their own JSON Schema constraints, which permit upper-case identifiers such as `ART-001` and `CMS-05`. Operation HTTP mapping references OpenAPI operationId; avoid duplicating path/method/schema in feature metadata. Declared rule/test link is traceability only. Actual acceptance needs passing tests and runtime behavior.

## 2. IR and graph contract
Canonical IR JSON:
```
{ "schemaVersion":"1.0", "revision":"sha256:<hex>",
  "features":[], "nodes":[], "edges":[], "diagnostics":[] }
```
The graph and context envelopes have executable schemas in `contracts/ir.schema.json` and `contracts/context.schema.json`. Each graph feature summary contains the qualified `id`, `stack` and manifest `source`. The corresponding feature node owns the linked graph elements. An edge evidence entry has a required `reason` and may carry a `source`. Runtime checks verify that edge endpoints exist and that revision and byte counts match their actual inputs.

Node fields: `id` (stable unique qualified string), `kind` (feature, file, symbol, component, composable, store, route, operation, api, contract, permission, rule, acceptance, test, package, external), `stack` (view, serve, shared), `label`, `featureId?`, `source?` (`path`, `line?`, `column?`, `symbol?`), `metadata?` bounded JSON object. Edge fields: `from`, `to`, `kind` (`owns`, `imports`, `calls`, `depends_on`, `renders`, `implements`, `uses_contract`, `exposes_api`, `consumes_api`, `requires_permission`, `verifies`, `invalidates`), `certainty` (`declared`, `resolved`, `inferred`, `unknown`), `evidence` array (source refs, reason). Use explicit unknown sentinel node or diagnostic for unresolved references; do not create a plausible false target. Cycles in ownership/feature dependencies are invalid; function recursion and legitimate test references are not automatically architecture cycles. Sort nodes/edges by stable keys; stable JSON serialization; revision excludes absolute paths/time and hashes normalized input content and tool versions. Graph is derived, not authority. `go/packages` with selected build tags, Go AST/types; TS compiler API with tsconfig, Vue SFC parser/template analysis, import aliases; use native toolchain for type checking. Static calls, dynamic imports, reflection, interface dispatch, build tags, generated code, global injection can be incomplete. Report certainty and analyzer scope; never imply complete data flow.

Graph snapshot may be JSON in v0.x; incremental caches optional after correct full indexing. Context services: lookup by exact ID; keyword/symbol matching; graph traversal with edge filters; dependency and reverse-dependency closure; locate tests from acceptance and imports; change impact includes changed/deleted paths against base+head. If alias resolution fails, dynamic edges, graph stale, config/toolchain/contract/migration change, run broader tests or full verify, never label partial analysis safe.

## 3. Context protocol
Request: `target` (ID or path), `level` (0..4), `budgetBytes` (default 32000, hard max configurable), `budgetTokens?` (estimated only, tokenizer identified), `include` list, `revision?`. L0 application map; L1 feature purpose/rules/entrypoints; L2 contracts and public symbols; L3 relevant excerpts with line ranges and dependencies; L4 expanded source, still bounded. Output envelope:
```
{ "schemaVersion":"1.0", "revision":"sha256:...", "target":"view:articles",
  "stale":false, "items":[{"kind":"feature","id":"view:articles","source":{"path":"..."},"text":"..."}],
  "unknowns":[], "omitted":[{"id":"...","reason":"budget"}], "truncated":false,
  "bytes":1234, "estimatedTokens":null, "tokenizer":null }
```
Budget covers serialized response (including metadata); if cannot include essential envelope, return parameter error. Prioritize manifest, public contracts, direct dependency and tests, then implementation; deterministic tie-break by stable ID. Include provenance on all snippets. Redact secrets from debug/context outputs; do not silently omit source without noting it. No model-generated summaries in default mode. Measure estimated vs actual separately; API returns null for unavailable token data.

## 4. Diagnostics
Use `contracts/diagnostic.schema.json`; stable code namespace `OCF-SCHEMA-*`, `OCF-ARCH-*`, `OCF-GRAPH-*`, `OCF-GEN-*`, `OCF-TEST-*`, `OV-*`, `OS-*`. Severity error/warning/info, source, evidence, rule, optional suggested fix with certainty and safe autofix flag. No speculative root cause presented as fact. Native tool output retained in reports; structured adapter fields do not replace logs. For exceptions, stable code + rule ID + owner + reason + expiry + narrow scope; expired exceptions fail gate.

## 5. CLI (canonical executable `ocf`)
| Command | Purpose | Phase |
|---|---|---|
| `ocf init --stack view|serve|full --dir PATH` | Non-destructive scaffold | M1 |
| `ocf doctor --json` | Tool versions, missing prerequisites, config checks | M1 |
| `ocf scan --json` | Build IR, validate manifests | M2 |
| `ocf generate [--check|--dry-run] --json` | Deterministic generated artifacts | M2 |
| `ocf inspect app|feature|symbol ID --json` | Indexed metadata | M2 |
| `ocf context ID --level 2 --budget-bytes 32000 --json` | Context packet | M2 |
| `ocf graph ID --direction dependencies|dependents --json` | Edges, certainty | M2 |
| `ocf impact --base REF --head REF --json` | Change analysis, fallback reason | M2 |
| `ocf check --json` | Static checks and architecture policies | M2 |
| `ocf dev --stack view|serve|full` | Native dev commands, clean shutdown | M3 |
| `ocf build --stack view|serve|full` | Clean compile/build | M3 |
| `ocf verify --full|--changed|--feature ID --json` | Gates and test evidence | M3 |
| `ocf explain CODE --json` | Stable diagnostic explanation | M3 |
| `ocf mcp` | Local STDIO MCP adapter | M5 |
| `ocf metrics --json` | Engineering evidence, no fabricated provider data | M5 |

JSON mode emits exactly one JSON document to stdout (STDIO MCP exclusively owns stdout); logs/progress to stderr. Exit codes 0 successful (including completed read queries), 1 validation/test/policy failure, 2 invalid arguments/config/version, 3 internal/tool failure, 130 interrupted where supported. Verification envelope `schemaVersion, revision, status (pass|fail|error|not-run), checks[] (id,status,durationMs,command,exitCode?,reportPath?,reason?), diagnostics[], fallbackReason?`. Missing required tool/test != pass. `--changed` accepts base/head or documented default; on uncertainty run full. No destructive default. CLI flags do not accept arbitrary shell interpolation. Scaffolding refuses nonempty destination unless explicit safe merge with dry-run. All paths relative to configured root; output write atomic, no traversal/symlink escapes. `--check` never mutates source/generated files.

## 6. MCP and runtime event interfaces
MCP tools: `get_application_map`, `get_feature_context`, `search_symbols`, `get_dependencies`, `analyze_impact`, `get_related_tests`, `get_diagnostics`, `explain_rule`, `run_verification`, `get_runtime_events`. Thin adapter over same services; typed input/output, explicit read vs execution capability; STDIO only v1, no arbitrary shell. Verification executes only pinned configured tool IDs with sanitized argv, workspace scope, timeout and resource caps; default read-only, opt-in verify. Runtime observer default disabled, dev/test-only explicit opt-in, loopback, random capability token, bounded event buffer, no secrets/payloads default. Event envelope `version, sequence, timestamp, correlationId, stack, featureId?, operationId?, type, status?, durationMs?, metadata` (allowlisted fields). Events: operation.start/end/error, validation.error, network.request/response metadata, state.transition, render.error, service.error; correlation via request ID validated/issued by backend. Do not trust client trace ID for authorization. No full headers, tokens, request body, PII, DB data by default. Add production artifact test proving observer bridge absent. Debug views must not expose state mutation unless explicit local opt-in, not v1.

## 7. Contract acceptance
- Valid sample resolves; invalid schema/version, duplicate IDs, missing symbol, bad path, forbidden imports, stale graph, unknown dynamic dependency, cancellation and empty workspace produce predictable result and exit codes.
- Repeated scans/generation on identical files in different directories produce identical canonical IR/generated files. Changed/deleted file invalidates graph; symlink/traversal cannot read outside root. Unknown edge triggers full verify fallback.
- Context budget enforced on serialized JSON, includes truncation/omissions and provenance; no tokens misreported. Native errors preserved. CLI and MCP return equivalent semantic results for identical query. Test fixtures for TS aliases, `.vue` imports, Go build tags, generated code, external modules and cross-stack OpenAPI link.
