# 对比实验：在线 TODO 工具（OrangeCodeFramework vs Next.js）

同题、同验收、同模型（DeepSeek V4.1 Flash，low）的两臂实现对比。所有素材位于 `.ocf/todo-bench/`（不入库）。

## 1. 实验设计

| 项目 | 内容 |
|---|---|
| 任务 | 在线 TODO 工具：注册/登录、待办 CRUD（标题/备注/优先级/截止日/完成）、状态过滤、搜索、用户隔离 |
| 共享规范 | `.ocf/todo-bench/SPEC.md`：固定 HTTP API、Cookie 属性、错误码、字段与全部 `data-testid` |
| 共享验收器 | `.ocf/todo-bench/evaluate.mjs`：23 项 HTTP + Playwright + axe 检查，两臂完全相同 |
| 本地约束 | 依赖与缓存全部在 `.ocf/todo-bench/cache/`；无全局安装、未改仓库其他文件 |
| 共同运行时 | PostgreSQL 17.12（Docker）、Node 24.14.1、Chromium（Playwright）、macOS arm64 |
| Arm A | OrangeCodeFramework `ocf init --stack full`（Go + Vue 3 + OpenAPI 契约 + `ocf verify`） |
| Arm B | Next.js 16.5.3 App Router + React 19 + TypeScript + `pg` |

## 2. 统一验收结果（同一验收器，各 23 项）

| 指标 | OCF | Next.js |
|---|---:|---:|
| 共享验收 | **23/23 pass** | **23/23 pass** |
| 启动到 READY | 1,626 ms | 1,221 ms |
| 登录/注册页 axe serious+critical | 0 | 0 |
| 页面运行时错误 | 0 | 0 |

两臂均通过：注册校验、Cookie 属性（HttpOnly/SameSite=Lax/Path=/）、重复邮箱 409、未认证 401 矩阵、待办默认值/校验、过滤与搜索、更新与完成切换、跨用户隔离 404、删除 204/404、登出与重新登录、7 项浏览器流程。

## 3. 各自测试与质量门禁

| 指标 | OCF | Next.js |
|---|---|---|
| 框架/自测门禁 | `ocf verify --full --json` **pass 17/17**（架构、格式、lint、类型、契约、覆盖率、构建、e2e、a11y、vet、staticcheck、单测、集成、依赖） | 自写 `node --test` 9/9（API + UI + axe） |
| 前端单测 | Vitest 45 项，覆盖率 100% | — |
| 浏览器测试 | Playwright 3 项 | 含在 9 项中 |
| Go 测试 | 32 个测试函数 + 集成测试 + race | — |
| 契约生成 | OpenAPI → Go 类型 + Vue 类型（`contract` 门禁） | 无契约文件，手写类型与路由 |

## 4. 实现规模与依赖

| 指标 | OCF | Next.js |
|---|---:|---:|
| 手写生产代码 | 3,613 行 / 43 文件（Go、Vue、TS、SQL、Shell） | 1,619 行 / 23 文件（TS/TSX/MJS） |
| 测试代码 | 1,753 行 | 433 行 |
| 运行时依赖 | Go 标准库 + pgx/v5；前端 Vue 3 + vue-router + zod（框架自带 orangeview 等） | next 16.5.3、react 19.3.1、react-dom 19.3.1、pg 8.23.1 |
| node_modules | 209 MB（模板已含常用工具） | 395 MB（38 个顶层包） |
| 产物 | 前端 dist 108 KB + Go 二进制 | `.next` 28 MB |
| 局部构建耗时 | Vite 1.3 s + Go 0.35 s（缓存热） | Next build 2.6 s |

## 5. 开发投入（同模型 DS V4.1 Flash low，单次运行）

| 指标 | OCF | Next.js |
|---|---:|---:|
| 助手轮次 | 237 | 117 |
| Token 总量（含缓存读写） | 19,316,196 | 5,019,698 |
| 回执费用 | $0.4874 | $0.2473 |
| 墙钟时长 | 13.4 min | 8.2 min |

OCF 臂轮次与 token 更高的主要原因：需要不断满足 `ocf verify` 的 17 道门禁（格式、lint、staticcheck、覆盖率、e2e、a11y、依赖、契约），并维护 feature 清单与 OpenAPI 生成物。

## 6. 安全性核对

| 项目 | OCF | Next.js |
|---|---|---|
| 密码存储 | PBKDF2-HMAC-SHA256，60,000 次迭代，随机盐 | scrypt（Node 默认参数），随机盐，`timingSafeEqual` |
| 会话令牌 | 随机令牌，DB 只存 SHA-256 摘要 | 随机令牌，DB 只存 SHA-256 摘要 |
| Cookie | HttpOnly / SameSite=Lax / Path=/ | 同左 |
| SQL 注入 | sqlc + pgx 参数化 | `pg` 占位符参数化 |
| 用户隔离 | 查询均按 owner 过滤；跨用户 404 | 同左 |
| CSRF | 无独立 token，依赖 SameSite=Lax + JSON | 同左 |
| 限流/锁定/密码找回 | 未实现 | 未实现 |

发现：OCF 的 PBKDF2 迭代次数 60,000 低于 OWASP 当前建议值，建议提升；两臂本地 HTTP 均未设置 `Secure` Cookie，生产部署需开启。

## 7. 客观结论与局限

- **产品正确性**：两臂都完整通过同一套 23 项验收，没有质量差距。
- **框架收益**：OCF 额外提供契约生成、架构/依赖方向检查、覆盖率与 a11y 门禁、格式与 lint 强约束；代价是代码量约 2.2 倍、开发轮次与 token 约 2-4 倍。
- **常见框架收益**：Next.js 更少的样板代码、更低的 token/时长、单命令构建；代价是缺少统一门禁与契约校验，质量依赖开发者自律。
- **公平性限制**：OCF 臂使用了脚手架预置结构，Next 臂需自行搭建项目与数据库脚本；OCF 被强制通过 17 道门禁，Next 只要求自写测试；每臂仅一次实现、单一模型、单次运行，不具备统计显著性。

## 8. 证据路径

- 共享规范与验收器：`.ocf/todo-bench/SPEC.md`、`.ocf/todo-bench/evaluate.mjs`
- 统一验收：`.ocf/todo-bench/logs/eval-ocf.json`、`eval-next.json`
- OCF 全量门禁：`.ocf/todo-bench/logs/ocf-verify.json`（17/17 pass）
- 两臂实现：`.ocf/todo-bench/arm-ocf/`、`.ocf/todo-bench/arm-next/`（各自 `NOTES.md`）
