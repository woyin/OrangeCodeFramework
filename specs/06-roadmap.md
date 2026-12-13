# Delivery roadmap and definition of done

Status: proposed (spec rev 0.3.0-draft; product target: v0.1 core)

Implementation proceeds strictly in milestone order; independent workstreams may parallelize only after protocol contracts and tests exist. Scope can be revised via ADR, never by silent omission. **Mandatory human stop-gates apply at M0, M2, M4, M5 (Pilot), M6, and M7**: the coding agent MUST pause, present verified command evidence, and wait for explicit owner approval before starting the next milestone.

| Milestone | Build | Exit criteria |
|---|---|---|
| **M0 — freeze design, codegen spike & harness** *(STOP GATE)* | Check names/licenses/toolchain, pin versions & lockfiles, run **real Go/TS OpenAPI codegen spike** on `cms.openapi.json` (downgrade to 3.0.3 via ADR if needed), record ADRs (incl. Go `cmd/server` visibility rule & Hard vs Advisory gates), build CI & external evaluator harness skeleton | Lockfiles & commands documented, all schemas/examples validate, OpenAPI codegen spike compiles cleanly, evaluator runs trivial pass/fail against fixture with no app leakage, budget & evaluator commit recorded |
| **M1 — walking skeleton** | Core CLI/config, `init`/`doctor`, OrangeView native Vue scaffold, OrangeServe HTTP scaffold, shared OpenAPI hello/articles smoke, PostgreSQL integration | Clean install, standalone and full-stack build/run; real browser -> Go -> DB roundtrip; no placeholders; CI green |
| **M2 — architecture, auto-discovery & context** *(STOP GATE)* | Slim `feature.json` v1.1 validation, shared IR, TS/SFC (`defineRoute`/`defineOperation`) & Go (`orangeserve.Register`) auto-discovery, graph, `ocf context`, `ocf impact`, `ocf check`, deterministic generators | Valid/invalid `view` & `serve` fixtures, byte determinism, cross-stack graph, static edge provenance, `cmd/server` exemption tested, unknown/stale fallback, CLI JSON schema tests |
| **M3 — framework APIs & verify** | Route registry, typed operations (`useQueryOperation`/`useMutationOperation`), OpenAPI generation, errors, cancellation, security, quality/verification adapters (`ocf verify`) | OV-01..07 and OS-01..08 passing; Hard Blocking Gates green; production offline runtime; native escape hatches |
| **M4 — reference CMS & B/E baseline parity** *(STOP GATE)* | Implement benchmark CMS in mandatory primary arms (**B** and **E**), identical contracts, DB, UI primitives, seed, external API/UI/security tests; freeze qualified snapshots for maintenance | Both B and E pass CMS-01..15 and OS-10 functional parity in independent external runs; zero feature-incomplete comparisons; publish effort and failure log; freeze comparable maintenance checkpoints |
| **M5 — local MCP & Stage-1 Pilot gate** *(STOP GATE)* | Local STDIO MCP adapter, context budget optimization, `ocf metrics`, OV-08..10 / OS-09; execute **Stage-1 Pilot** (`B` vs `E` vs `E-no-context` on `T06`/`T08`/`T15`, 2 reps) | MCP parity & permission tests pass; Pilot confirms harness integrity, manifest friction vs context benefit, and actual token variance before approving full Stage-2 spend |
| **M6 — full empirical benchmark & runtime load** *(STOP GATE)* | Execute owner-approved scored Greenfield (E1), Maintenance (E2, 12 tasks pooled), Context ablation (E3), Sequential evolution (8 additive/refactor tasks), Production runtime/load guardrails, and optional C/D or A/F arms; analyze raw runs | Reproducible evidence, independent hidden evaluator, honest report incl. adverse/inconclusive findings & break-even sensitivity; runtime load guardrails & target evaluation gates applied; zero fabricated results |
| **M7 — release candidate** *(STOP GATE)* | Documentation, packaging, CI, migration guide, security audit, versioning, owner review | All applicable gates, benchmark report, license/namespace verification; no unverified advantage claims |

*Explicitly deferred to optional post-v0.1 extensions (not required for M1–M7):* headless semantic UI helper kit (`AsyncBoundary`/`SchemaForm`/`DataTable`/`ConfirmAction`/`PermissionGate`) and Dev Runtime Observer bridge.

## 1. Work packages and sequencing
- Core: config/protocol validation -> source/OpenAPI auto-discovery & linker -> graph -> context -> policies -> CLI -> MCP.
- Frontend: native scaffold -> `defineRoute`/`defineOperation` + TanStack Query adapters -> Vite registry -> typed client.
- Go: native scaffold -> typed operation adapter -> auth/error/cancel/transaction -> generated DTO/registry -> Go analyzer.
- Evaluation: CMS behavior & validated OpenAPI -> independent fixtures/API/browser evaluator -> pinned comparator recipes -> frozen B/E snapshots -> Stage-1 Pilot -> fresh-session task runners -> trace collector -> runtime load suite -> analysis/reproduction scripts. Evaluator lives in a separate read-only checkout/container; hidden fixtures excluded from agent workspace. Never reuse reference CMS solutions in scored greenfield trials.

## 2. Required delivery files after implementation
- Framework sources, local release artifacts, lockfiles, license notices, public API docs, ADRs, migration guide, working starter projects.
- Reproducible commands: `pnpm install --frozen-lockfile`, package builds, `go test ./...` (`GOWORK=off`), `ocf verify --full --json`; benchmark commands `bench-prepare`, `bench-qualify`, `bench-pilot`, `bench-run`, `bench-runtime`, `bench-report` with dry-run and budget controls.
- CMS arms, equivalent contract and seed data, versioned acceptance suite, locked evaluator image/commit, scripts, experiment manifest, anonymized raw logs/usage/evidence, summary CSV/JSON and final report (`templates/report.md`). If model access/approval is absent, implement offline mock trace validation and mark scored runs `NOT RUN`.

## 3. Status template
For each milestone record in `docs/STATUS.md`: planned vs delivered; git commit; actual commands and exit codes; tests/coverage/diagnostics; artifact paths; API changes; risks; open decisions; blocked tasks; evaluator status. Stop at every gate and await owner approval.
