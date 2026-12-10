# RFC-0005 — Quality, verification and release gates

## 1. Executable rules
All quality gates are proposed strict defaults. Freeze thresholds/exclusions at M0 and use same applicable quality expectations for every benchmark arm. Exclusions only generated/vendor code, documented non-executable files, narrowly justified exceptional code; include codegen implementation and handwritten adapters. Exception record: code, path/symbol, owner, reason, evidence, expiry. No silent skip.

| Gate | TypeScript/frontend | Go/backend |
|---|---|---|
| Formatting | Prettier check | gofmt check |
| Compile | strict, vue-tsc noEmit, no explicit any/ts-ignore by default | go build, go vet, staticcheck |
| Complexity | cyclomatic <=10; cognitive <=15 if pinned analyzer supports it | gocyclo <=10; gocognit <=15 if compatible |
| Coverage | line, statements, function >=90%; branch >=85% (Vitest instrumentation) | statements >=90% (go test -coverprofile), explicit decision cases; native coverage not branch coverage |
| Changed executable code | target >=95% with supported mapping, document measurement | target >=95% measured coverable blocks mapped to diff, denominator reported; unavailable = not measured |
| Architecture | zero illegal cross-feature imports, cycles, generated edits | same, analyzer + Go compiler |
| Testing | unit, component, contract, real-browser E2E, mutation for critical TS logic target >=75% if tool supports | table-driven unit, httptest, real PostgreSQL integration, race, fuzz, independent contract/E2E |
| Security | dependency/secret scan, reachable exploit assessment, XSS, a11y | govulncheck, secret scan, auth/CSRF/SQLi, fuzzing, dependency checks |
| Production | no observer bridge, reproducible build, bundle budget | no debug bridge, reproducible build config, binary smoke test |

No unresolved confirmed critical/high exploitable vulnerabilities or critical accessibility defects on target flows. A scanner finding is not proof of exploitability; triage and record evidence. Report coverage/mutation exclusions, tool versions and failed/unknown measures. For Go mutation testing optional at M5; do not report parity where tool coverage differs. CI tests at least Linux amd64; CLI smoke Mac arm64 where runner available, no Windows claims without tests. Lint rules are consistent, comments explain why/invariants; review API docs, naming and error semantics rather than a comment-ratio gate.

## 2. Verification pipeline
`ocf verify --full --json`: schema + reference validation -> type checking + lint + architecture -> unit/contract/component tests + coverage -> build -> integration against real PostgreSQL -> browser E2E + security and a11y -> artifact check. Checks can run parallel with dependency order; preserve failure evidence and resource caps. Fast changed profile uses graph & base/head diff; if unknown/stale, config/contract/deletion changes or unavailable analyzer, run full. Full required for release. Report each check status and command, exit code, duration, evidence path, skipped reason; required unavailable tool = not-run/error, never pass. Exit codes RFC-0002. CI trusted config protects gate definition and independent tests from app Agent. Branch protection recommended; local repo can't enforce remote branch policy.

## 3. Threat model
Untrusted project manifests, source comments/prompt injection, malicious paths/symlinks, malformed API inputs, debug event injection, secrets and logs, package supply chain, test tampering. Mitigations: strict schema/size/depth limits; root realpath validation (race-safe where possible), no arbitrary shell; read-only context; explicit approval for configured verification; redaction with allowlists and bounded logs; local dev-only observer access; no production AI integration. Validate plugin trust and pin dependencies. Treat graph/source text as data in Agent tool outputs. Sanitize HTML (CMS plain text/Markdown rendered with escaped raw HTML or audited sanitizer), enforce auth and resource ownership server-side, session expiration/rotation/revocation, CSRF, parameterized DB, non-leaking errors, rate limiting on auth. Run static and external adversarial tests. No external network in scored task except fixed model endpoint and allowed dependency mirror if required; no real personal data.

## 4. Build/release
- Pin Node/Go/pnpm/Postgres, browser version, generator and container image digests after verification; lockfiles. Frozen dependencies in CI; SBOM and third-party notices where applicable. Document any timestamps/absolute path differences in compiled binary (generated artifacts must still be byte-stable). Build with clean workspace; compare generator hashes on two runs, test install of local pack artifacts rather than just monorepo source.
- Document public API, semver, protocol versions, migration/escape hatches, troubleshooting, standalone and full-stack examples. Include license and attribution after owner approval. Package naming availability not asserted; no external publication without authorization.
- Release candidate must satisfy milestones and external benchmark gates in `benchmark/02-experiment.md`. If results are adverse or inconclusive, report as such and identify likely causes; release readiness and performance claims are separate.
