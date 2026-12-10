# Delivery roadmap and definition of done

Implementation proceeds in order; independent workstreams may parallelize only after protocol contracts and tests exist. Scope can be revised via ADR, never by silent omission. Each milestone includes runnable code, tests, command evidence, release notes and known limitations. No calendar estimates without knowledge of actual resources.

| Milestone | Build | Exit criteria |
|---|---|---|
| M0 — freeze design & evaluation | Check names/licenses/toolchain, baseline research, ADRs, repo CI skeleton; create external evaluator plan, independent tests and fixtures; record experiment preregistration before scored runs | Versions lock, commands documented, schema/examples validate, benchmark harness can run trivial pass/fail against fixture with no app leakage, chosen budget and evaluator commit recorded |
| M1 — walking skeleton | Core CLI/config, `init`/doctor, OrangeView native Vue scaffold, OrangeServe HTTP scaffold, shared OpenAPI hello/articles smoke, PostgreSQL integration | Clean install, standalone and full-stack build/run; real browser -> Go -> DB roundtrip; no placeholders; CI green |
| M2 — architecture & context | Feature schema, shared IR, TS/SFC and Go indexing, graph, context, impact, diagnostics, architecture policy, deterministic generators | Valid/invalid fixtures, byte determinism, cross-stack graph, static edge provenance, unknown/stale fallback, CLI JSON schema tests |
| M3 — framework APIs & verify | Route registry, typed operations, OpenAPI generation, errors, cancellation, security, quality/verification adapters | OV-01..07 and OS-01..08 applicable; coverage/race/contract/build gates; production offline runtime; direct-native escape hatches |
| M4 — reference CMS & baseline parity | Implement benchmark CMS in primary configurations, identical contracts, DB, UX primitives, seed, external API/UI/security tests; separate builder/evaluator; build baseline recipes frozen | All arms pass CMS initial acceptance in independent runs; no comparison on feature-incomplete arms; publish effort and failure log; freeze qualified checkpoints for maintenance |
| M5 — mature agent interfaces | Local MCP, context optimization, dev observer, headless semantic components, metrics, optional incremental cache | MCP parity and permission tests, production bridge exclusion, a11y, OV-08..10 / OS-09..10, regression tests; if framework changes after M4 regenerate relevant CMS and freeze new comparable snapshots before scoring |
| M6 — empirical benchmark | Greenfield, maintenance, ablation, runtime/load, adoption costs; run against frozen framework and matched baselines, analyze raw runs | Reproducible evidence, independent hidden evaluator, honest report incl adverse/inconclusive findings; target evaluation gates applied; no fabricated results |
| M7 — release candidate | Documentation, packaging, CI, migration, security, versioning, owner review | All applicable gates, benchmark report, license/namespace verification, no required not-run items unless clearly marked blocked and owner accepts release risk; no unverified advantage claim |

## 1. Work packages and sequencing
- Core: config/protocol validation -> reference linker -> graph -> context -> policies -> CLI -> MCP.
- Frontend: native scaffold -> operation contracts -> Vite registry -> typed client -> state/observer -> semantic components.
- Go: native scaffold -> typed operation adapter -> auth/error/cancel/transaction -> generated DTO/registry -> analyzer -> observer.
- Evaluation: CMS behavior & OpenAPI -> independent fixtures/API/browser evaluator -> pinned comparator recipes -> snapshots -> fresh-session task runners -> trace collector -> analysis/reproduction scripts. Evaluator separate read-only checkout/container, hidden fixtures excluded from Agent context. Build a reference CMS for debugging but **do not reuse its solution in scored greenfield trials**. Release framework and docs may not contain CMS-specific implementation or hidden tests.

## 2. Required delivery files after implementation
- Framework sources, local release artifacts, lockfiles, license notices, public API docs, ADRs, migration guide, working starter projects.
- Reproducible commands: `pnpm install --frozen-lockfile`, package builds, `go test ./...` per module, `ocf verify --full --json`; final commands documented and validated from clean clone. Provide `make` or equivalent benchmark commands `bench-prepare`, `bench-qualify`, `bench-run`, `bench-runtime`, `bench-report` with dry-run and budget controls. Actual paths and arguments documented by implementer.
- CMS arms, equivalent contract and seed data, versioned acceptance suite, locked evaluator image/commit, scripts, experiment manifest, anonymized raw logs/usage/evidence, summary CSV/JSON and final report (template). Record build costs separately, no hidden human repairs. If real model access absent, build dry-run evaluator with fixture traces and mark scored runs NOT RUN. Do not auto-spend on models without owner approval.

## 3. Status template
For each milestone record: planned vs delivered; git commit; actual commands and exit codes; tests/coverage/diagnostics; artifact paths; API changes; risks; open decisions; blocked tasks; evaluator status. Keep failures visible. Do not proceed with dependent milestones if a required gate fails, except to fix or document partial delivery. Owner approval gates at M0 (design & budget), M2 (protocol), M4 (parity), M6 (evidence & claims), M7 (publication).
