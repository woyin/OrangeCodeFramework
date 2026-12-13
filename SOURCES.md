# English technical references (checked 2026-12-09)

These are technical foundations, not proof of OCF performance. Pin stable versions and re-check exact interfaces before implementation; no dependency version or namespace availability is claimed here.

- Vue official Quick Start: https://vuejs.org/guide/quick-start.html — Vite/SFC scaffolding, native Composition API and ecosystem options.
- Vue official tooling: https://vuejs.org/guide/scaling-up/tooling — SFC tooling and compiler support.
- Vue TypeScript: https://vuejs.org/guide/typescript/overview — strict TypeScript and SFC integration.
- Vue SFC specification: https://vuejs.org/api/sfc-spec.html — standard file format retained.
- Nuxt official repository: https://github.com/nuxt/nuxt — established opinionated Vue meta-framework, optional secondary comparator (SPA mode to match experiment).
- Go official router enhancement: https://go.dev/blog/routing-enhancements — standard ServeMux method/wildcard routing.
- Go net/http: https://pkg.go.dev/net/http — standard handler/server contract.
- Gin official repository: https://github.com/gin-gonic/gin — existing Go web framework comparator, binding/middleware.
- chi official repository: https://github.com/go-chi/chi — idiomatic net/http-compatible optional comparator.
- Go fuzzing: https://go.dev/doc/security/fuzz/ — native fuzz tests.
- Go security practices: https://go.dev/doc/security/best-practices — vulnerability checking, toolchain hygiene.
- Go vulnerability management: https://go.dev/doc/security/vuln/ — govulncheck.
- OpenAPI 3.1.1: https://spec.openapis.org/oas/v3.1.1.html — starter wire contract version; verify generator compatibility in M0 (fallback ADR path to 3.0.3 if needed).
- OpenAI Harness Engineering: https://openai.com/index/harness-engineering/ — agent-oriented repository legibility and executable constraints; experience report, not controlled evidence for OCF.
- OpenAI ChatGPT Agent system card: https://deploymentsafety.openai.com/chatgpt-agent/expert-deep-dives — example use of hidden tests in evaluation; OCF experiment design is an original proposal.

All documents are original proposed architecture and evaluation instructions, not reproduced source text. Other named tool choices are recommendations for the implementer to verify against official English documentation, not claimed current-version facts.
