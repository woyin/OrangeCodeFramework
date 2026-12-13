# 发布检查清单（M7 发布候选门禁）

状态为 `NOT_READY`。已完成的本地检查与尚待关闭的发布门禁列在下表。

规则：

- 未执行的项写 `NOT_RUN`。失败的项写 `FAIL`。不得把 `NOT_RUN` 写成 `PASS`。
- 命令必须在干净检出目录真实执行，且退出码为 0。
- 负责人批准前，不得创建 tag、不得推送、不得发布任何包。

## 门禁总表

| ID | 检查项 | 门禁类型 | 状态 |
| --- | --- | --- | --- |
| RC-01 | 干净检出复现全部本地门禁 | 硬门禁 | NOT_RUN |
| RC-02 | 本地打包与隔离安装检查 | 硬门禁 | macOS arm64 全栈验证通过。Linux arm64 打包、安装、生成和架构检查通过 |
| RC-03 | 许可证与第三方通知审计 | 硬门禁 | 已生成依赖清单。Gin v1.12.0 版本、MIT 许可证与 go.sum 哈希经公共代理与 sumdb 只读核对通过。13 个传递依赖的许可证正文已联网采集、h1 经 sumdb 核对（13/13 MATCH），并确认为非生产构建依赖（`go list -deps` 无命中）；通知文件是否列入仍需负责人确认 |
| RC-04 | 命名空间可用性确认 | 硬门禁（需负责人） | UNVERIFIED。只读探针显示 `@orangecode` 作用域已被他方占用、GitHub 同名用户已存在；归属需负责人确认 |
| RC-05 | 文档完整性与契约版本 | 硬门禁 | NOT_RUN |
| RC-06 | 基准报告与 NOT_RUN 标注 | 硬门禁 | NOT_RUN |
| RC-07 | 安全与依赖漏洞检查 | 硬门禁 | 当前工作区的 npm 生产依赖与两个框架 Go 模块扫描通过，待发布提交复验 |
| RC-08 | 远端 CI 平台证据 | 硬门禁 | NOT_RUN |
| RC-09 | 远程浏览器与可访问性回归 | 硬门禁 | 本机浏览器回归通过，待远端与独立验收 |
| RC-10 | 负责人发布批准 | 停止门禁 | NOT_GRANTED |

## RC-01 干净检出复现

先提交所有改动。未提交的改动不会进入干净检出。

```sh
git clone . /tmp/ocf-rc
cd /tmp/ocf-rc
corepack pnpm install --frozen-lockfile --ignore-scripts
corepack pnpm check:contracts
corepack pnpm test:m0
node --test scripts/tests/bench.test.mjs
node scripts/bench.mjs prepare --json
node scripts/bench.mjs pilot --dry-run --json
```

Go 模块使用独立工作区模式分别验证：

```sh
for module in go/orangeserve go/analyzer; do
  (cd "$module" && GOWORK=off go build ./... && GOWORK=off go vet ./... && GOWORK=off go test -race ./...)
done
```

前端框架检查：

```sh
corepack pnpm --filter @orangecode/orangeview typecheck
corepack pnpm --filter @orangecode/orangeview coverage
corepack pnpm --filter @orangecode/cli typecheck
```

证据：把每条命令、退出码、输出摘要和日志路径写入 `docs/STATUS.md`。

## RC-02 本地打包与隔离安装

CLI 工件包含编译后的 JavaScript、模板、契约和当前平台的 Go 分析器。安装后从独立消费者目录执行全栈生成、扫描与验证。

```sh
repo_root="$PWD"
mkdir -p .ocf
receipt=$(mktemp -d "$repo_root/.ocf/rc02-XXXXXXXX")
node scripts/pack-cli.mjs "$receipt"
mkdir "$receipt/consumer"
cd "$receipt/consumer"
npm init -y
npm install --offline --ignore-scripts ../orangecode-cli-0.1.0.tgz
./node_modules/.bin/ocf init --stack full --dir app
(cd app/backend && GOWORK=off go mod download)
(cd app/frontend && corepack pnpm install --offline --frozen-lockfile --ignore-scripts)
cd app
../node_modules/.bin/ocf scan --json
../node_modules/.bin/ocf check --json
../node_modules/.bin/ocf build --stack full
../node_modules/.bin/ocf verify --full --json
```

离线安装使用本机依赖缓存。macOS arm64 实测各命令退出 0，全量验证 17 项通过。记录见 `.ocf/rc02-compiled-C13oLKkF/`。`node scripts/pack-cli.mjs DESTINATION --frameworks` 同时生成 Core 和 OrangeView 工件。独立 Vue 项目的离线安装、Node 导入、Vite 生产构建和类型检查均退出 0，见 `.ocf/rc02-framework-EO3HIXpn/`。Linux arm64 使用 Go `1.27.5` 和 Node `24.14.1`，三包打包和独立安装、全栈生成与 `ocf check --json` 均退出 `0`，证据见 `.ocf/rc-linux-go1275-0XXbcRPM/`。Linux amd64 的完整打包和安装门禁待验证。

## RC-03 许可证与第三方通知审计

```sh
corepack pnpm licenses list --long > /tmp/ocf-licenses.txt
for module in go/orangeserve go/analyzer; do (cd "$module" && GOWORK=off go list -m -json all); done > /tmp/ocf-go-modules.json
```

本机清单命令均退出 `0`。npm 生产依赖列出 MIT、BSD-2-Clause、BSD-3-Clause、ISC 和 Apache-2.0。第三方复核材料包含包名、版本、来源及许可证正文，覆盖工作区和生成应用的 npm 生产依赖与两个框架 Go 模块。原始清单及复核材料见 `.ocf/rc-audits-Ys3MnB0c/third-party-notices-review.md`。项目许可证待负责人确认，第三方通知待随最终发布工件复核。

人工复核：

- 逐个确认锁文件中的直接依赖和传递依赖许可证与 `docs/benchmark-design.md` 的候选表、`SOURCES.md` 一致。候选表当前记录 Vue、Vite、Vue Router、Pinia、Gin、Nuxt、chi 均为 MIT。
- 生成或更新第三方通知文件，列出包名、版本、许可证和来源链接。
- 确认没有未声明的 copyleft 依赖进入交付产物。
- 工具只能列出元数据。许可证文本的正确性需要人工确认，并记录确认人。

### RC-03 增量核查：Gin 新依赖（2026-12-12）

基准臂 `benchmarks/apps/arm-b/backend` 引入 `github.com/gin-gonic/gin v1.12.0`。只读核查如下，命令与退出码原文见 `.ocf/rc-review-1797049749-3903/commands.log`。

| 项 | 观察结果 | 退出码 |
| --- | --- | --- |
| 声明版本 | `v1.12.0`（`go list -m`，缓存内解析） | 0 |
| 公共最新版本 | `v1.12.0`，发布 `2026-02-28`，提交 `73726dc`（`proxy.golang.org/.../@latest`） | 0 |
| 许可证正文 | `LICENSE` 首行 `The MIT License (MIT)`，版权 `Manuel Martínez-Almeida` | 0 |
| 完整性 | 本地 `go.sum` h1 与 `sum.golang.org` 记录逐字节相同（`MATCH`） | 0 |
| 传递依赖 | 45 个模块，其中 14 行无缓存许可证（含模块自身，实为 13 个第三方） | 0 |
| 离线图解析 | 失败，符合预期（本地缓存不含全部 `go.mod`） | 1 |

明细见 `.ocf/rc-review-1797049749-3903/gin-dependency-licenses.md` 与 `gin-module-graph.txt`。

### RC-03 增量子项：13 个传递依赖许可证正文（2026-12-12 完成采集）

上游缺口为 `golang/protobuf v1.5.0`、`google/gofuzz v1.0.0`、`jordanlewis/gcassert`、`klauspost/compress v1.17.6`、`kr/pretty v0.3.1`、`rogpeppe/go-internal v1.10.0`、`stretchr/objx v0.5.2`、`xdg-go/pbkdf2 v1.0.0`、`xdg-go/scram v1.2.0`、`xdg-go/stringprep v1.0.4`、`youmark/pkcs8`、`golang.org/x/term v0.49.0`、`rsc.io/pdf v0.1.1`。

采集方法：`GOPATH`/`GOMODCACHE`/`GOCACHE` 全部重定向到 `.ocf/rc-licenses-b56qih9x/`，`GOFLAGS=-mod=readonly`、`GOPROXY=https://proxy.golang.org,direct`、`GOSUMDB=sum.golang.org`，逐模块执行 `go mod download -json <module>@<version>`，再用 `https://sum.golang.org/lookup/<module>@<version>` 逐条比对 `h1:`。未修改 `go.mod`、`go.sum`（前后 `shasum -a 256` 相同）与全局 `go env`。

| 项 | 结果 | 退出码 |
| --- | --- | --- |
| 13 个模块正文采集（`go mod download -json`） | 13/13 成功，`LICENSE`/`LICENSE.txt` 归档到 `.ocf/rc-licenses-b56qih9x/licenses/` | 13 × 0 |
| 校验和核对（`sum.golang.org/lookup` 含对应 `h1:`） | 13/13 `MATCH` | 13 × 0 |
| 版本一致性（代理解析版本与目标版本相同） | 13/13 相同 | 13 × 0 |
| 生产依赖识别（`go list -deps ./...`，仅构建依赖） | 25 个模块，13 个目标模块命中 0 个 | 0 |
| `go.mod`/`go.sum` 未变更（前后 sha256 + `diff`） | 相同（`GOMOD_GOSUM_UNCHANGED=OK`） | 0 |

许可证分布：Apache-2.0 = 5，BSD-3-Clause = 4，MIT = 4，无 GPL/LGPL/AGPL。证据：`.ocf/rc-licenses-b56qih9x/README.md`、`licenses.md`、`license-inventory.md`、`license-headers.txt`、`sumdb-match.txt`、`build-modules.txt`、`commands.log`，复现脚本 `verify.sh`/`verify2.sh`/`verify3.sh`。

事实与推断分离：13 个模块在 `benchmarks/apps/arm-b/backend/go.sum` 中只有 `.../go.mod h1:` 行、没有 zip `h1:` 行，且 `go list -deps ./...` 不编译其源码，因此可认定当前基准臂构建不包含这些模块源码（事实）；它们属 Go 1.17+ 模块图剪枝保留的传递 `go.mod` 记录（推断）。第三方通知是否列出它们、以何种粒度列出，仍需负责人判定；本子项完成采集不等于 RC-03 整体可标记 `PASS`。

## RC-04 命名空间可用性（未验证，必须由负责人确认）

当前状态：`UNVERIFIED`。Agent 不得声称这些名称可用。

需要负责人逐项确认并记录日期与结论：

| 项目 | 当前值 | 风险 | 确认方式 |
| --- | --- | --- | --- |
| npm 作用域 | `@orangecode` | 作用域可能已被占用 | 在 npm 注册表查询该作用域归属 |
| npm 包名 | `orangecode/core`、`orangecode/cli`、`orangecode/orangeview` | 名称可能已存在 | 在 npm 注册表查询同名包 |
| GitHub 组织 | 待定 | 组织名可能被占用 | 在 GitHub 查询组织 |
| Go 模块路径 | `example.com/orangecode/orangeserve` | 这是本地占位域名，不能发布 | 改为受控域名后重新生成 go.mod 与 go.sum |
| 商标 | OrangeView、OrangeServe、OrangeCodeFramework | 商标可用性未检索 | 由负责人完成检索并记录 |

未确认前，发布说明必须写明"命名空间未验证"。RC-04 未通过时，不得发布。

### RC-04 只读探针结果（2026-12-12）

| 探针 | HTTP | 观察 |
| --- | --- | --- |
| `registry.npmjs.org/@orangecode%2fcore` / `cli` / `orangeview` | 404 | 三个包名当前无包 |
| `registry.npmjs.org/-/org/orangecode/package` | 200 | 返回他方包清单（`ds-utils`、`timequake`、`@digitalsurgeons/ui-patterns` 等） |
| `.../-/org/zzzznotarealscope9381/package`（对照） | 404 | 证明上一行为作用域敏感结果 |
| `registry.npmjs.org/-/v1/search?text=scope:orangecode` | 200 | `total: 0` |
| `api.github.com/orgs/orangecode` / `orgs/orangecms` | 404 | 无同名组织 |
| `api.github.com/users/orangecode` / `users/orangecms` | 200 | 两个名字已被用户占用 |
| `proxy.golang.org/example.com/orangecode/orangeserve/@v/list` | 404 | 与随机对照同码，占位域名不可解析、不可发布 |

全部探针为只读 GET，退出码均为 `0`，未发送源码、未发布、未改远端。

**归属不能由本核查证明，必须由负责人明确：**

- `@orangecode` 作用域端点返回 200 并列出他方包名，对照作用域返回 404，可推断该作用域已存在且不属本项目；但注册表只返回"当前凭据可见的包-权限映射"，不含所有者身份，无法证明归属，也无法证明本项目可认领。
- 三个包名 404 只说明该名字当前无包，不说明作用域可用；向他人作用域发布需其成员权限。
- GitHub 用户名 200 为事实；"组织名因此不可用"是推断（用户与组织共享命名空间），未验证。
- 商标检索 `NOT_RUN`，需专业检索渠道。

## RC-05 文档完整性与契约版本

- 顶层说明、项目入口、状态文档、ADR、迁移指南和发布说明存在且相互链接。删除失效链接。
- `docs/STATUS.md` 记录每个里程碑的计划与实际、命令与退出码、证据路径、未解决阻塞和 ADR。
- 契约版本：`contracts/*.schema.json` 的 `schemaVersion`、`benchmark/plan.json` 的 `schemaVersion`、`benchmark/run.schema.json` 的 `1.1` 与 `specs/02-protocols.md` 一致。
- 当前软件包版本为 `0.1.0`，设计草案版本为 `0.3.0-draft`，机器协议按各自的 `schemaVersion` 校验。按 SemVer 管理包版本。`0.y.z` 阶段在记录迁移说明后可通过次版本引入破坏性变更。补丁版保持公开 API 兼容。
- 迁移路径文档存在：`docs/migration.md` 覆盖移除 OrangeView 与迁移到纯 `net/http`。

## RC-06 基准报告与 NOT_RUN 标注

```sh
node scripts/bench.mjs prepare --json
node scripts/bench.mjs report --json
```

检查点：

- 报告结构对照 `templates/report.md`，包含全部章节。
- 未执行阶段全部标记 `NOT_RUN`。缺失用量写 `NA`，不写 0。
- 报告不声称比较优势，除非有实测收据支持。没有评分运行收据时结论为 `inconclusive`。
- 报告中每个数字都能追溯到 `benchmarks/analysis/receipts/` 的具体文件。
- 若 M6 未完成，发布说明写"engineering-ready 未成立"，并列出未完成项。

## RC-07 安全与依赖漏洞检查

```sh
for module in go/orangeserve go/analyzer; do (cd "$module" && GOWORK=off go run golang.org/x/vuln/cmd/govulncheck@latest ./...); done
corepack pnpm audit --prod
```

要求：无未解决的可利用高危或严重漏洞。存在接受的例外时，必须写明代码位置、符号、责任人、原因、证据与到期日。到期例外视为失败。

真实扫描使用 `govulncheck@v1.10.0`，`go/analyzer` 和 `go/orangeserve` 均退出 `0`。升级完整示例和生成模板至 Vue `3.5.42` 后，`corepack pnpm audit --prod --json` 退出 `0`，各严重性级别计数均为 0。新生成全栈应用的 `ocf verify --full --json` 17 项均通过。证据见 `.ocf/rc-audits-Ys3MnB0c/` 与 `.ocf/rc-vue-21dvQdw4/`。

## RC-08 远端 CI 平台证据

- 远端 CI 至少运行过 Linux amd64 一次，记录工作流链接与提交哈希。
- 本机 macOS arm64 结果不能替代 Linux 结果。
- 没有运行过的工作流状态写 `NOT_RUN`。

## RC-09 远程浏览器与可访问性回归

```sh
corepack pnpm test:m1
corepack pnpm exec playwright test --config examples/full/frontend/tests/playwright.config.ts
```

本机完整示例的 Chromium 回归通过 1 项，`corepack pnpm test:m1` 通过 3 项，两条命令均退出 `0`。日志见 `.ocf/rc-browser-7JX18wge/`。CMS 同条件可访问性证据见 [开发状态](STATUS.md)。

## RC-10 负责人发布批准（停止门禁）

发布是负责人的决定。Agent 只准备证据。

批准记录格式：

| 字段 | 内容 |
| --- | --- |
| 批准人 | 待填 |
| 批准日期 | 待填 |
| 批准版本 | 待填 |
| 批准提交哈希 | 待填 |
| 批准范围 | 发布哪些包与哪些平台 |
| 依据证据 | RC-01 至 RC-09 的证据路径 |
| 附加条件 | 待填 |

批准前禁止：创建 tag、推送、发布包、修改远端仓库设置。

## 当前明确未验证项

| 项目 | 状态 | 说明 |
| --- | --- | --- |
| 命名空间与商标可用性 | UNVERIFIED | 只读探针已完成（见 RC-04）：`@orangecode` 已被他方占用，GitHub 同名用户已存在；归属与可认领性需负责人确认 |
| 远端 Linux CI | NOT_RUN | 本机 Linux amd64 容器通过依赖安装和契约检查。Go `1.27.4` 在模拟环境编译 analyzer 时崩溃，见 `docs/STATUS.md` |
| M6 评分基准与运行时门禁 | NOT_RUN | 已有 Stage-1 试点收据，Stage-1 门禁未通过 |
| 前端性能指标（gzip、LCP/INP、导航延迟） | NOT_RUN | 无实测收据 |
| 变更行差异覆盖率 | NOT_RUN | 尚未单独测量 |
| 峰值 RSS、CPU 秒、数据库查询计数 | NOT_RUN | 运行时收据中列为未测量 |
| 其他平台的本地包安装 | NOT_RUN | macOS arm64 和 Linux arm64 的 CLI、Core 和 OrangeView 已通过，见 RC-02 |

## 相关文档

- 质量与发布门禁：`specs/05-quality-security.md`
- 交付路线与定义完成：`specs/06-roadmap.md`
- 基准报告模板：`templates/report.md`
- 基准证据目录：`benchmarks/analysis/README.md`
- 迁移指南：`docs/migration.md`
