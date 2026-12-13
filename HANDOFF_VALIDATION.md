# Handoff package checks (spec rev 0.3.0-draft; product target: v0.1 core)

This is a design and implementation brief, not an implemented framework or measured benchmark. Automated checks performed before packaging:
- All three JSON Schemas (`contracts/feature.schema.json` v1.1, `contracts/diagnostic.schema.json` v1.1, `benchmark/run.schema.json` v1.1) validated against JSON Schema Draft 2020-12 metaschema with Python `jsonschema`.
- Positive & negative schema fixtures verified:
  - `contracts/feature.example.json` (`view`) and `contracts/feature.serve.example.json` (`serve`) validate cleanly; `invalidates` references an operation ID (`view:articles.list`), not a route ID.
  - Negative assertions verified: `routes` rejected on `stack: "serve"`, missing `entrypoint` rejected on `stack: "view"`, mutually exclusive `effects: ["read", "none"]` rejected, malformed `dependencies` (`view:articles..`) rejected, missing `schemaVersion` or unlisted `category` on diagnostic rejected, `schema`/`architecture` diagnostics without `location` rejected, and `"runtime"` / `"E-no-policy-feedback"` rejected on `run.schema.json` v1.1.
- All 20 task identifiers in `benchmark/tasks.json` are unique; all task IDs referenced by `benchmark/plan.json` (including `pilot`, `greenfield.diagnosticSubflows`, `maintenance`, `contextAblation`, `factorial`, `sequential`) resolve cleanly; `sequential.order` contains zero fault-injection tasks.
- `benchmark/cms.openapi.json` (v0.3.0-draft) validated: 22 unique operation IDs, all internal `$ref` resolve, zero `409/413/415/428` on `GET` endpoints, zero `403` on `POST /auth/login`, zero `422` anywhere, strict lowercase tag pattern enforced, controlled `Problem.code` (20 values) and `AuditEvent.action`/`targetType` enums frozen. Real Go/TS codegen spike required at M0 (with ADR downgrade path to OpenAPI 3.0.3 if needed).
- Cross-document consistency verified across `specs/*`, `AGENTS.md`, `START_HERE.md`, `README.md`, `templates/report.md`, and `benchmark/*`; ZIP CRC integrity verified after packaging.
- Brand names, npm/module namespace, domain, and trademark availability remain unverified; check at M0.
- No benchmark executed; no model costs incurred. Final comparison must be implemented and executed by the coding agent with owner-approved budget after passing the Stage-1 Pilot gate.
