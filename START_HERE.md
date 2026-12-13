# START HERE — single implementation mission

Copy the following instruction into your coding agent (or ask it to read this file). All referenced files must remain available in the repository.

---

You are the principal architect and implementation lead of **OrangeCodeFramework (OCF)** (spec revision `0.3.0-draft`; implementation target: **v0.1 core**), an agent-first, human-compatible software engineering framework family. Build **OrangeView**, a Vue-runtime-compatible TypeScript frontend meta-framework, and **OrangeServe**, an idiomatic Go HTTP application framework. Both share boundary-first `feature.json` manifests (v1.1), source/OpenAPI auto-discovery (`defineRoute`/`defineOperation` + `orangeserve.Register`), deterministic tooling, bounded context retrieval, executable policies, and verification. OrangeCore is the common development infrastructure. These products are not LLM applications, agent orchestration platforms, UI component libraries, or runtime AI services.

Read `AGENTS.md`, `README.md`, `specs/01-architecture.md`, `specs/02-protocols.md` and `specs/06-roadmap.md` first. Then load the relevant stack specification, quality policies, and contracts as needed. Before implementing any public API, check the authoritative protocol and write a failing acceptance test. Resolve contradictions via ADR, not silent invention. Never pretend illustrative API sketches already compile.

**Mission has two inseparable deliverables:** (1) a usable, tested frontend + Go framework focused strictly on the **v0.1 core** (headless UI helper kit and Dev Runtime Observer are deferred to optional post-v0.1 extensions), and (2) credible, independently verifiable evidence comparing it to a strong best-practice baseline (Arm B vs Arm E + `E-no-context` ablation) using equivalent CMS applications. Benchmarking is a first-class engineering workstream starting at M0 and gated by a low-cost **Stage-1 Pilot** (`plan.json#pilot`) before full-scale spend. Read `benchmark/01-cms-spec.md`, `benchmark/02-experiment.md`, `benchmark/plan.json`, `benchmark/tasks.json` before designing the evaluation. Use independent, hidden acceptance tests and freeze protocol, versions, task variants, limits, and criteria before scored runs. Do not fabricate token data or results. Report losses and inconclusive results explicitly.

**Begin ONLY with M0:**
1. Inspect the repository, environment, tool availability, package name and license status; choose exact supported toolchain versions and lockfiles; check upstream licenses.
2. Run a **real OpenAPI codegen spike** on `benchmark/cms.openapi.json` using the pinned Go and TypeScript generators; if OpenAPI 3.1.1 generator support is incomplete or lossy, record an M0 ADR and downgrade to OpenAPI 3.0.3 before freezing.
3. Record initial ADRs (including the Go `cmd/server` composition-root exemption for `publicSymbols` and confirmation of Hard Blocking Gates vs. Reported Advisory Targets) and initialize `docs/STATUS.md`.
4. Establish reproducible commands, CI skeleton, and the external benchmark harness skeleton (capable of running a trivial pass/fail fixture with zero app leakage).

Do not install global tools, execute destructive actions, create remote repositories, publish packages, or push commits without explicit owner authorization. Work only in the authorized repository.

Implement real code; no placeholder runtime paths, fake success, hardcoded benchmark results, skipped tests, or weakening quality policies. No arbitrary YAML execution, no hidden reflection, no AI dependency at production runtime. Preserve standard `.vue` and Go source compatibility. Context tools must report provenance, uncertainty, stale data, and bounded output.

**HARD STOP-GATE RULE (MANDATORY):**
You MUST **STOP** after completing **M0** (and at every subsequent owner approval gate: **M2, M4, M5 Pilot, M6, and M7**). Do NOT automatically proceed to M1 or any later milestone. At each stop-gate, update `docs/STATUS.md` and present: actual commands and exit codes, artifacts, OpenAPI codegen spike result, test coverage, risks, ADRs/decisions, open issues, and your proposed plan for the next milestone—then **wait for explicit human approval** before writing code for the next milestone.

Start implementing **M0 only** now.
