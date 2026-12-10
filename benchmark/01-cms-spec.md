# OrangeCMS — common application specification for comparative evaluation

Status: draft common contract, freeze at M0/M4 before scored runs. This is a neutral test product, **not** a feature built into OCF. All arms receive identical business requirements, OpenAPI, seed, visual brief, allowed resources and public smoke tests. Hidden cases are independently authored and held outside the coding agent workspace. `cms.openapi.json` is a starter wire contract; validate it with actual generators and independent conformance tests before freezing; changes apply to every arm.

## 1. Product scope and environment
A multi-role editorial CMS for a single organization. Two views: public article catalog/detail, and authenticated editor console. Use one PostgreSQL version, same schema semantics/indexing requirements, migration/seed dataset, same-origin reverse proxy, same UI kit/design tokens (no bespoke OCF-only CSS advantage), identical browser/device targets and server budgets. Frontend SPA/static assets; backend JSON REST API under `/api/v1`; no external email, payment, AI, search SaaS, rich text editor, object storage or real user data. Markdown or plain text with raw HTML escaped (Markdown renderer pinned across arms); UI displays accessible semantic controls. All timestamps UTC RFC3339, IDs UUID, sorting deterministic with tie-break ID. Same database isolation and transaction semantics. Each app independently deployable via Docker Compose, `frontend`, `backend`, `postgres` (proxy if needed). Fixtures reset between tests, deterministic seed clock where used; never ship production default passwords.

## 2. Entities and invariants
- User: id, email unique normalized lowercase, displayName, role (`admin`,`editor`,`author`), password hash (never serialized), active flag, createdAt. One active admin must remain; inactive users cannot log in or continue existing sessions. Admins cannot disable themselves. Public anonymous reader is not a database user. Initial seed at least 2 admins, 2 editors, 4 authors and 1 disabled user; evaluator owns credentials.
- Category: id, name, slug unique lower-case slug; articles reference valid category; deletion of in-use category returns 409. Tags are normalized lowercase strings, unique per article, <=10, each 1..40 chars; tags not independent entity in initial release.
- Article: id, title 1..160, slug 1..120 lower-case unique, body 1..50000, categoryId, tags, authorId, status (`draft`,`in_review`,`published`,`archived`), version positive integer, createdAt, updatedAt, publishedAt nullable. Slug regex `^[a-z0-9]+(?:-[a-z0-9]+)*$`. New article always draft v1; authorId assigned server-side. Version increments on update/workflow. Changes require `If-Match` exact quoted numeric version; stale writes 409 `VERSION_CONFLICT`, absent precondition 428 `PRECONDITION_REQUIRED`. Do not overwrite concurrent updates. Only draft may edit title/body/category/tags/slug. Workflow: draft -> in_review (owner or editor/admin); in_review -> published or draft (editor/admin); published -> archived (editor/admin); archived terminal at initial scope. Publish sets publishedAt; public visibility exactly published, not archived. Draft deletion only owner or editor/admin; audit persisted even after deletion. Author cannot edit another author's article or publish. Admin/editor may manage all articles. No self-service registration, no hard deletion of users.
- AuditEvent: id, actorId, action, targetType, targetId, timestamp, requestId, safe details (no secrets). Append-only for create/update/transition/delete/user/category changes; success audit in same transaction as mutation. Rejected mutations do not emit success audit; security log optional separate. Admin read-only audit list.
- Session: server-stored opaque cryptographic random ID (store hash), expiry (8h default), logout invalidation; rotation on login; disabled accounts revoked. Password hash use same approved algorithm/settings in all arms (e.g. Argon2id with recorded parameters). CSRF via same-origin header token bound to session, no side effects on GET, session cookie HttpOnly, Secure in production, SameSite=Lax or stricter; login origin checked; rate limit login with same threshold across arms, fixture test explicitly reset. Do not leak password hash or session token in logs/API. Same cookie and CSRF behavior across arms.

## 3. Permission matrix
| Operation | Anonymous | Author | Editor | Admin |
|---|---|---|---|---|
| public list/detail | yes | yes | yes | yes |
| console article list/detail | no | own only | all | all |
| create article | no | yes | yes | yes |
| update/delete draft | no | own | all | all |
| submit review | no | own | all | all |
| approve/reject/archive | no | no | yes | yes |
| category read (public IDs, names and slugs only for anonymous) | yes | yes | yes | yes |
| category manage | no | no | yes | yes |
| user read/create/disable | no | no | no | yes |
| audit list | no | no | no | yes |

Authenticated forbidden action returns 403; protected article resource outside ownership returns 404 to avoid existence leak (choose this rule consistently); anonymous protected endpoints 401. Missing resource 404. Invalid body/query 400, unsupported type 415, oversized 413, conflict 409, missing If-Match 428. Error response `application/problem+json` with `type,title,status,code,requestId,detail?`; no stack/SQL. Response contains `X-Request-ID`. Unknown body keys rejected for mutations. JSON request sizes limit at 256KiB, explicit query bounds. Search case-insensitive substring title/body, literal `%`/`_`, not wildcard; filter status/category/tags; order `updatedAt desc,id asc` by default, public by `publishedAt desc,id asc`; page from 1, size default 20 max 100; total matching records independent of page. Both DB and API enforce access scope. SQL parameterized, no cross-role leaks.

## 4. API behavior
The OpenAPI file is the source of HTTP shapes and operation IDs. All success/failure codes and state rules in this document are mandatory; schema cannot express every invariant. List response `{items,total,page,pageSize}`. CRUD categories: read list, create, update, delete; user admin list/create/disable (PATCH active only); Public `/public/categories` lists category IDs, names and slugs for filtering (no private article counts). Admin PATCH active may reactivate disabled users; disable protections still apply. GET `/me` returns actor and CSRF token; login returns same session view + cookie, logout 204 and invalidates; public list/detail includes only public article fields (no private actor ID/audit data), public slug lookup. Protected articles use UUID and version; writes respond with current record + ETag; deletion 204. Transition payload `action: submit|approve|reject|archive`; reject clears nothing except status/version, no additional reason in base release. Admin dashboard derived from lists/counts; no special API required. Readiness checks DB; liveness checks process. Migration and seed commands explicit; no auto-migration on every request.

## 5. UI pages and behavior
- Public `/` or `/articles`: responsive listing, search/category filter, pagination, public detail route `/articles/:slug`, missing/draft returns 404 view. Escaped body content. Loading, empty, network error and recovery states.
- `/login`: keyboard-accessible form, inline validation, invalid credentials generic, redirect authorized user to console. Logout and expired session redirect with preserved safe local path (no open redirect).
- `/admin/articles`: visible permitted rows, role-appropriate filters/actions, pagination, empty/error/loading, create button. `/admin/articles/new` and `/:id/edit`: labeled fields, validation, unsaved changes warning, conflict display and reload option (no silent overwrite). Action buttons based on capability/state; direct URL and API unauthorized still denied. Detail/edit view shows version/status, submit/review controls; confirm delete/archive; pending disables duplicate actions.
- `/admin/categories`: list/create/edit/delete; conflict explanation for in-use category. `/admin/users`: admin-only list/create/disable; self-disable disallowed. `/admin/audit`: admin-only paginated list, no target/action filter in initial scope (added by T16).
- Dashboard includes current user, article counts by accessible status, navigation; all critical flows keyboard navigable, accessible name, focus restore, no critical/serious axe violations on frozen pages. Responsive desktop 1440x900 and mobile 390x844; screenshots for visual audit, functional tests using roles/labels rather than implementation-specific selectors. Same visual brief and assets across arms; no subjective beauty ranking without blinded rubric.

## 6. Shared independent acceptance matrix (minimum)
| ID | Observable result | Evaluator |
|---|---|---|
| CMS-01 | Clean boot, real DB readiness, migrate+seed reproducibly | infra/API |
| CMS-02 | Login/logout/expired/disabled account/rate-limit; no credentials returned | API + UI |
| CMS-03 | Anonymous public only; drafts/review/archive never public by direct URL or search | API + UI |
| CMS-04 | Author own-only lists and resource access, editor/admin scope; IDOR and role attacks blocked | API |
| CMS-05 | Create valid draft, validation limits, slug conflict, category existence, unknown fields | API + UI |
| CMS-06 | Update draft optimistic lock; concurrent writes one succeeds, stale fails; no lost update | API + concurrency |
| CMS-07 | Workflow allowed and forbidden transitions by role/state; public visibility changes atomically | API + UI |
| CMS-08 | Delete draft only with correct version; unauthorized/invalid state refused; audit retained | API + UI |
| CMS-09 | Category CRUD; in-use deletion rejected; role restrictions | API + UI |
| CMS-10 | Admin user create/disable, email uniqueness, self/last-admin protection, session revoked | API + UI |
| CMS-11 | Audit immutable, correct actor/target/request ID, no success event on failed mutation; rollback | API + DB independent read |
| CMS-12 | Search/filter/paging stable totals, edge bounds, literal wildcard, no unauthorized leakage | API + UI |
| CMS-13 | Error states, recovery, keyboard/focus, accessible labels, mobile layout, no serious/critical axe issues | browser |
| CMS-14 | Malformed/oversize body, injection/XSS/CSRF, unknown keys, safe problem object, logs sanitized | external security |
| CMS-15 | Production build no dev debug bridge or model services; restart persists data, deploy smoke | infra |

External tests must not import application implementation. Use HTTP/Playwright/DB queries only for observable fixture verification. At minimum 2 positive and 2 negative cases for each applicable requirement; freeze count/weights before scoring, all critical cases mandatory. Validate evaluator catches seeded intentionally broken variants (auth bypass, lost update, stale generated contract, incorrect public visibility, missing audit). Keep hidden inputs and assertions out of solution workspaces. Reference CMS not visible in scored greenfield runs. Performance workloads use separate immutable seed (10k articles, 100 users, 100 categories, reproducible distribution), not tiny functional fixtures. Do not optimize away functionality for benchmark.
