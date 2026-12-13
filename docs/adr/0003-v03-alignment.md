# ADR 0003: 对齐 v0.3 规范草案与核心边界

- 状态：已采纳
- 日期：2026-12-10
- 关联规范：`specs/01-architecture.md` 至 `specs/06-roadmap.md`（`0.3.0-draft`，产品目标 `v0.1 core`）

## 背景

在完成 M0–M3 初始实现后，项目引入了 `OrangeCodeFramework_Agent_Handoff_v0.3.zip`。v0.3 对协议版本、目录自动发现、Go 可见性、质量门禁分层以及对标实验范围做出了实质性收紧。

## 决策

1. **采用 v0.3 的 v0.1 core 产品范围**：无头语义 UI 辅助组件（`AsyncBoundary` 等）与 Dev Runtime Observer 明确推迟至 post-v0.1 可选扩展，不纳入 M1–M7 必选交付，也不在主对照实验 B vs E 中引入非对称 UI 优势。
2. **保留 OpenAPI 3.1.1**：在 v0.3 `benchmark/cms.openapi.json` 上执行了真实 TS/Go 代码生成试跑。`openapi-typescript@7.13.0`（76.3ms）与 `oapi-codegen@v2.8.0`（配合 `go mod tidy && go build ./...`）均零报错生成并编译通过，无需降级到 OpenAPI 3.0.3。
3. **升级共享契约至 v1.1**：
   - `contracts/feature.schema.json` v1.1（边界优先精简清单，`serve` 禁止 `routes`、`entrypoint` 可选；`operations`/`rules`/`acceptance` 可选；`invalidates` 仅引用操作 ID）。
   - `contracts/diagnostic.schema.json` v1.1（所有诊断项包含 `schemaVersion: "1.1"` 与受控 `category` 枚举，`schema`/`architecture` 类别强制要求 `location`）。
   - `benchmark/run.schema.json` v1.1（移除 `runtime` 阶段与 `E-no-policy-feedback`，新增 `manifestFilesChanged` 与 `manifestRepairIterations`）。
4. **Go 组合根豁免**：`backend/cmd/server` 豁免跨特性 `publicSymbols` 限制；跨特性导入（`internal/features/A` -> `internal/features/B`）继续受 `dependencies` 与 `publicSymbols` 约束。
5. **硬阻断门禁与软目标分层**：按 `specs/05-quality-security.md` 区分 Hard Blocking Gates（`ocf verify` 失败退出 1）与 Reported Advisory Targets（统一报告，暂不提升为硬阻断）。
6. **主对标分组**：M4 强制完成主对照 **Arm B** 与 **Arm E** 的等价 CMS 实现及外部验收，C/D/A/F 保持可选扩展；正式付费模型实验在 M5 Stage-1 Pilot 获批前保持 `NOT_RUN`。

## 后果

- 需要同步更新 `scripts/check-contracts.mjs`、`packages/core`、`packages/orangeview`、`packages/cli`、`packages/create-ocf`、`examples/full` 及 `go/analyzer` 以完全兼容 v1.1 契约与 `defineRoute` / TanStack Query 适配器。
- M4–M5 的工作量更聚焦于核心工程假设（边界清单 + 图谱上下文 + 静态校验 + MCP），避免非核心扩展膨胀。
