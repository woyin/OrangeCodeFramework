# 开发状态

M0 与 M1 的本地工作已验证。M2 已开始。原始设计导入提交为 `df82880`。开发基线见 [ADR 0001](adr/0001-development-baseline.md)。

## M0 交付

- 固定开发工具链和契约检查依赖。建立本地命令和 CI 工作流。
- 提供离线评估器，用公开合成响应验证通过、失败和无效参数三种退出状态。评估器见 [离线验证](../benchmarks/evaluator/README.md)。

## 实施状态与外部依赖

- M2 实现特性清单、TypeScript/Vue 与 Go 静态索引、图谱、上下文和生成。图谱与上下文协议先通过了结构校验。
- 正式实验前仍需确认预算上限、模型访问和独立评审者。评分、性能对标和独立 CMS 验收状态均为 `NOT_RUN`。
- CI 工作流已添加。远端 CI 尚未执行。后续框架 API 和发布门禁尚待验证。

## M0 验证

| 命令 | 结果 |
| --- | --- |
| `unzip -tq OrangeCodeFramework_Agent_Handoff_v0.1.zip` | 退出 0。原包通过完整性检查。 |
| `corepack pnpm install --frozen-lockfile --ignore-scripts` | 退出 0。锁文件可用于安装。 |
| `corepack pnpm check:contracts` | 退出 0。校验 3 个 JSON Schema、特性样例和 20 个任务的引用。从 22 个 OpenAPI 操作生成 TypeScript 类型。 |
| `corepack pnpm test:m0` | 退出 0。8 项测试通过，包括草案类型生成一致性、无效引用和离线评估器的三种退出状态。 |
| `node --test --experimental-test-coverage scripts/tests/check-contracts.test.mjs` | 退出 0。契约检查脚本的行、分支、函数覆盖率分别为 97.48%、95.92%、100%。 |
| `node --test --experimental-test-coverage benchmarks/evaluator/evaluator.test.mjs` | 退出 0。评估器行、分支、函数覆盖率均为 100%。 |
| `go run github.com/oapi-codegen/oapi-codegen/v2/cmd/oapi-codegen@v2.8.0 -generate types -package cms benchmark/cms.openapi.json` | 退出 0。草案可生成 Go 类型。 |

本地验证环境为 macOS arm64。覆盖率由 Node 测试运行器测量。可执行改动的差异覆盖率尚未单独测量。

离线评估器提交为 `5b0a9ac`。正式独立评估器的提交、镜像和采用的预算仍未冻结。分组和冻结证据见 [对照实验设计](benchmark-design.md)。标识符与公开分类两处差异见 [ADR 0002](adr/0002-contract-clarifications.md)。尚无框架公开 API 变更。

从提交 `aace0e2` 的 Git 导出副本重新运行了锁定安装、契约检查和 M0 测试。三个命令均退出 0，8 项测试通过。


## M1 证据

- `ocf init` 生成 Vue、Go 和全栈三种脚手架。`ocf doctor --json` 读取配置并报告所需工具。全栈默认连接本机后端。使用方法见 [项目入口](../README.md)。
- `corepack pnpm --filter @orangecode/cli typecheck` 退出 0。CLI 14 项测试通过。Node 行、分支和函数覆盖率分别为 96.74%、85.94%、100%。Node 未提供语句覆盖率。Windows 现有空目录发布路径尚无实机证据。
- 生成的 Vue 项目冻结安装、API 生成检查和两种模式的生产构建均退出 0。14 项 Vue 测试通过。文章组件和数据适配器共覆盖 28/28 条语句、31/31 个分支、6/6 个函数和 25/25 行。应用入口和 Vite 配置另由浏览器集成覆盖。
- 生成的 Go 模块在 `GOWORK=off` 下通过 `go build ./...`、`go vet ./...` 和 `go test -race ./...`。Staticcheck 0.8.2 和 govulncheck 1.10.0 均退出 0。后者当次未报告漏洞。结合单测和进程覆盖数据，手写 Go 覆盖 63/66 条语句。生成的 DTO 和 sqlc 文件排除在覆盖率统计外。Go 原生覆盖率按语句计算。重复生成的输出一致。
- `corepack pnpm test:m1` 退出 0。Chromium 中通过独立 Vue、独立 Go 和全栈 3 项。完整链路用 PostgreSQL 17.12，直接修改数据库后刷新网页即可看到更新。实际 HTTP 响应通过共享 OpenAPI 结构校验。复现和覆盖证据目录见 [M1 集成说明](../tests/m1/README.md)。
- 单独的变更语句覆盖率未计算。远端 CI 和发布环境仍待验证。
