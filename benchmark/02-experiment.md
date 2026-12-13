# Comparative evaluation protocol — mandatory evidence, not a marketing demo

Status: proposed (spec rev 0.3.0-draft; product target: v0.1 core)

## 1. Research questions and claims
RQ1: Does OCF improve AI greenfield development success and cost vs mature engineering baselines? RQ2: Does it improve maintenance and unfamiliar-repo reasoning? RQ3: Which mechanisms (context/graph vs structural policies/stack conventions) contribute? RQ4: What runtime, human maintenance, adoption, build, manifest-maintenance, and framework investment costs arise? RQ5: What tasks are worse or unchanged? Evaluate before claiming superiority. Hypotheses are falsifiable; loss/inconclusive is acceptable evidence, not a release-performance claim.

## 2. Comparator matrix
| Arm | Frontend | Backend | Tier & Purpose |
|---|---|---|---|
| B (primary control) | engineered Vue 3 + Vite + Router + Pinia/TanStack as needed | Gin + best-practice feature layout | **Mandatory primary control**; same Hard Blocking Gates, AGENTS.md, OpenAPI codegen, test tools and public docs |
| E (primary treatment) | OrangeView (v0.1 core) | OrangeServe (v0.1 core) | **Mandatory primary treatment**; whole OCF v0.1 core protocol + auto-discovery + graph/context + policies |
| E-no-context | OrangeView (v0.1 core) | OrangeServe (v0.1 core) | **Mandatory ablation**; same OCF structure/policies with OCF graph/context/MCP disabled (native search allowed) |
| C | OrangeView (v0.1 core) | B backend | Optional Stage-2 factorial (frontend contribution) |
| D | B frontend | OrangeServe (v0.1 core) | Optional Stage-2 factorial (backend contribution) |
| A | standard Vue 3 + Vite + Router | standard Gin | Optional secondary descriptive baseline (conventional scaffold) |
| F | Nuxt SPA/static | chi + stdlib middleware | Optional secondary ecosystem challenger; report separately, never replace B |

B receives comparable conventional tooling and documented patterns, not an artificially handicapped starter. Choose idiomatic mature baseline configurations based on official English docs; freeze exact versions and starter recipes before evaluation. B and E use the same DB, identical UI primitives/tokens (optional post-v0.1 OrangeView UI helpers are excluded from v0.1 core and primary B-vs-E comparisons), OpenAPI generators where technically feasible, native testing tools, CI resource caps, business structure expectations, and external evaluator. B does not get OCF-specific graph/CLI, but may use normal language server/search, dependency analysis, framework-native DevTools, and agent skills. Do not prohibit strong baseline tools to create fake advantage. Report capability differences and unequal maturity.

Before scored runs record exact framework commits/version hashes, starter LOC and generated capabilities, dependency locks, common prompt, agent/harness/model snapshot and settings, tools, hardware/OS, database, evaluator commit, seeds, limits, primary endpoints, and analysis. Freeze manifest; changes create a new experiment ID (never overwrite). Separate framework authorship and evaluator access; if same human/agent, document leakage risk and obtain independent review. OCF improvements after pilot require a fresh freeze and held-out tasks.

## 3. Staged execution: Pilot gate -> E1 / E2 / E3
### Stage 1 — Mandatory Pilot Gate (low-cost falsification)
Before committing full benchmark budget, run the preregistered Pilot (`plan.json#pilot`): **B vs E vs E-no-context** on 3 representative maintenance tasks (`T06` backend race bug, `T08` full-stack scheduled publishing, `T15` breaking contract migration), 2 repetitions per arm/task (18 total runs). Verify: (a) evaluator and trace pipeline work end-to-end, (b) `feature.json` maintenance friction (`manifestFilesChanged` / `manifestRepairIterations`) does not outweigh `ocf context` savings, and (c) actual token/time variance informs final budget approval. Pilot runs are unscored and excluded from final inferential estimates.

### E1 Greenfield
Fresh workspace per run: scaffold, pinned deps, same CMS specification and public smoke tests, no reference CMS code. `T01`–`T04` in `tasks.json` serve as **non-scored diagnostic subflows** for harness bring-up and milestone debugging; scored E1 builds the full CMS from spec and requires all 15 CMS acceptance IDs for full success. Start timer before scaffold; record install/scaffolding, framework-provided artifacts, first-pass submission, final submission, actual token categories, tool calls, patch size, coverage, and hidden test results. Equal budgets, randomized/blocked arm order, isolated sessions and DBs. Record model failures/timeouts as outcomes, never silently drop.

### E2 Maintenance and unfamiliar code
Start from qualified, frozen independently reviewed CMS snapshots in B and E matching behavior and comparable code quality. Give public task descriptions in `tasks.json`; hidden tests remain external.
- **Isolated maintenance**: restores the frozen snapshot for each run across the primary 12-task set (`T05`–`T16`, 3 reps/task = 36 paired runs per primary arm). For fault-injection tasks (`T06`, `T09`, `T10`, `T13`, `T14`), evaluator injects equivalent faults per arm and verifies identical observable failure before task start.
- **Sequential evolution**: applies 8 additive/evolution/refactoring tasks in frozen order (`plan.json#sequential.order`: `T05 -> T07 -> T08 -> T11 -> T12 -> T15 -> T16 -> T18`, deliberately excluding fault-injection tasks like `T10`) to measure **cumulative cross-feature evolution and architecture drift** (including overlapping `Article` schema changes `T07->T08->T12` and breaking migration `T15`).

### E3 Attribution and ablation
Mandatory ablation: **E vs E-no-context** on `T06`, `T08`, `T13`, `T15` (3 reps/task) to isolate graph/context/MCP value from structural conventions. Optional Stage-2 2×2 factorial (**B/C/D/E** on 6 tasks) runs only if Stage-1 Pilot and primary B-vs-E results justify the extra spend. Track framework build costs separately from app tasks.

## 4. Resources, repetitions and statistical power
`plan.json` defines proposed defaults; owner approves cost and tool access before execution.
- **Primary statistical unit & power**: Per-task binary pass rates at `n=3` are underpowered (a single run flips rate by 33pp) and MUST be reported descriptively only. Inferential pass-rate non-inferiority (`-5pp` margin) is evaluated **pooled across the 12 primary maintenance tasks** (`36` paired runs/arm) using task-clustered bootstrap (`>=2000` resamples, frozen seed). Primary continuous endpoints (paired actual token/billed cost and wall time) have substantially higher statistical power across paired task blocks.
- At least 2 agent/model families preferred for generalization; if only one, label findings model-specific. Pair blocks by task, repetition, seed, and model; randomize arm order with fixed seed; record provider cache usage separately.
- Budget ceilings: greenfield 120m wall / 500k tokens / 300 tool calls; maintenance 30m / 100k tokens / 100 tool calls. First reached cap stops run. Report both intent-to-treat (all runs) and conditional (successful-only) cost/time.

## 5. Metrics and measurement
| Metric | Definition / source | Direction |
|---|---|---|
| Full task success | all independent required tests incl regression/security pass AND Hard Blocking Gates | up |
| First-pass success | same on first agent-declared submission, no hidden feedback | up |
| Partial acceptance | passed independent test weight / total frozen weight (missing/fail=0) | up |
| Agent cost | actual input/output/reasoning/cache categories per provider + billed cost; null if absent; no double counting | down |
| Time to verified change | wall start -> final submission plus evaluator time, both separately; cap failures censored | down |
| Tool calls / iterations | count logged invocations; repair iteration = new submitted patch after failed visible validation | down |
| Manifest & schema friction | `manifestFilesChanged` & `manifestRepairIterations` in `run.schema.json` v1.1 (fixing `feature.json`/schema/codegen sync) | down |
| Context footprint | bytes of source/docs/tool responses delivered; estimate tokens separately with tokenizer | down |
| Change amplification | touched authored files/LOC, generated files/LOC separate; count cross-feature modifications | down |
| Regression | new failures on previously passing external suite / task; critical separately | down |
| Architecture drift | new prohibited edges/cycles, baseline-normalized common architectural rules, complexity distribution | down |
| Test quality | actual coverage by language, mutation score on common critical logic, independent defects caught | up |
| Human intervention | number/time of non-scripted hints/edits, intervention marks run assisted | down |
| Adoption/maintenance | time & effort to scaffold, learn, upgrade, migrate native app in/out; docs/generated LOC and build overhead | down |
| Framework investment | authoring hours/agent cost/LOC/test maintenance/upgrade effort; report separately and break-even sensitivity | down |

Agent development/maintenance/ablation/pilot runs conform to `run.schema.json` (v1.1); production runtime load benchmarks use separate k6/Playwright summary records. Report median, IQR, p90, capped-run aggregates, and conditional stats; bootstrap 95% intervals resampling task/model blocks. Report per-task and per-model breakdowns, negative outcomes, and break-even sensitivity.

## 6. Production runtime benchmark (M6, separate from agent runs)
Only apps passing full external functional/security parity are eligible. Build production images with identical host/container CPU+memory limits, OS, DB, dataset, network, reverse proxy, connection pool, logging level, compression, TLS policy, and cache settings. Load generator outside measured containers. Seed 10k articles / 100 users / 100 categories (30% public, 30% review, remainder draft/archive frozen). Use reproducible k6 or equivalent scripts. Workloads: public list/detail (70%), authenticated list/detail (20%), writes (10%); separate read-only and mixed; correctness assertions on responses. Fixed arrival rates 50/100/200 req/s (uniformly adjusted only in unscored pilot), warmup 60s, measure 180s, cooldown 30s, >=5 repeats randomized; collect throughput, p50/p95/p99 latency, error rate, CPU seconds, peak RSS, DB query count/latency, startup time, binary/image size. Frontend: production gzip/br size, initial JS, LCP/INP where measurable, scripted navigation/action latency, memory, accessibility; fixed Playwright browser + throttling, 10 cold + 10 warm runs per arm. Record cold/warm build time, dev startup, HMR, and incremental/full verification.

## 7. Proposed evaluation gates (preregister before scoring)
Hard engineering gates: primary arms B and E build and pass equivalent external tests; all OCF Hard Blocking Gates pass; mandatory experiment arms and raw logs available; no fake results; documented reproduction. Performance safety guardrails E vs B on equal-load qualified runs: backend p95 latency <= +10% regression, peak RSS <= +15% regression, errors <= 1% and zero correctness failures; frontend gzip initial JS <= +15% regression and scripted p95 navigation <= +10% regression.

Research success targets (preregister before scoring; not guarantees): E vs B on primary maintenance set (pooled across 12 tasks): pooled success non-inferiority margin `-5pp` (lower 95% CI bound > -5pp), aspirational `+10pp`; median actual token or billed-cost reduction `>= 25%` (same provider, 95% CI excluding 0), median wall-time reduction `>= 20%`, no increase in critical regressions/security defects. If sample cannot resolve margin, label `inconclusive`. Release claims: `engineering-ready` only if hard gates passed; `comparative advantage supported` only for measured scopes with evidence + guardrails; `inconclusive` or `not supported` otherwise.

## 8. Deliverables and reproducibility
Frozen plan, comparator recipes, source snapshots and lockfiles, evaluator code/commit (reveal hidden tests only after freeze/scoring), fixtures, run harness, anonymized traces, raw JSONL/CSV, analysis code with seed and environment, runtime scripts and logs, report per `templates/report.md`, limitations, independent reproduction command. Store evaluator outside agent mount; hash evidence, redact secrets before export. Distinguish unavailable vs 0, measured vs inferred, pilot vs scored. If model access/approval unavailable, implement offline mock trace test and report NOT RUN; never substitute mock results for real runs.
