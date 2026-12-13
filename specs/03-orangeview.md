# RFC-0003 — OrangeView frontend framework

Status: proposed (spec rev 0.3.0-draft; product target: v0.1 core) | Public product: OrangeView (not an official Vue project)

## 1. Scope and dependencies
Vue 3 native SFC (`<script setup lang="ts">`), Composition API, Vite, Vue Router, strict TypeScript. Pinia only for shared client state, TanStack Query for server data (single server-state cache), Zod for local runtime contracts, generated HTTP client from OpenAPI. Use an identical UI kit/design tokens across all benchmark arms; do not build a component library or fork Vue. Preserve Vue ecosystem imports, custom SFCs, slots, props, emits, composables, and IDE tooling. SPA/static hosting first; SSR not required. Usable without a Go backend and without any LLM. Pin compatible versions and check upstream licensing at M0.

## 2. Public API sketches (not existing code)
### 2.1 Operations & TanStack Query integration (single-cache contract)
```ts
// features/articles/operations.ts
import { defineOperation } from '@orangecode/orangeview'
import { ArticleInput, Article } from './contracts' // derived from OpenAPI where applicable
import { api } from '@/platform/http'

export const listArticles = defineOperation({
  id: 'articles.list',
  httpOperationId: 'listArticles',
  effects: ['read'],
  output: ArticlePage,
  async execute(params, ctx) { return api.listArticles(params, { signal: ctx.signal }) }
})

export const createArticle = defineOperation({
  id: 'articles.create',
  httpOperationId: 'createArticle',
  effects: ['write'],
  invalidates: ['view:articles.list'],
  input: ArticleInput,
  output: Article,
  async execute(input, ctx) { return api.createArticle(input, { signal: ctx.signal }) }
})
```
- `defineOperation<I,O>` defines a pure, typed, validated, `AbortSignal`-aware operation descriptor (no global side effects on import). Input is validated before call; response validated after; errors normalized to `domain|network|validation|auth|cancel|unknown` with machine-readable code and request ID. The TS analyzer auto-indexes `defineOperation(...)` exports (including `id`, `httpOperationId`, `effects`, `invalidates`) so they do not need to be duplicated in `feature.json`.
- **Server reads (`useQueryOperation(op, params)`)**: thin typed adapter over TanStack Query `useQuery`. TanStack Query owns server caching, request deduplication, latest-call cancellation via `signal`, and invalidation keyed by `op.id`. Never build a second server cache.
- **Server writes (`useMutationOperation(op)`)**: thin typed adapter over TanStack Query `useMutation`. Enforces single-flight by default (no duplicate concurrent writes, no automatic write retry), normalizes errors, and invalidates declared `invalidates` operation query keys on success.
- **Local non-cached operations (`useOperation(op)`)**: thin reactive state machine (`idle|pending|success|error|cancelled`) strictly for client-only/non-cached actions where TanStack Query is not used. Pinia holds app-owned client state only.

### 2.2 Route auto-discovery (`defineRoute` in `routes.ts`)
```ts
// features/articles/routes.ts
import { defineRoute } from '@orangecode/orangeview'

export const articleListRoute = defineRoute({
  id: 'articles.listPage',
  path: '/admin/articles',
  component: () => import('./views/ArticleList.vue'),
  permission: 'articles.read',
})
```
Exported `defineRoute(...)` calls in `features/<id>/routes.ts` are the canonical source for route auto-discovery by both the Vite plugin and the TS analyzer. `feature.json#routes` is an optional override only. Route IDs are distinct from operation IDs (`invalidates` always targets operation IDs, never route IDs).

`defineComponentSpec` is optional metadata for semantic component documentation; Props/Emits/Slots are extracted from native SFC metadata where possible, never duplicated. Native Vue remains a first-class escape hatch.

## 3. Compiler, tooling and integration
Vite plugin discovers/links feature manifests (`feature.json`), `routes.ts` (`defineRoute`), and `operations.ts` (`defineOperation`) at startup, generates typed route registry and client export glue, lazily imports route components, and detects duplicate path/route IDs, missing symbols, invalid paths, private cross-feature imports, and unsupported references. Choose virtual module vs physical generated file at M0; production build must work with the normal Vite pipeline and `vue-tsc`. `ocf generate --check` detects stale outputs; repeated runs are byte-identical. App root manually wires router, auth, query client, and error boundary; no implicit global magic. Router guards gate UX only; backend enforces every permission.

Provide scaffolds (`feature`, `view`, `operation`) with dry-run and collision refusal. Context analysis handles TS aliases/re-exports, SFC script/template components, routes, imports, operation mapping, and co-located feature tests. Vue dynamic components and `provide/inject` edges are marked `unknown` unless explicitly declared, triggering conservative verify fallback. No LLM for compiler, index, or typecheck.

## 4. Optional post-v0.1 extensions (out of v0.1 core & primary benchmark)
To keep v0.1 core focused on the agent-engineering thesis and prevent benchmark confounding, the following items are **deferred to optional post-v0.1 packages** and MUST NOT be required in M1–M7 or grant unshared UI advantages to Arm E over Arm B:
- **Headless semantic UI helpers** (`AsyncBoundary`, `SchemaForm`, `DataTable`, `ConfirmAction`, `PermissionGate`).
- **Dev Runtime Observer bridge** (if built later: dev/test-only opt-in, loopback, redacted, proven absent from production bundles).

UI verification in v0.1 core uses Playwright role selectors, ARIA snapshots, axe accessibility checks, and failure screenshots equally across all arms.

## 5. Acceptance IDs
| ID | Required evidence |
|---|---|
| OV-01 | Clean scaffold installs/builds/renders with normal Vue tooling, standalone API mock and full-stack example |
| OV-02 | Native custom SFC and composable with props/emits/slots work unchanged; no special syntax needed |
| OV-03 | `defineRoute` auto-discovery & generation reject duplicate/missing/invalid routes; navigation lazy-loads |
| OV-04 | `defineOperation` + `useQueryOperation`/`useMutationOperation` validate input/output, normalize errors, propagate abort, prevent duplicate writes, and invalidate query keys |
| OV-05 | Generated client type drift fails check; new OpenAPI field regenerates without manual duplication |
| OV-06 | Static boundary violation and cyclic imports produce precise diagnostics; dynamic edge marked `unknown` |
| OV-07 | Context returns component/operation/route/test sources within budget; stale graph invalidation and fallback |
| OV-08 | Async states, form errors, accessibility, and permission UX tested with real browser; backend denial handled |
| OV-09 | Production build contains no dev-only tools, secrets, or LLM/model runtime dependency |
| OV-10 | Package can be removed from a simple app without changing native Vue runtime semantics (document migration; measure effort) |
