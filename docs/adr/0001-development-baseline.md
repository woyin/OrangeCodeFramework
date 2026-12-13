# ADR 0001 开发基线

状态为用于本地实施。正式发布和实验预算另行确认。

## 决策

- 用现有目录作为本地 Git 仓库。保留原始压缩包，提交解压后的设计文档。
- M0 固定 Node.js 24.14.1、Go 1.27.4 和 pnpm 10.32.1。当前 `.go-version` 随 B/E 统一要求升级至 Go 1.27.5。框架模块和生成模板保留 Go 1.27.4 最低版本。通过 Corepack 运行 pnpm。依赖版本固定在根清单和锁文件中。进入框架开发前复核工具链支持和安全更新。
- npm 工作区暂用 `@orangecode/*`。Go 模块候选前缀为 `example.com/orangecode`。正式模块路径由负责人提供。
- 将生成的 TS 和 Go 源码提交到各应用的生成目录。用版本锁定的生成器检查差异，使原生工具可以直接构建应用。
- 根设计建议采用 MIT。正式许可证和版权主体由负责人确认。M0 直接依赖的许可证见下文。
- 离线评估器只验证合成输入。正式评估使用独立维护和隔离的快照。正式预算和评估器提交待负责人确认。

## 依据

- 当前环境实测 Node.js 24.14.1、Go 1.27.4、pnpm 10.32.1 和 Docker 29.5.2。版本来源见 [Node.js 发布记录](https://nodejs.org/en/blog/release/v24.14.1)、[Go 发布归档](https://go.dev/dl/?mode=html)、[pnpm 发布记录](https://github.com/pnpm/pnpm/releases/tag/v10.32.1)。
- npm 公共注册表查询只能反映包是否可公开读取。商标、域名、发布权限、正式模块路径和传递依赖许可证仍待正式发布前核实。
- 公共 npm 注册表对 `@orangecode/core`、`@orangecode/cli` 和 `@orangecode/orangeview` 均返回 HTTP 404。
- 公共 npm 注册表对 `@apidevtools/swagger-parser@13.1.0`、`ajv@8.20.0`、`ajv-formats@3.0.1` 和 `openapi-typescript@7.13.0` 均标注 MIT。

## 框架候选

- PostgreSQL 查询层采用 pgx v5 与 sqlc。框架运行时保持与数据库实现解耦。集成样例在 M1 锁定实际依赖和数据库镜像。 [sqlc 的 pgx 指南](https://docs.sqlc.dev/en/latest/guides/using-go-and-pgx.html)
- Go 生成器候选为 oapi-codegen v2.8.0。该版本已在本机从 CMS OpenAPI 3.1 草案生成 Go 类型。编译生成的应用和检查双次生成的字节一致性仍属下一阶段。 [oapi-codegen v2.8.0](https://github.com/oapi-codegen/oapi-codegen/releases/tag/v2.8.0)
- Go 跨特性调用候选采用显式公共符号清单。它保留现有包结构，由静态分析器核对引用。验证标准为跨特性允许及拒绝的双向夹具，在 M2 随公共协议落地。
