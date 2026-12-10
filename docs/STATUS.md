# 开发状态

当前里程碑为 M0。原始设计导入提交为 `df82880`。开发基线见 [ADR 0001](adr/0001-development-baseline.md)。

## M0 交付

- 固定开发工具链和契约检查依赖。建立本地命令和 CI 工作流。
- 提供离线评估器，用公开合成响应验证通过、失败和无效参数三种退出状态。评估器见 [离线验证](../benchmarks/evaluator/README.md)。

## 审核与后续

- D1 审核 M0 设计、工具链及契约发现。审核通过后进入 M1，由子代理分别实现 CLI、Vue、Go 和浏览器到 PostgreSQL 的集成路径。
- D2 在正式实验前确认预算上限、模型访问和独立评审者。评分、性能对标和独立 CMS 验收状态均为 `NOT_RUN`。
- CI 工作流已添加。远端 CI 尚未执行。由于仓库尚无框架代码，框架 API、浏览器集成、数据库往返和发布门禁尚未验证。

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
