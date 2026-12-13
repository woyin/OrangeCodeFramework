# OrangeCodeFramework — Agent implementation handoff

**Specification revision:** 0.3.0-draft | **Product target:** v0.1 core | **Date:** 2026-12-09 | **Status:** proposed, not implemented

## v0.3 修订摘要（相比 v0.1 / v0.2）

- **全仓范围与版本口径彻底统一**：明确区分 **规范修订版（`0.3.0-draft`）** 与 **产品实现范围（`v0.1 core`）**；同步清理 `01-architecture.md`、`05-quality-security.md`、`AGENTS.md` 中的残留 Observer 必选条目，统一将无头 UI 组件与 Dev Runtime Observer 归为可选 post-v0.1 扩展。
- **边界优先清单（`feature.json` v1.1）与自动发现闭环**：在 `03-orangeview.md` 明确 `defineRoute`（`routes.ts`）源码自动发现约定，并厘清 `useQueryOperation` / `useMutationOperation` 作为 TanStack Query 薄封装的单缓存职责；修正 `feature.example.json` 中 `invalidates` 误指路由 ID 的问题并示范精简写法；收紧 `dependencies` 正则；为 `diagnostic.schema.json` 补全必填 `schemaVersion: "1.1"`。
- **CMS 规格与 OpenAPI 零矛盾冻结**：统一 `POST /auth/login` 防枚举返回 `401 INVALID_CREDENTIALS`（移除登录 403）；严格拒绝非小写/重复 `tags`（400）；冻结 20 个 `Problem.code` 枚举、错误判定优先级与全部列表端点确定性排序；冻结 `AuditEvent.action`（13 项）与 `targetType`（3 项）枚举以支撑 `T16` 跨 Arm 验收；明确 CMS 统一使用 `400`（无 `422`）及单数 `tag` 参数；清理只读接口冗余错误响应。
- **质量门禁与实验设计闭环**：`05-quality-security.md` 显式拆分 **硬阻断门禁（Hard Blocking Gates）** 与 **统一报告软目标（Reported Advisory Targets）**；`plan.json` 的 `sequential.order` 移除故障注入任务 `T10` 并替换为演进重构任务 `T18`；`run.schema.json` v1.1 移除不适用的 `runtime` 阶段与残留 `E-no-policy-feedback`，补齐 `manifestFilesChanged` / `manifestRepairIterations`；解除 M5/M6 与 `OS-10` 的里程碑倒挂；同步更新 `templates/report.md` 增加 Stage-1 Pilot 与清单摩擦行。
- **硬性里程碑停机闸门**：`START_HERE.md` 明确要求 Agent 在 M0（及 M2/M4/M5 Pilot/M6/M7）完成后暂停并等待人工批准。

## 如何使用

1. 将本目录完整解压到新的 Git 仓库根目录（保留目录结构）。
2. 将 `START_HERE.md` 全文交给 Codex / Claude Code / OpenCode 等开发 Agent；不需要复制其余文件，Agent 按索引读取。
3. Agent 将在 **M0、M2、M4、M5（Pilot）、M6、M7** 强制暂停并输出证据；由项目负责人审核后再下达进入下一里程碑的指令。
4. 最终验收必须包含独立 CMS 对标应用、可复现实验、原始数据与分析报告；不能只交付框架或宣称性能更好。

| 产品 | 定位 |
|---|---|
| OrangeCodeFramework (OCF) | Agent-first 软件工程框架家族与统一工程协议 |
| OrangeView | 前端元框架；使用 Vue 3 原生运行时及生态，保留 `.vue` 文件兼容性 |
| OrangeServe | Go 服务端框架；基于标准 `net/http`，契约优先、显式依赖、可观测 |
| OrangeCore | 两端共享的 CLI、协议、工程图谱、质量与验证基础设施（内部模块名） |

以上为暂定品牌，未完成商标/包名/域名查重，不暗示与 Vue 或 Go 官方存在关联。建议 MIT，正式发布前检查第三方许可证、名称与发布权限。仓库与包路径使用本地占位约定，Agent 在 M0 记录实际路径。

## 文档索引

| File | Purpose |
|---|---|
| `START_HERE.md` | 单一启动 Prompt（含 M0 强制停机闸门） |
| `AGENTS.md` | 全仓强制工程约定 |
| `specs/01-architecture.md` | 产品架构、v0.1 核心边界、目录及共用核心 |
| `specs/02-protocols.md` | 边界优先清单、IR、图谱、上下文、诊断、CLI/MCP 协议 |
| `specs/03-orangeview.md` | 前端框架 API（`defineRoute` / TanStack Query 适配）与验收 |
| `specs/04-orangeserve.md` | Go 框架 API、可见性规则、OpenAPI 试跑与验收 |
| `specs/05-quality-security.md` | 硬阻断门禁、软目标、测试、安全与发布 |
| `specs/06-roadmap.md` | 实施里程碑、停机闸门与交付标准 |
| `contracts/feature.schema.json` | 机器可验证的 Feature manifest v1.1 JSON Schema |
| `contracts/feature.example.json` | 前端 (`view`) 边界优先示例 manifest |
| `contracts/feature.serve.example.json` | Go 后端 (`serve`) 精简示例 manifest |
| `contracts/diagnostic.schema.json` | 结构化诊断 v1.1 JSON Schema（含显式 `schemaVersion`） |
| `benchmark/01-cms-spec.md` | 对标 CMS 统一需求、错误优先级、排序与枚举契约 |
| `benchmark/cms.openapi.json` | 校验后的 OpenAPI 3.1.1 契约（M0 需做生成器试跑） |
| `benchmark/02-experiment.md` | Stage-1 Pilot、B vs E 主对比、消融、性能、统计及发布门槛 |
| `benchmark/tasks.json` | 20 个初始实验任务（T01–04 诊断子流，T05–16 主维护集，T17–20 扩展） |
| `benchmark/run.schema.json` | Agent 实验运行记录 v1.1 Schema（含清单维护摩擦字段） |
| `benchmark/plan.json` | Pilot 与正式实验默认参数及候选发布门槛 |
| `templates/report.md` | 对标最终报告模板（含 Pilot 与汇总统计口径） |
| `templates/adr.md` | 架构决策记录模板 |
| `SOURCES.md` | 英文技术资料与引用边界 |

所有规范均为工程设计，不是已经实现的功能。英文规范旨在方便 Agent 使用；中文入口给项目负责人阅读。具体阈值、名称、架构及对标分组均为建议默认决策，应在实验冻结前记录调整，禁止事后修改以美化结果。

## 本地验证

使用 `.node-version` 和 `.go-version` 中的版本。Corepack 从 `package.json` 读取 pnpm 版本。在仓库根目录运行以下命令。

```sh
corepack pnpm install --frozen-lockfile --ignore-scripts
corepack pnpm check:contracts
corepack pnpm test:m0
```

当前里程碑与验证结果见 [开发状态](docs/STATUS.md)。使用和移除框架的步骤见 [迁移指南](docs/migration.md)。交付前的验证、权限和证据要求见 [发布检查清单](docs/release-checklist.md)。

## M1 脚手架

在仓库根目录生成项目。用 `view` 只生成前端，用 `serve` 只生成后端，用 `full` 连接两端。目标应是当前目录下尚未创建的目录或空目录。

```sh
node packages/cli/ocf.mjs init --stack full --dir example-app
(cd example-app && node ../packages/cli/ocf.mjs doctor --json)
```

在一个终端中从 `example-app/backend` 运行 `go run ./cmd/server`。在另一个终端中从 `example-app/frontend` 安装并启动前端。

```sh
corepack pnpm install --frozen-lockfile --ignore-scripts
corepack pnpm dev
```

打开 Vite 输出的本地地址。全栈模式默认把 `/api/` 请求转发至 `http://127.0.0.1:8080`。单独启动 Vue 或未给 Go 设置 `DATABASE_URL` 时，样例使用内置文章数据。

如需连接已有 PostgreSQL，先在后端终端设置 `DATABASE_URL`，再依次运行 `go run ./cmd/server migrate`、`go run ./cmd/server seed` 和 `go run ./cmd/server`。样例应显示从数据库返回的 `Orange PostgreSQL article`。

在仓库根目录安装 Chromium，然后运行包括独立 Vue、独立 Go 和完整链路的端到端测试。完整链路需要 Docker。

```sh
corepack pnpm exec playwright install chromium
corepack pnpm test:m1
```
