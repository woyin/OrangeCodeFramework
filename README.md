# OrangeCodeFramework — Agent implementation handoff

**Specification revision:** 0.1.0-draft | 2026-12-10 | status: proposed, not implemented

## 如何使用

1. 将本目录完整解压到新的 Git 仓库根目录（保留目录结构）。
2. 将 `START_HERE.md` 全文交给 Codex / Claude Code / OpenCode 等开发 Agent；不需要复制其余文件，Agent 按索引读取。
3. 要求 Agent 逐里程碑实现、测试和提交，不要一次性生成所有模块。用户应审核 M0、M2、M4、M6 的证据与决策。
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
| `START_HERE.md` | 单一启动 Prompt |
| `AGENTS.md` | 全仓强制工程约定 |
| `specs/01-architecture.md` | 产品架构、边界、目录及共用核心 |
| `specs/02-protocols.md` | 语义、IR、图谱、上下文、诊断、CLI/MCP 协议 |
| `specs/03-orangeview.md` | 前端框架 API 与验收 |
| `specs/04-orangeserve.md` | Go 框架 API 与验收 |
| `specs/05-quality-security.md` | 质量门禁、测试、安全、构建/发布 |
| `specs/06-roadmap.md` | 实施里程碑、交付标准与依赖 |
| `contracts/feature.schema.json` | 机器可验证的 Feature manifest 初始 JSON Schema |
| `contracts/feature.example.json` | 示例 manifest |
| `contracts/diagnostic.schema.json` | 结构化诊断初始 JSON Schema |
| `benchmark/01-cms-spec.md` | 对标 CMS 的统一需求与验收规则 |
| `benchmark/cms.openapi.json` | 初始 OpenAPI 3.1 API 契约（M0/M4 冻结前需校验） |
| `benchmark/02-experiment.md` | 对照组、盲测、开发和维护实验、性能、统计及发布门槛 |
| `benchmark/tasks.json` | 20 个初始实验任务（实现、缺陷、变更、维护） |
| `benchmark/run.schema.json` | 每次实验记录格式 |
| `benchmark/plan.json` | 实验默认参数与候选发布门槛 |
| `templates/report.md` | 对标最终报告模板 |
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

当前里程碑、验证结果和待确认事项见 [开发状态](docs/STATUS.md)。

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
