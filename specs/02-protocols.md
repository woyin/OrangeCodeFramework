# RFC-0002 — Shared protocols, context and agent interface

Status: proposed (spec rev 0.3.0-draft; product target: v0.1 core). `contracts/*.schema.json` are executable schema subsets; implementation must extend tests and freeze v1 contracts before use. Protocol `schemaVersion` values are versioned independently of spec-draft revisions.

## 1. Manifest / semantic layer (boundary-first)
Feature manifests are named `feature.json` at the feature root and validated against `contracts/feature.schema.json` (JSON Schema 2020-12, `schemaVersion: "1.1"`). Reject unknown keys, duplicate IDs, and duplicate JSON keys via a strict parser. Relative paths use `/`, canonical workspace-relative after resolution, with no absolute path, `..`, escaping symlink, URL, or shell expression.

**Anti-duplication rule (minimize manifest maintenance tax):**
- `feature.json` MUST declare only high-value architectural boundaries that cannot be reliably inferred from source alone: `schemaVersion`, `id`, `stack`, `name`, `description`, `dependencies` (and `entrypoint` for `view`), plus optional `publicSymbols` and high-level `rules`.
- `routes` (forbidden on `serve`), `operations`, and `acceptance` are **optional overrides/annotations**. By default, the TS/Vue analyzer auto-discovers routes from exported `defineRoute(...)` calls in `routes.ts`, operations from `defineOperation(...)` calls, and co-located tests; the Go analyzer auto-discovers operations from `orangeserve.Register(...)` calls and `*_test.go` files.
- `invalidates` MUST reference operation IDs (never route IDs). Missing explicit references produce diagnostics; all source locations use relative paths and one-based lines/columns. IDs are ASCII lower-case slugs with dots/hyphens, stack-qualified globally (`view:<id>`, `serve:<id>`). Declared rule/test links are traceability only; actual acceptance requires passing tests and runtime behavior.

## 2. IR and graph contract
Canonical IR JSON (`schemaVersion: "1.0"`):
```
{ "schemaVersion":"1.0", "revision":"sha256:<hex>",
  "features":[], "nodes":[], "edges":[], "diagnostics":[] }
```
Node fields: `id` (stable unique qualified string), `kind` (`feature`, `file`, `symbol`, `component`, `composable`, `store`, `route`, `operation`, `api`, `contract`, `permission`, `rule`, `acceptance`, `test`, `package`, `external`), `stack` (`view`, `serve`, `shared`), `label`, `featureId?`, `source?` (`path`, `line?`, `column?`, `symbol?`), `metadata?` bounded JSON object. Edge fields: `from`, `to`, `kind` (`owns`, `imports`, `calls`, `depends_on`, `renders`, `implements`, `uses_contract`, `exposes_api`, `consumes_api`, `requires_permission`, `verifies`, `invalidates`), `certainty` (`declared`, `resolved`, `inferred`, `unknown`), `evidence` array (source refs, reason). Use explicit unknown sentinel node or diagnostic for unresolved references; do not create a plausible false target. Cycles in ownership/feature dependencies are invalid; function recursion and legitimate test references are not automatically architecture cycles. For Go `serve` features, the composition root (`cmd/server`) is exempt from cross-feature `publicSymbols` checks so constructor and handler wiring remain idiomatic.

Sort nodes/edges by stable keys; stable JSON serialization; revision excludes absolute paths/time and hashes normalized input content and tool versions. Graph is derived, not authority. Use `go/packages` with selected build tags, Go AST/types, TS compiler API with tsconfig, and Vue SFC parser/template analysis; use native toolchains for type checking. Report certainty and analyzer scope; never imply complete data flow.

Context services: lookup by exact ID; keyword/symbol matching; graph traversal with edge filters; dependency and reverse-dependency closure; locate tests from co-located discovery, acceptance annotations, and imports; change impact includes changed/deleted paths against base+head. If alias resolution fails, dynamic edges appear, graph is stale, or config/toolchain/contract/migration changes occur, fall back conservatively to broader tests or full verify—never label partial analysis safe.

## 3. Context protocol
Request: `target` (ID or path), `level` (0..4), `budgetBytes` (default 32000, hard max configurable), `budgetTokens?` (estimated only, tokenizer identified), `include` list, `revision?`. L0 application map; L1 feature purpose/boundaries/entrypoints; L2 contracts and public symbols; L3 relevant excerpts with line ranges and dependencies; L4 expanded source, still bounded. Output envelope (`schemaVersion: "1.0"`):
```
{ "schemaVersion":"1.0", "revision":"sha256:...", "target":"view:articles",
  "stale":false, "items":[{"kind":"feature","id":"view:articles","source":{"path":"..."},"text":"..."}],
  "unknowns":[], "omitted":[{"id":"...","reason":"budget"}], "truncated":false,
  "bytes":1234, "estimatedTokens":null, "tokenizer":null }
```
Budget covers the serialized response (including metadata); if essential envelope cannot fit, return a parameter error. Prioritize manifest, public contracts, direct dependencies and tests, then implementation; deterministic tie-break by stable ID. Include provenance on all snippets. Redact secrets from context outputs; never silently omit source without recording it. No model-generated summaries in default mode. Measure estimated vs actual separately; API returns `null` for unavailable token data.

## 4. Diagnostics
Use `contracts/diagnostic.schema.json` (`schemaVersion: "1.1"`); stable code namespace `OCF-SCHEMA-*`, `OCF-ARCH-*`, `OCF-GRAPH-*`, `OCF-GEN-*`, `OCF-TEST-*`, `OV-*`, `OS-*`. Every diagnostic object MUST include `"schemaVersion": "1.1"` and a `category` from the controlled enum (`schema`, `architecture`, `graph`, `generation`, `test`, `security`, `runtime`, `tooling`). Diagnostics with `category` in `["schema", "architecture"]` MUST include `location`. Severity `error|warning|info`, evidence, rule, optional suggestedFix with certainty and safe autofix flag. No speculative root cause presented as fact. Native tool output is retained in reports; structured adapter fields do not replace logs. Exceptions require stable code + rule ID + owner + reason + expiry + narrow scope; expired exceptions fail gate.

## 5. CLI (canonical executable `ocf`)
| Command | Purpose | Phase |
|---|---|---|
| `ocf init --stack view|serve|full --dir PATH` | Non-destructive scaffold | M1 |
| `ocf doctor --json` | Tool versions, missing prerequisites, config checks | M1 |
| `ocf scan --json` | Build IR, validate manifests & auto-discovery | M2 |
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

JSON mode emits exactly one JSON document to stdout (STDIO MCP exclusively owns stdout); logs/progress go to stderr. Exit codes: `0` success, `1` Hard Gate / validation / test / policy failure, `2` invalid arguments/config/version, `3` internal/tool failure, `130` interrupted. Verification envelope: `schemaVersion, revision, status (pass|fail|error|not-run), checks[], diagnostics[], fallbackReason?`. Missing required tool/test != pass. `--changed` accepts base/head or documented default; on uncertainty run full. All paths relative to configured root; output writes atomic, no traversal/symlink escapes. `--check` never mutates files.

## 6. MCP and optional post-v0.1 runtime event interfaces
MCP core tools (M5): `get_application_map`, `get_feature_context`, `search_symbols`, `get_dependencies`, `analyze_impact`, `get_related_tests`, `get_diagnostics`, `explain_rule`, `run_verification`. Thin adapter over the same typed services; STDIO only in v0.1 core, no arbitrary shell. Verification executes only pinned configured tool IDs with sanitized argv, workspace scope, timeout, and resource caps; default read-only, opt-in verify.

Optional post-v0.1 extension (`get_runtime_events` / Dev Runtime Observer): excluded from v0.1 core scope to avoid scope bloat and benchmark confounding. If implemented later, it MUST be dev/test-only explicit opt-in, loopback, capability-token authenticated, bounded, redacted by default, and proven absent from production artifacts.

## 7. Contract acceptance
- Valid `view` and `serve` samples resolve; invalid schema/version, `routes` on `serve`, mutually exclusive `effects`, malformed `dependencies`, `invalidates` pointing to non-operation ID, duplicate IDs, missing symbol, bad path, forbidden cross-feature imports (while allowing `cmd/server` wiring), stale graph, unknown dynamic dependency, cancellation, and empty workspace produce predictable results and exit codes.
- Repeated scans/generation on identical files in different directories produce byte-identical canonical IR/generated files. Changed/deleted file invalidates graph; symlink/traversal cannot read outside root. Unknown edge triggers full verify fallback.
- Context budget enforced on serialized JSON, includes truncation/omissions and provenance; no tokens misreported. Native errors preserved. CLI and MCP return equivalent semantic results for identical queries.
