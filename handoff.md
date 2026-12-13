# OrangeCodeFramework 开发交接

## 当前状态

项目目标是交付 OrangeView、OrangeServe 和共享 OrangeCore 工具，并用等价 CMS 应用完成可复现的对照实验。先读 [项目任务](START_HERE.md)、[仓库规则](AGENTS.md)、[路线图](specs/06-roadmap.md) 和 [开发状态](docs/STATUS.md)。

当前工作目录为 `/Users/breestealth/Development/OrangeCodeFramework`。本地 HEAD 为 `fa4d255`。**M3 还有未提交源码。交接时请移交完整工作目录，或在审核后把这些工作文件纳入本地提交。只移交 Git HEAD 会丢失 M3 的大部分实现。** 用下面的命令核对。原始 ZIP、依赖缓存和 `.ocf` 产物可以分别保留。

```sh
git log -8 --oneline
git status --short --untracked-files=all
git diff --check
```

## 已验证的基线

| 范围 | 提交或位置 | 证据 |
| --- | --- | --- |
| M0 工具链与实验骨架 | `7967892` 及其父提交 | 干净导出目录中 8 项测试通过。原始草案通过 3 份 JSON Schema 和 20 个任务引用检查。22 个 OpenAPI 操作可生成 TypeScript 和 Go 类型。 |
| M1 独立与全栈脚手架 | `fc191f7` | Chromium 3 项通过。全栈用 PostgreSQL 17.12。直接修改数据库后，刷新页面得到新值，HTTP 响应通过 OpenAPI 校验。 |
| M2 工程图谱 | `bc9043a` | 独立 Git 导出目录中严格类型检查通过，41 项 Core、27 项 CLI、2 项协议测试通过。验证了跨目录确定性、跨栈契约链接、生成物漂移、历史删除影响和上下文字节限制。 |
| M3 OrangeServe 公共运行时 | `fa4d255` | Go 独立模块的竞态、vet、Staticcheck、govulncheck 和 JSON 模糊测试通过。最终子代理报告语句覆盖率 97.3%。事务取消竞态修正后，主代理重复运行该专项竞态测试 10 次通过。 |

本地验证环境为 macOS arm64。工具版本见 `.node-version`、`.go-version` 和根 `package.json`。CI 工作流已编写。远端 CI 尚无运行结果。

## M3 未提交工作的接手顺序

| ID | 工作位置 | 已有证据与下一项验收 |
| --- | --- | --- |
| D1 | [OrangeView](packages/orangeview/README.md)、[全栈示例](examples/full/README.md) | OrangeView 严格类型检查和 16 项测试通过。语句覆盖率 97.11%，分支覆盖率 92.4%。示例已通过生产构建和 Chromium 实测。OrangeServe 事务另在一次性本机 PostgreSQL 上通过提交和回滚验证。随最终锁文件核对一次干净构建。 |
| D2 | `packages/cli/native-command.ts`、`packages/cli/tests/ocf-native.test.mjs` | 真实 `ocf build` 已生成 Vue 和 Go 产物。早期 `dev` 实测出现首次请求连接被拒绝。原因是 Vite 在 Go 开始监听前接受请求。当前源码已加入后端就绪等待，最后一次编辑后的专项测试结果未取得。先运行该测试，再从干净示例运行 `ocf build --stack full`。检查生成路由是否在 Vue 类型检查前就绪。 |
| D3 | `packages/core/src/verify.ts`、`packages/cli/verify-command.ts`、前后端模板测试目录 | `verify` 的 CLI 参数、JSON 契约和架构失败路径已验证。前端模板新增格式、Lint、覆盖率和浏览器检查。后端集成已证明真实迁移、种子、持久化读取和停库返回 HTTP 503。最终收尾版本有未确认的运行结果。先重跑模板专项，再对新生成的全栈应用运行 `ocf verify --full --json`，检查每项状态和报告路径。 |
| D4 | `.github/workflows/m3.yml`、`docs/STATUS.md` | 补录合并版本的实际命令、退出码及覆盖率。在 M3 闭环前保留未验证项。远端 CI、平台差异和发布门禁仍需对应证据。 |

D3 的已知风险是 Go 覆盖率合并。旧模板仅跑单测时，`cmd/server` 语句覆盖率为 75.9%。新版设计由 `serve.unit` 与 PostgreSQL 集成各自产生原始数据，再用 `go tool covdata textfmt` 合并。集成通过 `OCF_GO_COVERDIR` 传入证据目录。核对退出时数据落盘，并按手写包检查 90% 门槛。此前一次集成清理返回 `context deadline exceeded`，需用最终版本确认能正常关闭并保留覆盖数据。前端模板格式和覆盖率也以最终冻结安装结果为准。

## 复现命令

在仓库根目录执行。准备本机 Docker 和 Playwright Chromium 后，再运行数据库及浏览器测试。依赖使用锁文件。

```sh
corepack pnpm install --frozen-lockfile --ignore-scripts
corepack pnpm check:contracts
corepack pnpm test:m0
mkdir -p .ocf/bin
(cd go/analyzer && GOWORK=off go build -mod=readonly -o ../../.ocf/bin/orangecode-go-analyzer ./cmd/orangecode-go-analyzer)
corepack pnpm --filter @orangecode/core typecheck
corepack pnpm --filter @orangecode/core test
corepack pnpm --filter @orangecode/cli typecheck
node --test packages/cli/tests/*.test.mjs
node --test contracts/tests/*.test.mjs
corepack pnpm --filter @orangecode/orangeview coverage
(cd go/orangeserve && GOWORK=off go test -race -cover ./...)
(cd packages/create-ocf/templates/serve && GOWORK=off go test -race -tags=integration ./tests/integration/...)
corepack pnpm exec playwright install chromium
corepack pnpm test:m1
```

全量验证应在新生成的应用中执行。创建一个此前不存在的验收目录。Go 分析器使用本机依赖缓存，先下载后端锁定依赖。

```sh
repo_root="$PWD"
node packages/cli/ocf.mjs init --stack full --dir .ocf/handoff-verify
(cd .ocf/handoff-verify/frontend && corepack pnpm install --frozen-lockfile --ignore-scripts)
(cd .ocf/handoff-verify/backend && GOWORK=off go mod download)
(cd .ocf/handoff-verify && node "$repo_root/packages/cli/ocf.mjs" verify --full --json)
```

成功的证据是命令退出 0、报告状态为 `pass`、所有必须检查通过。报告使用 [verification.schema.json](contracts/verification.schema.json)。检查失败、缺工具或缺原始证据时，保存实际退出码和报告。

## M4 至 M7

- **M4** 实现全部约定 CMS 对照配置，优先让 B、C、D、E 通过同一外部资格套件。行为以 [CMS 规格](benchmark/01-cms-spec.md) 和 [OpenAPI](benchmark/cms.openapi.json) 为准。独立评审负责人应在隔离环境维护隐藏用例。
- **M5** 完成本地 MCP、开发观察器、无头组件和生产产物排除检查。框架改动影响对照条件时，重新生成并冻结合格快照。
- **M6** 完成绿地开发、维护、消融、生产性能和采用成本实验。先确认实际模型权限、预算和独立评估负责人，再冻结正式清单。当前正式实验均为 `NOT_RUN`，没有真实模型成本或框架优势证据。见 [实验协议](benchmark/02-experiment.md) 和 [对照实验设计](docs/benchmark-design.md)。
- **M7** 完成本地发布工件、许可证与命名核对、迁移说明和发布验收。正式发布由项目负责人决定。
