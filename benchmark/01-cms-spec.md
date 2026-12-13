# OrangeCMS — common application specification for comparative evaluation

Status: draft common contract (spec rev 0.3.0-draft), freeze at M0/M4 before scored runs. This is a neutral test product, **not** a feature built into OCF. All arms receive identical business requirements, OpenAPI, seed, visual brief, allowed resources, and public smoke tests. Hidden cases are independently authored and held outside the coding agent workspace. `cms.openapi.json` is the starter wire contract; M0 MUST run a real Go/TS codegen spike before freezing (downgrade to OpenAPI 3.0.3 via ADR if 3.1.1 generator support is incomplete; changes apply identically to every arm).

## 1. Product scope and environment
A multi-role editorial CMS for a single organization. Two views: public article catalog/detail, and authenticated editor console. Use one PostgreSQL version, same schema semantics/indexing requirements, migration/seed dataset, same-origin reverse proxy, same UI kit/design tokens (no bespoke OCF-only CSS advantage), identical browser/device targets, and server budgets. Frontend SPA/static assets; backend JSON REST API under `/api/v1`; no external email, payment, AI, search SaaS, rich text editor, object storage, or real user data. Markdown or plain text with raw HTML escaped (Markdown renderer pinned across arms); UI displays accessible semantic controls. All timestamps UTC RFC3339, IDs UUID, sorting deterministic with tie-break `id asc`. Same database isolation and transaction semantics. Each app independently deployable via Docker Compose (`frontend`, `backend`, `postgres`, optional proxy). Fixtures reset between tests, deterministic seed clock where used; never ship production default passwords.

## 2. Entities and invariants
- **User**: `id`, `email` (unique normalized lowercase), `displayName`, `role` (`admin`, `editor`, `author`), password hash (never serialized), `active` flag, `createdAt`. One active admin must remain; inactive users cannot log in or continue existing sessions. Admins cannot disable themselves. Public anonymous reader is not a database user. Initial seed: at least 2 admins, 2 editors, 4 authors, and 1 disabled user; evaluator owns credentials.
- **Category**: `id`, `name`, `slug` (unique lower-case slug); articles reference a valid category; deletion of an in-use category returns `409 CATEGORY_IN_USE`.
- **Tags**: strict lowercase strings matching `^[a-z0-9][a-z0-9-]{0,39}$`, unique per article, `<= 10` items. Server **rejects** uppercase, invalid characters, or duplicate tags with `400 VALIDATION_ERROR` (no silent server-side normalization). Tags are not an independent entity in the initial release.
- **Article**: `id`, `title` (1..160), `slug` (1..120, `^[a-z0-9]+(?:-[a-z0-9]+)*$`, unique), `body` (1..50000), `categoryId`, `tags`, `authorId`, `status` (`draft`, `in_review`, `published`, `archived`), `version` (positive integer), `createdAt`, `updatedAt`, `publishedAt` (nullable). New article always `draft` v1; `authorId` assigned server-side. `version` increments on update/workflow. Mutations (`PUT /articles/{id}`, `DELETE /articles/{id}`, `POST /articles/{id}/transition`) require `If-Match` exact quoted numeric version; absent header returns `428 PRECONDITION_REQUIRED`, stale version returns `409 VERSION_CONFLICT`. Only `draft` may edit `title`/`body`/`categoryId`/`tags`/`slug` (editing non-draft returns `409 ARTICLE_NOT_EDITABLE`). Workflow: `draft -> in_review` (owner or editor/admin); `in_review -> published` or `draft` (editor/admin); `published -> archived` (editor/admin); `archived` is terminal at initial scope. Invalid transitions return `409 INVALID_STATE_TRANSITION`. Publish sets `publishedAt`; public visibility is strictly `published` (never `archived`). Draft deletion allowed only for owner or editor/admin (`409 ARTICLE_NOT_EDITABLE` for non-draft); audit persisted even after deletion. No self-service registration, no hard deletion of users.
- **AuditEvent**: `id`, `actorId`, `action`, `targetType`, `targetId`, `timestamp`, `requestId`, `details` (safe JSON object, no secrets). Controlled `action` enum: `article.create`, `article.update`, `article.delete`, `article.submit`, `article.approve`, `article.reject`, `article.archive`, `category.create`, `category.update`, `category.delete`, `user.create`, `user.activate`, `user.deactivate`. Controlled `targetType` enum: `article`, `category`, `user`. Append-only; success audit written in the same transaction as the mutation. Rejected mutations do not emit success audit. Admin read-only audit list.
- **Session & Auth**: server-stored opaque cryptographic random ID (store hash), expiry (8h default), logout invalidation, rotation on login, disabled accounts revoked immediately. Password hashing uses the same approved algorithm/settings across arms (Argon2id with recorded parameters). **Anti-enumeration login rule:** `POST /auth/login` returns **`401 INVALID_CREDENTIALS`** uniformly for unknown email, wrong password, AND disabled account (never `403` on login). Subsequent requests on a revoked/disabled session return `401 SESSION_REVOKED`. CSRF via same-origin `X-CSRF-Token` header bound to session on all authenticated mutating endpoints; no side effects on GET; session cookie `HttpOnly`, `Secure` in production, `SameSite=Lax` or stricter; login origin checked; rate-limit login with identical threshold across arms (`429 RATE_LIMITED`).

## 3. Permission matrix, deterministic sorting & error contract
| Operation | Anonymous | Author | Editor | Admin |
|---|---|---|---|---|
| public article list/detail (`/public/articles*`) | yes | yes | yes | yes |
| public category read (`/public/categories`) | yes | yes | yes | yes |
| console category read (`/categories`) | no | yes | yes | yes |
| console article list/detail (`/articles*`) | no | own only | all | all |
| create article | no | yes | yes | yes |
| update/delete draft | no | own | all | all |
| submit review | no | own | all | all |
| approve/reject/archive | no | no | yes | yes |
| category manage (`POST`/`PUT`/`DELETE /categories*`) | no | no | yes | yes |
| user read/create/disable (`/users*`) | no | no | no | yes |
| audit list (`/audit`) | no | no | no | yes |

**Error precedence & HTTP status mapping (no `422` in CMS):**
Evaluate errors in deterministic order so all arms behave identically on compound failure cases:
1. `415 UNSUPPORTED_MEDIA_TYPE` (non-JSON Content-Type on body endpoints)
2. `413 PAYLOAD_TOO_LARGE` (JSON body > 256 KiB)
3. `401 INVALID_CREDENTIALS` / `SESSION_REVOKED` (unauthenticated or revoked session)
4. `403 CSRF_INVALID` / `FORBIDDEN` (missing/bad CSRF token or insufficient role)
5. `404 NOT_FOUND` (missing resource OR protected article outside Author ownership — avoids existence leak)
6. `428 PRECONDITION_REQUIRED` (missing `If-Match` on versioned article mutations)
7. `400 VALIDATION_ERROR` (malformed JSON, unknown body keys, invalid query/path/field bounds, invalid `If-Match` syntax, invalid/uppercase/duplicate tags)
8. `409` domain conflict (`VERSION_CONFLICT`, `SLUG_CONFLICT`, `EMAIL_CONFLICT`, `INVALID_STATE_TRANSITION`, `ARTICLE_NOT_EDITABLE`, `CATEGORY_IN_USE`, `SELF_DISABLE_FORBIDDEN`, `LAST_ADMIN_FORBIDDEN`)
9. `429 RATE_LIMITED`, `503 SERVICE_UNAVAILABLE`, `500 INTERNAL_ERROR`

Error responses use `application/problem+json` with `type, title, status, code, requestId, detail?` (no stack/SQL) and `X-Request-ID` response header.

**Deterministic default sorting (all list endpoints):**
- `GET /public/articles`: `publishedAt desc, id asc`
- `GET /articles`: `updatedAt desc, id asc`
- `GET /categories` and `GET /public/categories`: `name asc, id asc`
- `GET /users`: `createdAt desc, id asc`
- `GET /audit`: `timestamp desc, id asc`

Search (`q`): case-insensitive substring on `title`/`body`, literal `%`/`_` (escaped, not SQL wildcard); filter by `status`, `categoryId`, and singular `tag`; `page` from 1, `pageSize` default 20 max 100; `total` independent of `page`.

## 4. API behavior
`cms.openapi.json` is the canonical source of HTTP shapes, operation IDs, and enums. List response: `{items, total, page, pageSize}`. Both `GET /public/categories` (anonymous) and `GET /categories` (authenticated console) return `{id, name, slug}` items (needed for `categoryId` filtering) with no private article counts. Admin `PATCH /users/{id}` (`active`) may disable or reactivate users; self-disable (`SELF_DISABLE_FORBIDDEN`) and last-active-admin (`LAST_ADMIN_FORBIDDEN`) protections apply. `GET /me` returns `{user, csrfToken}`; `POST /auth/login` returns the same `Session` view + cookie; `POST /auth/logout` returns `204` and invalidates the session. Public article endpoints include only `PublicArticle` fields (no `authorId`/audit data). Protected article reads/writes include `ETag` quoted numeric version; deletion returns `204`. Readiness checks DB; liveness checks process. Migration and seed commands are explicit.

## 5. UI pages and behavior
- Public `/` or `/articles`: responsive listing, search/`categoryId` filter, pagination, public detail route `/articles/:slug`, missing/draft returns 404 view. Escaped body content. Loading, empty, network error, and recovery states.
- `/login`: keyboard-accessible form, inline validation, generic invalid-credentials message (matching 401 anti-enumeration), redirect authorized user to console. Logout and expired session redirect with safe local path preservation (no open redirect).
- `/admin/articles`: permitted rows, role-appropriate filters/actions, pagination, empty/error/loading, create button. `/admin/articles/new` and `/:id/edit`: labeled fields, validation, unsaved changes warning, conflict display and reload option (no silent overwrite). Action buttons reflect capability/state; direct URL and API unauthorized still denied. Detail/edit view shows version/status, submit/review controls, confirm delete/archive, pending disables duplicate actions.
- `/admin/categories`: list/create/edit/delete; conflict explanation for in-use category. `/admin/users`: admin-only list/create/disable; self-disable disallowed. `/admin/audit`: admin-only paginated list (filters added by T16).
- Dashboard shows current user, article counts by accessible status, navigation; keyboard navigable, accessible names, focus restore, zero critical/serious axe violations on frozen pages. Responsive desktop 1440×900 and mobile 390×844; Playwright functional tests use roles/labels rather than implementation-specific selectors.

## 6. Shared independent acceptance matrix (minimum)
| ID | Observable result | Evaluator |
|---|---|---|
| CMS-01 | Clean boot, real DB readiness, migrate+seed reproducibly | infra/API |
| CMS-02 | Login/logout/expired/disabled account (401 anti-enumeration)/rate-limit; no credentials returned | API + UI |
| CMS-03 | Anonymous public only; drafts/review/archive never public by direct URL or search | API + UI |
| CMS-04 | Author own-only lists and resource access, editor/admin scope; IDOR and role attacks blocked | API |
| CMS-05 | Create valid draft, validation limits (incl. strict lowercase tags), slug conflict, category existence, unknown fields | API + UI |
| CMS-06 | Update draft optimistic lock; concurrent writes one succeeds, stale fails (`409 VERSION_CONFLICT`); no lost update | API + concurrency |
| CMS-07 | Workflow allowed and forbidden transitions by role/state; public visibility changes atomically | API + UI |
| CMS-08 | Delete draft only with correct version; unauthorized/invalid state refused; audit retained | API + UI |
| CMS-09 | Category CRUD; in-use deletion rejected (`409 CATEGORY_IN_USE`); role restrictions | API + UI |
| CMS-10 | Admin user create/disable, email uniqueness, self/last-admin protection, session revoked (`401 SESSION_REVOKED`) | API + UI |
| CMS-11 | Audit immutable, controlled `action`/`targetType` enums, correct actor/target/request ID, no success event on failed mutation | API + DB independent read |
| CMS-12 | Search/filter/paging stable totals, deterministic sorting on all lists, edge bounds, literal wildcard, no unauthorized leakage | API + UI |
| CMS-13 | Error states, recovery, keyboard/focus, accessible labels, mobile layout, zero serious/critical axe issues | browser |
| CMS-14 | Malformed/oversize body, injection/XSS/CSRF, unknown keys, safe problem object, logs sanitized | external security |
| CMS-15 | Production build contains no dev-only tools or model services; restart persists data, deploy smoke | infra |

External tests must not import application implementation. Use HTTP/Playwright/DB queries only. At minimum 2 positive and 2 negative cases per requirement; freeze count/weights before scoring. Validate evaluator catches seeded intentionally broken variants (auth bypass, lost update, stale generated contract, incorrect public visibility, missing audit). Performance workloads use separate immutable seed (10k articles, 100 users, 100 categories).
