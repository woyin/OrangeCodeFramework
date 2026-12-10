# OrangeCodeFramework comparative benchmark report

Status: NOT RUN until real results exist. Experiment ID: [ ] | framework commits: [ ] | evaluator commit: [ ] | preregistered plan hash: [ ]

## Executive conclusion
Engineering gates: [PASS/FAIL/NOT RUN]. Comparative claim: [supported for measured scope / inconclusive / not supported]. State exact model, workload, sample size and confidence interval. No results without actual data.

## Method and reproducibility
Arms/versions/starter differences, task/seed distribution, independent evaluator, hidden test isolation, hardware/limits, model/harness settings, randomization, deviations and missing data. Commands and artifact links. Explain potential leakage and baseline maturity differences.

## Functional parity
| Arm | CMS-01..15 | Critical failures | Quality gates | Runtime eligible | Evidence |
|---|---|---|---|---|---|
| A/B/C/D/E/F | | | | | |

## Agent development and maintenance
| Endpoint | B | E | paired effect (95% CI) | sample | target | verdict |
|---|---:|---:|---|---:|---|---|
| Full success (%) | | | | | -5pp noninferiority | |
| First-pass success (%) | | | | | | |
| Actual tokens / cost | | | | | -25% | |
| Wall time | | | | | -20% | |
| Tool calls, repair iterations | | | | | | |
| Critical regressions | | | | | no increase | |

Separate greenfield, isolated maintenance, sequential changes, per-task/model, all-attempt vs success-only. Missing usage = NA; no fabricated zero. C/D factorial and context ablation tables; confidence intervals, uncertainty, interactions. Include raw run counts, cap/timeouts, failure taxonomy and adverse cases.

## Runtime and build performance
| Workload / metric | Baseline | Treatment | relative change | repeats | guardrail | verdict |
|---|---:|---:|---:|---:|---|---|
| API p95, p99, throughput, errors | | | | | | |
| RSS, CPU, DB queries | | | | | | |
| JS gzip, LCP, interaction/navigation | | | | | | |
| build, dev startup, hot reload | | | | | | |

## Adoption / maintainability / economics
Framework investment; authored/generated LOC; schema maintenance; docs learning; migration-in/out; dependency/toolchain costs; security/a11y; break-even sensitivity. Discuss where native frameworks win and whether OCF complexity is justified.

## Limitations, decision and follow-up
Threats to internal/external validity, sample sizes, baseline gaps, non-comparable runs, unsupported measurements, failures, policy exceptions, preregistration deviations. Evidence-linked release gate checklist. Distinguish engineering-ready from advantage-supported. Recommend targeted changes and future experiment; never hide negative outcomes.
