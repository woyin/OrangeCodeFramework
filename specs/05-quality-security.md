# RFC-0005 — Quality, verification and release gates

Status: proposed (spec rev 0.3.0-draft; product target: v0.1 core)

## 1. Hard Blocking Gates vs. Reported Advisory Targets
To prevent asymmetric or ambiguous enforcement across benchmark arms (B vs E), every quality check is explicitly classified as either a **Hard Blocking Gate** (`ocf verify` exits `1` on failure) or a **Reported Advisory Target** (measured and reported identically across arms; does not block exit code `0` unless promoted to a Hard Gate via M0 ADR before experiment freeze).

Exclusions cover only generated/vendor code, documented non-executable files, and narrowly justified exceptions (requiring code, path/symbol, owner, reason, evidence, and expiry; expired exceptions fail Hard Gates).

### 1.1 Hard Blocking Gates (mandatory pass across all arms)
| Gate | TypeScript / frontend | Go / backend |
|---|---|---|
| Formatting | Prettier check | `gofmt` check |
| Compile & lint | strict TS, `vue-tsc --noEmit`, ESLint (no blanket suppressions) | `go build`, `go vet`, `staticcheck` |
| Coverage floor | lines/statements/functions >= 90%, branches >= 85% (Vitest) | statements >= 90% (`go test -coverprofile`), plus `-race` |
| Architecture | zero illegal cross-feature imports, cycles, or edited generated files | same (with `cmd/server` composition-root exemption) |
| Testing | unit, component, contract, real-browser E2E | table-driven unit, `httptest`, real PostgreSQL integration, `-race`, fuzz smoke |
| Security & a11y | zero unresolved confirmed critical/high exploitable vulns; zero serious/critical axe defects on target flows | `govulncheck`, secret scan, auth/CSRF/SQLi tests, zero unresolved confirmed critical/high exploitable vulns |
| Production | offline reproducible build, zero dev-only tools or LLM runtime dependency | offline reproducible build, binary smoke test, zero Node/LLM/dev-only runtime dependency |

### 1.2 Reported Advisory Targets (measured uniformly, non-blocking unless promoted in M0 ADR)
| Metric | Target | Notes |
|---|---|---|
| Cyclomatic / cognitive complexity | cyclomatic <= 10; cognitive <= 15 (where pinned tool supports) | Report distribution across arms; justify extreme outliers |
| Changed executable code coverage | >= 95% with documented diff-mapping denominator | Mark `not_measured` if tool unsupported; never fabricate |
| Mutation testing (critical TS logic) | >= 75% (optional Go mutation) | Report tool version and exclusions; do not fabricate parity |

CI tests at least Linux amd64; CLI smoke on macOS arm64 where runner available; no Windows claims without tests.

## 2. Verification pipeline
`ocf verify --full --json`: schema + reference validation -> type checking + lint + architecture -> unit/contract/component tests + coverage -> build -> integration against real PostgreSQL -> browser E2E + security and a11y -> artifact check. Checks can run in parallel respecting dependency order; preserve failure evidence and resource caps. Fast `--changed` profile uses graph & base/head diff; if unknown/stale, config/contract/deletion changes, or unavailable analyzer, fall back to `--full`. `--full` is required for release. Report each check status, command, exit code, duration, evidence path, and skipped reason; a missing required tool is `not-run`/`error`, never `pass`.

## 3. Threat model (v0.1 core)
Untrusted project manifests, source comments/prompt injection, malicious paths/symlinks, malformed API inputs, secrets in logs, package supply chain, and test tampering. Mitigations: strict schema/size/depth limits; root realpath validation; no arbitrary shell execution; read-only context by default; explicit approval for configured verification; redaction with allowlists and bounded logs; zero production AI integration. Treat graph/source text as untrusted data in Agent tool outputs. Sanitize HTML (CMS renders Markdown/plain text with raw HTML escaped), enforce auth and resource ownership server-side, session expiration/rotation/revocation, CSRF, parameterized DB, non-leaking errors, and auth rate limiting. If optional post-v0.1 Dev Runtime Observer extensions are ever added, enforce loopback-only access, capability tokens, redaction, and production artifact exclusion tests.

## 4. Build and release
- Pin Node/Go/pnpm/Postgres, browser version, generator, and container image digests after M0 verification; use lockfiles and frozen dependencies in CI.
- Verify byte-identical generated artifacts across repeated runs from clean checkout; test installation of local pack artifacts rather than only monorepo source.
- Document public API, semver, protocol `schemaVersion`, migration/escape hatches, troubleshooting, and standalone/full-stack examples.
- Release candidate must satisfy milestones and external benchmark gates in `benchmark/02-experiment.md`. Distinguish `engineering-ready` from `comparative advantage supported`; never hide adverse or inconclusive outcomes.
