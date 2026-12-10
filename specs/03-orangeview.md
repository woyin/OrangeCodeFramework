# RFC-0003 — OrangeView frontend framework

Status: proposed | Public product: OrangeView (not an official Vue project)

## 1. Scope and dependencies
Vue 3 native SFC (`<script setup lang="ts">`), Composition API, Vite, Vue Router, strict TypeScript. Pinia only for shared client state, TanStack Query for server data (avoid duplicate caches), Zod for local runtime contracts, generated HTTP client from OpenAPI. Use common UI kit in benchmark arms; do not build a complete component library or fork Vue. Preserve Vue ecosystem imports, custom SFCs, slots, props, emits, composables and IDE tooling. SPA/static hosting first; SSR not required. The framework must be usable without a Go backend, and without any LLM. Pin compatible versions and check upstream licensing at M0.

## 2. Public API sketches (not existing code)
```
// features/articles/operations.ts
import { defineOperation } from '@orangecode/orangeview'
import { ArticleInput, Article } from './contracts' // schema derived from OpenAPI where applicable
import { api } from '@/platform/http'
export const createArticle = defineOperation({
  id: 'articles.create', input: ArticleInput, output: Article,
  async execute(input, ctx) { return api.createArticle(input, {signal:ctx.signal}) }
})
```
`defineOperation<I,O>` accepts stable ID, input/output validation, async execute; returns typed callable and metadata. Input is parsed before call; response parsed after; errors normalized to safe domain/network/validation/auth/cancel/unknown categories with machine-readable code and request ID. Cancellation propagates AbortSignal; no automatic retry of writes. Manifest links operation to HTTP op and declares permissions/invalidation (single source; do not duplicate in runtime options). No global registry side effects on import. `useOperation` exposes a discriminated reactive state `idle|pending|success|error|cancelled` with `execute`, `cancel`, `reset`. Specify policy: default latest-call-wins for reads, single-flight for writes unless explicit concurrency policy; cancelled/stale result cannot overwrite newer state. No conflation of abort with success; abort does not guarantee server rollback. Component unmount aborts eligible request; write operations must have explicit UX. Use TanStack Query adapter for server caching, invalidation by stable query keys; avoid separate cache. Use Pinia for app-owned client state only.

`defineComponentSpec` optionally adds semantic component ID, description, intended actions, states, accessibility expectations and examples; Props/Emits/Slots extracted from native SFC metadata where possible, not duplicated. `ocf inspect component ...` may expose uncertain data marked as such. Native Vue remains escape hatch. Framework creates no automatic UI from arbitrary schema by default; generated form/table scaffolds are developer-owned after explicit one-time creation; generated registry/DTOs remain generator-owned.

## 3. Compiler, tooling and integration
Vite plugin discovers/link manifests at startup, generates typed route registry, operation metadata and client export glue; lazily import route components; detect duplicate path/route ID, missing symbols, invalid path, private imports, unsupported reference. Virtual module or physical generated file chosen M0; production build must work with normal Vite pipeline and type checking. Hot reload invalidates only needed cache when possible; correctness first. Define generated path mapping for IDE; stable source maps and provenance. `ocf generate --check` detects stale outputs; two runs are byte-identical. App root manually wires router, auth, query client, error boundary; no implicit global magic. Router guard gates UX, never authority; backend enforces every permission.

Provide scaffolds `feature`, `view`, `operation` with dry-run and collision refusal; minimal, real, tested source. Context analysis handles TS alias/reexports, SFC script/template components, routes, imports, operation mapping, feature test linkage. Vue dynamic components and injection edges are unknown unless explicitly declared; conservative fallback. No LLM for compiler, index or typecheck.

## 4. Semantic component layer (M5, minimal headless)
- AsyncBoundary: loading, ready, empty, error; retry optional and safe; slots for content; accessible live updates.
- SchemaForm: explicit field metadata + validation schema; no inference of all UI behavior from schema; label/error association, focus on first invalid field, async submit and cancellation. Provide custom field slots and native Vue escape hatch.
- DataTable: typed rows, explicit column IDs, server-side sorting/paging/filter callbacks; keyboard interaction, empty/loading/error state; stable row key. No hardcoded CMS domain.
- ConfirmAction: accessible dialog, focus restore, explicit confirmation, disabled while pending; no silent writes.
- PermissionGate: hides/disables affordances according to server-issued capabilities; no security claims.
Build on a mature headless library where appropriate; identical design tokens/component primitives available to baseline arms. Registry describes supported states, input contracts and examples; no need for own CSS design system. Benchmark must count any framework-provided functionality as framework investment, not magic free code.

## 5. Runtime observer
Dev-only events described in RFC-0002; associate feature/operation/component and server request ID. Read-only integration with Vue DevTools/Playwright where available. No public server endpoints, no state mutation v1, no collecting credentials, source or user data by default. UI verification uses Playwright role selectors/ARIA snapshots and actual browser screenshots for failures, not screenshot-only subjective judgement. Tests confirm observer plugin removed in production bundle and production source maps follow policy. Production HTTP behavior unchanged when observer disabled.

## 6. Acceptance IDs
| ID | Required evidence |
|---|---|
| OV-01 | Clean scaffold installs/builds/renders with normal Vue tooling, standalone API mock and full-stack example |
| OV-02 | Native custom SFC and composable with props/emits/slots work unchanged; no special syntax needed |
| OV-03 | Manifest route generated, duplicate/missing/invalid routes rejected, navigation lazy loads |
| OV-04 | Operation validates input/output; normalized errors; abort, latest-read/single-write behavior tested incl stale result |
| OV-05 | Generated client type drift fails check; new OpenAPI field can regenerate without manual duplication |
| OV-06 | Static boundary violation and cyclic imports produce precise diagnostics; dynamic edge unknown |
| OV-07 | Context returns component/operation/test sources within budget; stale graph invalidation and fallback |
| OV-08 | Async states, form errors and permission UX tested with real browser; backend denial handled |
| OV-09 | Dev observer correlated/redacted; prod build contains no bridge, secrets or model dependency |
| OV-10 | Package can be removed from a simple app without changing native runtime semantics (document migration; measure effort) |
