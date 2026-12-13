# OrangeCodeFramework comparative benchmark report

Status: NOT RUN until real results exist. Spec revision: 0.3.0-draft (product target: v0.1 core) | Experiment ID: [ ] | framework commits: [ ] | evaluator commit: [ ] | preregistered plan hash: [ ]

## Executive conclusion
Engineering gates: [PASS/FAIL/NOT RUN]. Comparative claim: [supported for measured scope / inconclusive / not supported]. State exact model, workload, sample size, and 95% confidence interval. No results without actual data.

## Method and reproducibility
Arms/versions/starter differences, task/seed distribution, independent evaluator, hidden test isolation, hardware/limits, model/harness settings, randomization, deviations, and missing data. Commands and artifact links. Explain potential leakage and baseline maturity differences.

## Functional parity (qualification)
| Arm | Tier | CMS-01..15 | Critical failures | Hard Blocking Gates | Runtime eligible | Evidence |
|---|---|---|---|---|---|---|
| B | Mandatory primary control | | | | | |
| E | Mandatory primary treatment | | | | | |
| C / D | Optional Stage-2 factorial | | | | | |
| A / F | Optional secondary | | | | | |

## Stage-1 Pilot gate (unscored)
| Arm | Tasks (`T06`,`T08`,`T15`, 2 reps) | Full success | Median tokens / cost | Median wall time | Manifest friction (files / repair iters) | Gate decision |
|---|---|---:|---:|---:|---|---|
| B | | | | | N/A | |
| E | | | | | | |
| E-no-context | | | | | | |

Summarize harness validation, observed variance, and whether Stage-1 Pilot justified committing full Stage-2 budget.

## Agent development and maintenance (scored)
| Endpoint | B | E | paired effect (95% CI) | sample | target | verdict |
|---|---:|---:|---|---:|---|---|
| Full success (pooled across 12 maintenance tasks, %) | | | | 36/arm | -5pp noninferiority (clustered bootstrap) | |
| First-pass success (pooled, %) | | | | 36/arm | | |
| Actual tokens / billed cost (median) | | | | 36/arm | -25% | |
| Wall time (median) | | | | 36/arm | -20% | |
| Tool calls, repair iterations | | | | 36/arm | | |
| Manifest & schema friction (`manifestFilesChanged` / `manifestRepairIterations`) | N/A | | | 36/arm | | |
| Critical regressions | | | | 36/arm | no increase | |

Separate greenfield (E1), isolated maintenance (E2), sequential evolution (`T05->T07->T08->T11->T12->T15->T16->T18`), per-task/model breakdowns (per-task `n=3` descriptive only), and intent-to-treat vs conditional successful-only stats. Missing usage = NA; no fabricated zero. Include `E` vs `E-no-context` ablation table (and optional C/D factorial if run), raw run counts, cap/timeouts, failure taxonomy, and adverse cases.

## Runtime and build performance (M6, separate load-generator records)
| Workload / metric | Baseline (B) | Treatment (E) | relative change | repeats | guardrail | verdict |
|---|---:|---:|---|---:|---|---|
| API p95, p99, throughput, errors | | | | | p95 <= +10%, err <= 1% | |
| RSS, CPU, DB queries | | | | | RSS <= +15% | |
| JS gzip, LCP, interaction/navigation | | | | | gzip <= +15%, nav p95 <= +10% | |
| build, dev startup, hot reload | | | | | | |

## Adoption / maintainability / economics
Framework investment; authored/generated LOC; manifest & schema maintenance overhead; docs learning; migration-in/out; dependency/toolchain costs; security/a11y; break-even sensitivity. Discuss where native frameworks win and whether OCF complexity is justified.

## Limitations, decision and follow-up
Threats to internal/external validity, sample sizes, baseline gaps, non-comparable runs, unsupported measurements, failures, policy exceptions, preregistration deviations. Evidence-linked release gate checklist. Distinguish `engineering-ready` from `comparative advantage supported`. Recommend targeted changes and future experiment; never hide negative outcomes.
