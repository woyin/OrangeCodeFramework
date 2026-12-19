# 开发状态

已按 v0.3 规范草案推进 M0 至 M7，正式合并验收尚未完成。本轮 `corepack pnpm test:m0` 772/772、`test:browser-coverage` 11/11、`check:contracts` 均退出 0。以 `fb5140d` 为基线，本轮变更行覆盖率 651/683（95.31%）。另对 `deb3e2a..fb5140d` 重测，补采运行期后为 10,944/12,599（86.86%）；再补 5 组边界测试后为 11,747/12,599（93.24%），再用真实 Docker、Playwright 与数据库执行补采，并新增 `low2-*` 故障注入测试后为 12,476/12,599（99.02%），达到 95% 目标（退出 0）。此前 95.35% 仅对应历史变更集。详见下文「运行时对照与覆盖率复测」。P1 复核以 DeepSeek V4.1 flash（thinking medium）完成全部 18 次，17 次通过、1 次实现失败，模型回执合计 $2.0206。D2 独立验收工具链已冻结 axe 快照 `benchmarks/snapshots/cms-50628edc7ac3/`（源提交 `50628ed`）：browser scope 两臂各通过 158/158，含 CMS 71、full 追加 45、浏览器流程 7、生产检查 7、a11y 28（axe-core 4.14.1，serious/critical 0，`partial:true`）；上一快照 `cms-fc22abda2388` full scope 两臂各 116/116、`dependencyProvenance` 为 `verified`。全部 `formal:false`、`independentReview:"not_performed"`，独立评审未进行。D3 Stage-2 计划生成 102 个 cell，4 道门禁中仅 D2 manifest 通过，其余 3 道按设计拒绝；`docs/templates/` 的三份未签署记录模板被 `stage2-records` 与 `stage2-run --dry-run` 拒绝并退出 3。当前阻塞记为 Q1–Q4（见文末「本轮补记」）。正式导航门禁保留首次超限（冷启动 p95 +66.08%），运行时 campaign 为 `not-formal`。正式 Stage-2 实验、独立外部与隐藏验收和发布仍待完成；远端 M0–M3 CI 已在 ubuntu、macos 和 windows 上通过。设计依据见 [ADR 0003](adr/0003-v03-alignment.md)。原始设计导入提交为 `df82880`。开发基线见 [ADR 0001](adr/0001-development-baseline.md)。

## M0 交付

- 固定开发工具链和契约检查依赖。建立本地命令和 CI 工作流。
- 提供离线评估器，用公开合成响应验证通过、失败和无效参数三种退出状态。评估器见 [离线验证](../benchmarks/evaluator/README.md)。

## 实施状态与外部依赖

- M3 已完成 OrangeView 与 OrangeServe 公共运行时、开发/生产构建命令以及 `ocf verify --full --json` 全链路验证（本地 17/17 项检查退出 0）。
- 预算已获 $100 授权，DeepSeek V4.1 flash medium 的真实访问已验证（18 次，$2.02）。正式 Stage-2 仍需独立评审者签署资格记录、冻结模型单价并出具预算批准文件。评分、性能对标和正式独立 CMS 验收状态仍为 `NOT_RUN`。
- 远端 CI 已执行。GitHub Actions 上 M0（ubuntu、macos、windows）与 M1–M3（ubuntu）全部通过；三个系统均为强制门禁。框架 API 和发布门禁仍待验证。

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
- 单独的变更语句覆盖率未计算。远端 M1 工作流已在 ubuntu 上通过；发布环境仍待验证。

## M2 证据

- 实现了 `scan`、`inspect`、`context`、`graph`、`impact`、`check` 和 `generate`。契约和运行命令见 [共享协议](../specs/02-protocols.md)与 [CLI 指南](../packages/cli/README.md)。
- 同一全栈样例的 Vue 和 Go 特性链接到 `listArticles`。JSON 图谱和有来源的上下文包通过 Schema。测试覆盖跨目录确定性、改动和删除、未知引用、依赖方向、公开入口及循环。
- Git 历史图谱只读取有限大小的普通文件。测试证明前端源码在目标提交删除后，仍能从基准图谱找到受影响测试。历史不可用和未索引变更会提示完整验证。
- `generate --check` 能检查版本漂移。生成器拒绝覆盖没有所有权标记的文件，并测试了重复生成的一致性。Go 生成支持 Linux 和 macOS 路径。远端 M2 工作流已在 ubuntu 上通过。
- Go 分析器通过 `go test -race -cover ./...` 和 `go vet ./...`。库和命令包分别覆盖 96.4% 和 95.7% 的 Go 语句。Staticcheck 和 govulncheck 均退出 0。
- 严格 TypeScript 检查和 Node 专项测试通过。CLI 与脚手架的合计分支覆盖率达到 86.09%。Node 报告按行、分支和函数统计。差异覆盖率尚未测量。
- 因 Go 处理 build tags 与 TypeScript 动态导入均存在静态分析边界，未知依赖保留为图谱证据，触发保守回退。并发输入改动可标记图谱过时，相关实时竞争未单独做集成测试。

从 M2 暂存树的独立导出目录重新安装冻结依赖并构建 Go 分析器。2 项协议、41 项 Core、27 项 CLI 测试均通过。该次导出的 CLI 和 Core 严格类型检查退出 0。此前 M1 浏览器回归 3 项再次通过。

## M3 证据

| 命令 | 退出码与结果 |
| --- | --- |
| `corepack pnpm --filter @orangecode/orangeview typecheck && corepack pnpm --filter @orangecode/orangeview coverage` | 退出 0。16 项测试通过；语句 97.11%、分支 92.4%、函数 100%、行 100%。 |
| `(cd go/orangeserve && GOWORK=off go test -race -cover ./...)` | 退出 0。语句覆盖率 97.3%。 |
| `(cd packages/create-ocf/templates/serve && GOWORK=off go test -race -tags=integration ./tests/integration/...)` | 退出 0。PostgreSQL 集成正常启动、验证并退出。 |
| `corepack pnpm --filter @orangecode/core typecheck && corepack pnpm --filter @orangecode/core test` | 退出 0。49 项测试通过。 |
| `corepack pnpm --filter @orangecode/cli typecheck && node --test packages/cli/tests/*.test.mjs` | 退出 0。45 项测试通过（含全栈 `dev` 首次请求就绪等待、异常退出联动停止、SIGINT 清理及先 Vite 后 `vue-tsc` 暂存构建）。 |
| `node --test contracts/tests/*.test.mjs` | 退出 0。3 项契约测试通过。 |
| `rm -rf examples/full/frontend/.ocf examples/full/frontend/dist && corepack pnpm --filter @orangecode/example-full-view check:api && corepack pnpm --filter @orangecode/example-full-view build && (cd examples/full/backend && GOWORK=off go test -race ./...)` | 退出 0。干净目录生产构建与后端竞态测试通过。 |
| `corepack pnpm exec playwright test --config examples/full/frontend/tests/playwright.config.ts` | 退出 0。Chromium `@a11y` 1 项通过。 |
| `node packages/cli/ocf.mjs init --stack full --dir .ocf/handoff-verify-2` 后在目标目录运行 `ocf verify --full --json` | 退出 0，状态 `pass`，17/17 项检查全部通过（证据路径：`.ocf/handoff-verify-2/.ocf/verify-summary.json` 与 `.ocf/handoff-verify-2/.ocf/verify/session-sOYLWq/`）。PostgreSQL 集成退出 0，`go tool covdata textfmt` 合并 `go-unit` 与 `go-integration` 后总语句覆盖率 92.9%（手写包 `cmd/server` 与 `internal/features/articles` 均达标 >=90%）。 |
| `corepack pnpm test:m1` | 退出 0。M1 浏览器回归 3 项通过。 |

M3 核查期间定位并修复的缺陷：
- `packages/cli/tests/ocf-native.test.mjs`：全栈测试固件改为绑定 `OCF_ADDR` 随机空闲端口，消除默认 8080 端口冲突与就绪探针超时。
- `packages/cli/native-command.ts`：前端 `ocf build` 先将 Vite 产物输出到 `.ocf/build-*` 临时目录（保证路由/客户端生成物在类型检查前就绪），待 `vue-tsc --noEmit` 通过后再原子发布到 `.ocf/dist/frontend`。
- `packages/create-ocf/templates/view/tsconfig.json`：补充 `skipLibCheck: true`，避免 `happy-dom@21.0.4` 第三方类型声明导致 `vue-tsc` 失败。
- `packages/core/src/verify.ts`：为 `serve.staticcheck` 与 `serve.dependencies` 单独解除 `GOFLAGS=-mod=readonly` 与 `GOPROXY=off`，修复 Go 1.27 版本化 `go run pkg@version` 的 deprecation 查询失败；应用编译与单测/集成保持 `GOPROXY=off` 与 `-mod=readonly`。

剩余风险与限制：
- 本地验证在 macOS arm64 完成；`.github/workflows/m3.yml` 随后在远端 ubuntu 通过（Chromium、Go race、staticcheck、govulncheck 与示例端到端）。
- 变更行差异覆盖率尚未单独计算。

### 当前工作区全栈复验

- 在 `.ocf/m3-current-Ss5qXGEB/app` 重新生成全栈应用。分析器构建、`ocf init --stack full`、前端冻结安装、`go mod download`、`ocf build --stack full` 和 `ocf verify --full --json` 均退出 0。命令和退出码见上级目录的 `*.command`、`*.exit`，17 项检查见 `verify.log`。
- PostgreSQL 集成退出 0。`app/.ocf/verify/session-Ulo5md/` 中的 `go-unit` 和 `go-integration` 均有原始计数及元数据。合并后的 `go.coverprofile` 总语句覆盖率为 92.9%，详情见 `go-cover-func.log`。

## v0.3 规范对齐与 M0 代码生成试跑

- 同步 `OrangeCodeFramework_Agent_Handoff_v0.3.zip` 的规范、契约与实验定义；记录 [ADR 0003](adr/0003-v03-alignment.md)。
- OpenAPI 3.1.1 代码生成试跑通过：`openapi-typescript@7.13.0`（76.3ms）与 `oapi-codegen@v2.8.0`（配合 `go mod tidy && go build ./...`）对 v0.3 `benchmark/cms.openapi.json` 均零报错生成并编译，保留 OpenAPI 3.1.1。
- 升级 `packages/core`、`go/analyzer`、模板与示例至 `feature.schema.json` v1.1 与 `diagnostic.schema.json` v1.1（含 `schemaVersion: "1.1"` 与受控 `category` 枚举）。
- `packages/orangeview` 新增 `defineRoute`、`useQueryOperation`、`useMutationOperation` 与 Vite/TS 分析器自动发现；`corepack pnpm --filter @orangecode/orangeview coverage` 37/37 通过。

### M3 变更行覆盖率实测

- `node scripts/changed-coverage.mjs --json` 结果为 `status: not_measured`，非通过。已映射的变更可执行行 295/295 = 100%，但只覆盖 `packages/orangeview` 的 6 个插桩文件（`src/index.ts` 仅再导出，0 条语句）。`packages/create-ocf/templates/view` 的既有报告早于其源码，被判为 stale 而未计入。
- 未测量的变更区域（不得推定通过）：benchmarks 51 个文件（变更行上界 7332）、packages/core 11 个（1226）、scripts 8 个（3282）、packages/cli 6 个（474）、examples 5 个（151）、packages/create-ocf 5 个（68），原因均为 `no_coverage_entry`。
- 退出码约定为 0 = 达标且无未测量缺口、1 = 低于阈值、2 = 存在未测量变更或不可测量，本次为 2。证据见 `.ocf/changed-cov-m3-mxjx5413/report.md` 与 `result.json`。真实 95% 变更行门禁仍未通过，M3 门禁记为未完成。

## M4 证据（等价 CMS 与 B/E 资格验收）

- 外部黑盒验收套件：`benchmarks/evaluator/cms-suite.mjs`（71 项 HTTP 验收检查，覆盖反枚举、CSRF、乐观锁并发写、400 非 422 校验、公开接口防泄露/HTML 转义、审计枚举与排序）；`node --test benchmarks/evaluator/cms-suite.test.mjs` 6/6 通过。
- **Arm B 历史基线（Vue 3 + Go `net/http` + PostgreSQL）**：`benchmarks/apps/arm-b/`。`go test -race ./...` 与 `go vet ./...` 通过；`vue-tsc --noEmit` 与 `vite build` 通过；真实 Docker PostgreSQL 17.12 上 `node scripts/bench.mjs qualify --arm B` 退出 0，**71/71 通过**（证据：`.ocf/bench/qualify-B.json`）。
- **Arm E（OrangeView + OrangeServe + OrangeCore + PostgreSQL）**：`benchmarks/apps/arm-e/`。`ocf check --json` 退出 0（0 错误）；`go test -race ./...` 与 `go vet ./...` 通过；`vue-tsc --noEmit` 与 `vite build` 通过；真实 Docker PostgreSQL 17.12 上 `node scripts/bench.mjs qualify --arm E` 退出 0，**71/71 通过**（证据：`.ocf/bench/qualify-E.json`）。
- 已知偏差：`go/analyzer` 禁止 `go.mod` 本地 `replace` 指向 `backend` 目录之外，因此 Arm E 暂以 `backend/lib/orangeserve` 逐字节副本保持模块边界并保留 `example.com/orangecode/orangeserve` 导入路径。

### M4 同条件复验

- B 使用 Gin `v1.12.0` 路由与原有 Go 处理器。两组前端锁定 Vue `3.5.42`。旧 B 组 `qualify-B.json` 只证明原 ServeMux 版本。E 组原先的 Vue `3.5.39` 与 OrangeView 类型冲突，构建退出 2，见 `.ocf/compose-E-MRfvKenS/evidence/frontend.stdout`。首次代理探测退出 52，见 `.ocf/compose-E-qRm7GWGK/evidence/ready.stderr`。现由 Compose 等待通过 nginx 的数据库就绪检查。
- 本地执行 `sh benchmarks/deploy/smoke.sh B .ocf/compose-ready-B-v6ZFWePC/evidence` 及 `sh benchmarks/deploy/smoke.sh E .ocf/compose-ready-E-Br9SebRC/evidence`，均退出 0。复跑需换新输出目录。每组 17 个步骤退出 0，含生产构建、PostgreSQL 17.12 迁移和填充、SPA 深链接、HTTP 71/71、文章创建至归档 10/10、后端重启后读取公开文章及清理。证据目录内 `*.argv`、`*.exit`、`qualification.stdout`、`workflow.stdout` 记录命令参数、退出码及逐项结果。仅限本地合成数据，未冻结独立验收快照。
- `corepack pnpm test:m0` 81/81、`corepack pnpm check:contracts` 退出 0，见 `.ocf/gin-gates-z9L8UHrx/{m0,contracts}.log`。

- `sh benchmarks/evaluator/cms-restart.sh B NEW_EVIDENCE_DIR` 和 `sh benchmarks/evaluator/cms-restart.sh E NEW_EVIDENCE_DIR` 均退出 0。两个全新 PostgreSQL 17.12 实例分别运行同一套 71 项 HTTP 检查，全部通过。给公开文章写入唯一标记后，两组后端均正常退出并重启，重启前后返回的文章一致。命令与退出码见 `.ocf/cms15-B-Dd8n4stz/evidence/` 与 `.ocf/cms15-E-jIUTy49v/evidence/`。两组 `npm run build` 退出 0。前端产物标记检查见 `.ocf/cms15-frontend-hHgHMOgA/`。
- 两组生产登录页均完成 390 px 视口、Tab 焦点及 axe 冒烟检查。axe 确认两组均无违规，B 有一条需人工核对的对比度项。证据见 `.ocf/cms-browser-7OY8CRP6/`。
- Arm E 新增管理员创建用户表单，并为移动端账号表格增加可键盘访问的横向滚动区域。`CMS_BROWSER_TEST=1 sh benchmarks/evaluator/cms-restart.sh ARM NEW_EVIDENCE_DIR` 对 B/E 均退出 0。两组各通过原有 71 项 HTTP 检查、9 项用户生命周期 API 检查及真实浏览器登录、创建和停用用户。390 px 用户管理页 axe 无违规或待人工核对项。Arm E 生产构建和架构检查退出 0。B/E 证据分别见 `.ocf/cms-final-ui-B-EVsbfYOQ/evidence/`、`.ocf/cms-final-ui-E-26EeYeAc/evidence/`。此条记录保留第一次浏览器复验的范围。
- 扩展复验修复两组“跳到正文”链接的焦点，以及 Arm E 审计表格的移动端溢出。B/E 的 `npm run build` 和 `CMS_BROWSER_TEST=1 sh benchmarks/evaluator/cms-restart.sh ARM NEW_EVIDENCE_DIR` 均退出 0。每组通过 71 项 HTTP、17 项用户生命周期检查及生产后端重启检查。每组 9 个页面状态的 axe 检查均无违规或待检查项，7 项 390 px 页面宽度检查通过。浏览器验证了错误登录后的恢复和跳到正文的键盘焦点。17 项检查包含唯一管理员无法停用自己、已停用管理员的会话被撤销、唯一管理员仍能操作。独立隐藏验收、完整端到端功能覆盖与合格快照冻结仍待完成。证据见 `.ocf/cms-a11y-B-bwc7iE92/evidence/` 和 `.ocf/cms-a11y-E-gZIkDuMr/evidence/`。

- 并发最后管理员保护在两组复现：两个活跃管理员同时停用对方时，修复前均返回 `200`。复现证据为 `.ocf/cms-admin-repro-B-nwKwVmZB/evidence/users.stdout` 和 `.ocf/cms-admin-repro-E-RRQCSDK6/evidence/users.stdout`。两组在停用事务取得同一 PostgreSQL 事务锁后才锁目标账号、统计并更新。修复后两组各返回一个 `200` 和一个 `409 LAST_ADMIN_FORBIDDEN`，HTTP 读回均确认只剩一个活跃管理员。两组 `go test -race ./...`、`go vet ./...`、`CMS_BROWSER_TEST=1 sh benchmarks/evaluator/cms-restart.sh ARM NEW_EVIDENCE_DIR` 及 Arm E `ocf check --json` 均退出 `0`。证据见 `.ocf/cms-admin-fixed-B-3h7lY7XD/` 与 `.ocf/cms-admin-fixed-E-YQ9i3Fyx/`。

- 对照组种子复验先记录到 B 有 4 个分类和 3 篇文章，E 有 3 个分类和 0 篇文章。E 补齐种子后，B/E 新库的逻辑快照用 `diff -u` 比较退出 `0`，均有 9 个用户、4 个分类和 3 篇文章。两组重复迁移、重复填充和快照 `cmp` 均退出 `0`。快照比较用户资料、类别、文章内容、作者、状态与时间，数据库内部 ID 和密码哈希不进入比较。现有行由幂等插入保留。E 的 HTTP、浏览器、重启、Go 竞态、vet 和架构检查均退出 `0`。证据见 `.ocf/cms-seed-before-B-xzPoKaNp/`、`.ocf/cms-seed-before-E-HZSzEuTu/` 与 `.ocf/cms-seed-verified-i6BXkBit/`。

- `CMS_BROWSER_TEST=1 sh benchmarks/evaluator/cms-restart.sh B .ocf/click-flow-B-yoneBXou/evidence` 和 `CMS_BROWSER_TEST=1 sh benchmarks/evaluator/cms-restart.sh E .ocf/click-flow-E-RDI9cGqN/evidence` 均退出 0。两组 `article-browser.checks.tsv` 各 6/6，通过点击、键盘重开、保存 v2、重读及提交审核 v3 锁定。B 长标题链接中心命中由 false 变为 true（`.ocf/link-B-jXPe7erX/evidence/article-link.json` 与复验目录同名文件）。E 修复新建保存后仍触发未保存提示。Chrome 148 仅用于本地测试。

- `CMS_BROWSER_TEST=1 sh benchmarks/evaluator/cms-restart.sh B .ocf/cat-B-HYZfooth/evidence` 与 `CMS_BROWSER_TEST=1 sh benchmarks/evaluator/cms-restart.sh E .ocf/cat-E-eJLJia5a/evidence` 均退出 0（2026-12-12，本机 macOS arm64，各组现启 Docker PostgreSQL 17.12）。每组 `cms-suite.mjs` 71/71（`status: pass`、`failed: 0`），`cms-users.mjs` 21 项检查 `status: pass`，`cms-categories.mjs` 退出 0；`article-browser.checks.tsv` 6/6（AB-01…AB-06）、`categories-browser.checks.tsv` 4/4（CB-01…CB-04）。9 个页面状态的 axe 结果均为 `violations: 0`、`incomplete: 0`，390 px 溢出 JSON 与页面快照均已落盘。写入公开文章唯一标记后停掉后端并重启，`persisted` 断言重启前后返回正文一致（B 标记 `b977f8e4-dbc6-42c0-91fa-ff6e5db88c88`，E 标记 `1494a530-be56-489f-89c7-24b0cb16320f`）。`go build -mod=readonly -trimpath` 两组均退出 0。命令参数与退出码逐项见各 `*.argv` 与 `*.exit`（`qualification`、`users`、`categories`、`browser`、`build`、`migrate`、`seed`、`mark`、`before-*`/`after-*`、`persisted`）。
- 限制：上述验收使用本地合成数据与本地浏览器通道，真实外部通道（独立隐藏验收环境、远端 CI 与外部评审）未核实；未完成 M4 正式门禁。

## M5 证据（本地 STDIO MCP 与工程指标）

- 实现 `ocf mcp [--allow-verify]`（`packages/core/src/mcp.ts`、`packages/cli/mcp-command.ts`）：STDIO JSON-RPC 2.0，暴露全部 9 个 v0.3 核心工具；默认只读并拒绝 `run_verification`（返回 `OCF-MCP-PERMISSION`），仅在显式 `--allow-verify` 时执行固定验证档位。
- 实现 `ocf metrics --json`（`packages/core/src/metrics.ts`、`packages/cli/metrics-command.ts`）：输出确定性图谱/清单/诊断指标，`providerTokenUsage` 恒为 `null`。
- 测试结果：`corepack pnpm --filter @orangecode/core test`（63/63 通过）、`node --test packages/cli/tests/*.test.mjs`（52/52 通过）、`corepack pnpm check:contracts`（3 Schema、2 样例、4 正例、8 负例、20 任务、22 OpenAPI 操作，退出 0）、`corepack pnpm test:m0`（35/35 通过）。
- **Stage-1 Pilot 已实测完成（18/18 独立会话运行，模型 `magpie/codex/gpt-6.2-sol` / `thinking: low`，总实测费用 $4.61，原始收据见 `.ocf/bench/pilot/traces/` 与 `.ocf/bench/pilot/summary.json`）**：
  - 全部 18 条记录均通过 `benchmark/run.schema.json` v1.1 Ajv2020 校验。
  - **汇总实测数据（每组 6 次运行）**：
    - Arm B：总费用 $1.294，中位耗时 469.0s，中位 token 654,689，清单变更 N/A；独立评估通过 2/6（T06 2/2 通过，T08/T15 契约路径差异）。
    - Arm E：总费用 $1.621，中位耗时 478.4s，中位 token 819,053，清单变更 0（T06）/ 1（T08）/ 3（T15）；其中 T06 中位耗时 191.8s 显著快于 Arm B（422.5s）。
    - Arm E-no-context：总费用 $1.689，中位耗时 411.6s，中位 token 786,442，清单变更 0（T06）/ 0（T08）/ 3（T15）。
  - **Pilot 检出的 3 项 Stage-2 前必修复问题（不篡改本次原始结果，保持诚实记录）**：
    1. `benchmarks/evaluator/pilot-hidden.mjs` 对 T06 发送了 `PATCH /api/v1/articles/{id}`，而冻结 OpenAPI 为 `PUT /api/v1/articles/{id}`（Arm E 严格遵循 OpenAPI 返回 404，Arm B 兼容了 PATCH）。
    2. T08 与 T15 需在任务提示中冻结明确的增量线格式契约（例如 T08 排程路由与触发端点、T15 是原地双字段兼容还是 `/api/v2` 路径版本），否则各 Agent 合法实现会与隐藏断言路径不一致。
    3. 隔离到 `/tmp` 的 Arm E 副本在 `go.mod` 中使用绝对路径 `replace` 指向主仓 `go/orangeserve`，触发 `go/analyzer` 越界拦截导致 `ocf check` 退出 2，增加了 Arm E 排查消耗。

### P1 试点复核

- T06 评估器使用冻结 OpenAPI 的 `PUT`。T08 和 T15 的三组提示使用同一份增量接口约定。隔离的 E 与 E-no-context 使用位于后端目录内的 OrangeServe 副本。
- `corepack pnpm test:m0` 退出 0，63 项通过。该命令包含评估器 17 项测试和试点运行器 9 项测试。运行器测试在两个 E 组的独立目录验证了 `ocf check --json` 退出 0。
- 使用 Sol 6.2 low 完成 18 次计划运行中的 11 次，模型回执合计 3.1038476 美元。`node .ocf/bench/p1-lWjTxX55/evaluate.mjs` 在独立 PostgreSQL 17.12 实例中执行评估，11 次功能评估和 v1.1 记录校验均退出 0。B 为 3/3，E 为 4/4，E-no-context 为 4/4。按任务计，T06 为 5/5，T08 为 2/2，T15 为 4/4。复核汇总、逐次退出码及源码快照见 `.ocf/bench/p1-lWjTxX55/`。首轮收据保存在 `.ocf/bench/pilot/`。
- 历史记录：当次 Fabric 会话的 `agents.budgetUsd` 累计上限为 10 美元，自动审查在启动阶段拒绝了其余 7 次，记录为未运行。这个上限只解释当次为何未启动，不是当前阻塞；当前阻塞是缺少代码注入的可信 provider（见下一条）。通过 `node scripts/pilot-runner.mjs list-matrix --json` 对照复核目录中的 `*.agent.json` 可列出缺失项。
- 按模型回执合计输入、输出及缓存读写，11 次均超过单次 100,000 token 上限。本轮通过提示声明该上限，缺少实时停止机制。全部 11 次未触及 100 次工具调用上限。P1 提供功能复核证据，Stage-1 预算与完整性门禁仍未通过。Stage-2 保持 `NOT_RUN`。

- `record-run` 依冻结上限将超限记录标为 `timeout` 或 `budget_exhausted`，保留原始评估明细。`executePilot(runId, drive)` 为获准的外部驱动提供实时预算控制。在模型调用前预留输入 token 并限制输出 token，在工具执行前计数，并在达到总时限时发出中止信号。模型适配器须提供完整请求的可信输入上界、可强制执行的输出上限及实际 token 回执。7 项离线预算测试及 `corepack pnpm test:m0` 退出 0，共 70 项通过。当前尚无真实模型适配器接入验证，历史收据与门禁状态保持原样。

- `scripts/pilot-live.mjs` 实现实时预算入口（`runLivePilot`、`validateProvider`；`node --test scripts/tests/pilot-live.test.mjs` 14/14 通过）：provider 只能由受信任宿主代码注入，凭证、端点和模型名都不从命令行、文件或环境变量读取。实测 `node scripts/pilot-live.mjs --run-id probe --out-dir .ocf/<新目录>` 打印 `pilot-live: No trusted provider configured; import runLivePilot and inject a code-owned provider` 并退出 `3`，且不创建输出目录（证据 `.ocf/merge-XOAIDeRd/live.log`）。这是当前 Stage-1/Stage-2 的真实阻塞：尚未接入可信 provider 适配器，因此没有新的付费运行。

- DeepSeek low 子代理实现了 `node scripts/pilot-offline.mjs --run-id pilot-B-T06-1 --json`。入口在临时工作区串联准备、冻结预算控制和 v1.1 记录校验。合成计数只写入冒烟摘要，实验格式记录保留 `not_run` 与空用量。22 项试点测试通过。当前项目的 Fabric 100 美元配置已通过三名子代理的实际启动验证。

- 试点运行器用量按组拆分（读取 `.ocf/bench/p1-lWjTxX55/agents-summary.json`，18 条记录中 11 条 `completed`、7 条无 `run`/`usage` 即未运行）：Arm B 3 次，输入 179,600、输出 26,704、缓存读 1,994,240、费用 $0.8257；Arm E 4 次，输入 236,373、输出 33,900、缓存读 3,176,448、费用 $1.1294；Arm E-no-context 4 次，输入 226,865、输出 37,089、缓存读 3,241,728、费用 $1.1488。合计 11 次 $3.1039，与已记录的 $3.1038476 一致。该拆分只反映 CLI 回执用量，真实预算门禁与 Stage-2 仍未通过。

### D1 完成：18 次 Pilot 全量重跑（DeepSeek V4.1 flash medium）

- 模型与预算：`group/deepseek-v4-1-flash`，thinking `medium`，授权上限 $100，实际回执合计 **$2.0206**。此前 Sol 6.2 low 的 11 次记录保留为历史证据，不与本轮混算。
- 结果：18/18 完成，**17 通过，1 失败**，基础设施错误 0，v1.1 记录校验 18/18 退出 0。按组：B 6/6，E 6/6，E-no-context 5/6。
- 唯一失败：`pilot-E-no-context-T08-1` 的 `publication` 检查返回 `NaN` 而非预期发布时刻，属该次实现未按契约返回可解析的 `scheduledAt`；同一任务其余 5 次通过，评估器未变。
- 用量（含缓存读写）：B 均值 3,920,029 token / 627 秒 / $0.5706；E 均值 4,607,363 token / 627 秒 / $0.7502；E-no-context 均值 4,267,071 token / 558 秒 / $0.6998。
- 完整性边界：18 次全部超过声明的 100,000 token 上限（按输入+输出+缓存读写合计），说明上限仍只靠提示声明，缺少 provider 侧实时中止。Stage-1 的预算与完整性门禁仍未通过，Stage-2 保持 `NOT_RUN`。
- 证据：`.ocf/bench/p1d-f4fza4ip/{summary.json,evaluate.log,*.agent.json,*.evaluation.json,*.trace.json}`；工作区与提示由 `.ocf/bench/p1c-q6dYYJKR/` 生成。

### D2 启动：独立验收工具链（本地预演）

- 新增 `benchmarks/evaluator/freeze.mjs`：从 git 提交冻结 arm-b/arm-e 应用源码、OrangeServe 副本、`packages/orangeview` 与 `packages/core`，逐文件 sha256、确定性排序。当前快照为 `benchmarks/snapshots/cms-8ba4ac76fb32/`（1.2 MB），旧快照 `cms-deb3e2afb373` 保持不动。
- 新增 `benchmarks/evaluator/independent.mjs`：校验 manifest 与归档哈希；在仓库外临时目录解包（仓库内路径、隐藏夹具可达、哈希不符均失败关闭）；启动 PostgreSQL 17.12，构建后端并执行 71 项 CMS 验收。`--scope full` 追加 CMS workflow、categories、users、audit-db 与前端生产构建；`--task T06|T08|T15` 可选追加隐藏任务。输出 `acceptance.json`，`formal` 恒为 `false`，`independentReview` 恒为 `not_performed`。
- 实跑：backend scope 下 B 与 E 各 `71/71`（`.ocf/d2-accept-keaJd7k1/`）；full scope 下 B 与 E 均 `status=pass`（`.ocf/d2-freeze2-bc645fd9b08b/arm-{B,E}/acceptance.json`）。
- 快照新增 `dependencyProvenance`：记录根 `pnpm-lock.yaml` 哈希、`packageManager` 版本与各链接模块的依赖声明；验收时校验宿主 lock 与声明未漂移、所需 `node_modules` 存在，不一致即失败关闭。历史快照 `cms-fc22abda2388` 的 full scope 两臂各 116 项通过，provenance `verified`（`.ocf/d2/cms-fc22abda2388/`）。旧快照保留，缺 provenance 时记 `not_recorded` 而非伪造通过。
- 新增 `--scope browser`：在隔离实例上构建前端、随机端口预览并代理 API，用 Playwright Chromium 执行登录、仪表盘、文章提交、分类增删改、用户创建停用与审计 7 条流程。焦点修复快照 `cms-d8508ff50c33` 上 B 与 E 均 `status=pass`，各 152 项通过（浏览器 7/7、a11y 22/22 部分检查），证据 `.ocf/d2-a11y-final-xczWkBGd/`。
- a11y 首次预演在 B/E 均发现“无效提交后焦点未转移”，两臂已补 `focusFirstInvalid` 并在错误区加 `tabindex="-1"`/`role="alert"`；修复后重新冻结并复跑通过。当时 `a11y` 标记 `partial:true`、`axes:"not_installed"`。后续 `cms-50628edc7ac3` 已启用 axe-core 4.14.1，两臂各通过 28 项自动检查，仍有人工审核项。收据见 `.ocf/d2-axe-5rOwYXuc/arm-{B,E}/acceptance.json`。
- browser scope 后续补记：在 `cms-8ba4ac76fb32` 上复跑，两臂均 `status=pass`、汇总 passed 各 123（`.ocf/d2-browser2-iAY4OP4Y/arm-{B,E}/acceptance.json`）；`cms-users` 并发停用竞态的 `unverified` 观测数随运行变化。历史快照 `cms-fc22abda2388` 目前只跑过 full scope，没有 browser scope 收据（逐目录检索全部 `acceptance.json`，源提交 `fc22abda2388` 的两份均为 `scope: "full"`）。旧快照的 123/125 与 123/123 记录均保留。
- 限制：full scope 的前端构建复用宿主已安装的 `node_modules` 与 `packages/*` 依赖，快照冻结的是源码而非依赖；宿主缺依赖时该项失败关闭。这是同作者预演，不能充当正式独立签核。

### D3 启动：Stage-2 计划与门禁

- 新增 `benchmarks/analysis/stage2-plan.mjs`：按真实 D2 manifest 校验归档哈希与 `manifestSha256`，生成确定性 102-cell 计划（E1 6、E2 72、E3 24），固定种子随机化，上限 12,600,000 token / 11,400 次工具调用 / 216,000 秒。未冻结单价时不编造金额。
- 新增 `benchmarks/analysis/stage2-run.mjs`：四道门禁（D2 manifest、独立资格记录、预算批准、provider 冻结 + 宿主注入 provider）。`benchmarks/analysis/stage2-records.mjs` 把后三道从“文件存在”升级为字段校验：资格记录须 `formal:true`、`independentReview.signed:true`、覆盖 B/E 并引用 D2 哈希；预算批准须匹配 planId 与金额上限；provider 记录须固定模型且给出显式单价，缺价即拒绝。
- 实跑 `--dry-run`：仅 manifest 通过，其余 3 道拒绝并逐条给出修复与复现命令，退出 3，不加载 provider、不产生付费调用。
- 新增 `scripts/pilot-provider-adapter.mjs`：把实时 token/工具/时限强制做成可注入的 provider 适配器，含输入预检、输出上限、工具调用计数与中止；仅本地假服务测试，尚未接入真实端点，因此 D1 的 token 上限仍只靠提示声明。
- 新增 `benchmarks/analysis/stage2-e1.mjs`：E1 绿地任务的 prepare/accept 脚手架。prepare 对 T01–T04 生成 fresh workspace 并输出确定性哈希（两次一致）；accept 构建并启动隔离后端、执行公开与隐藏验收，隐藏用例缺失时明确记 `not_covered`，全程拒绝模型调用。实跑 T01：公开 CMS 检查因 starter 不是完整 CMS 而失败，`not_covered` 记录隐藏用例仅覆盖 T06/T08/T15；这是脚手架的真实结果，不是通过。
- 新增 `benchmarks/analysis/stage2-e2.mjs`：E2 维护任务的 prepare/accept/evolve 脚手架，输出必须落在仓库外。实跑：T05 prepare 两臂一致、T05 accept 公开 CMS-05/06 12/12 通过但无隐藏断言；T06 注入后两臂均观察到缺陷；T09/T13 初次仅跑公开套件时为 `not_covered`，后续浏览器和数据库对照均检出注入缺陷；T10 两臂均观察到 `CMS-04.06/07` 与 `CMS-14.08` 失败；T14 锚点因焦点修复漂移后已重新对齐，并新增浏览器见证：注入后两臂均可观察到标签关联缺失、未注入基线通过；隐藏评测仍无 T14 断言，故 hidden 记 `not_covered`，观察结论由 browser witness 提供。证据 `.ocf/e2e3-final-db421dc9/`、`.ocf/e2-runtime-final-b8dc78f0/`、`.ocf/e2-t14-6eUuvtqo/`。
- 新增回归测试：每个 fault 锚点在当前两臂源码中必须恰好匹配一次，防止再次静默失效。
- 新增 `benchmarks/evaluator/independent.mjs verify`：不启动数据库即可校验 manifest 自哈希、归档 sha256/bytes、路径逃逸与依赖来源。实跑：`cms-fc22abda2388` 与旧快照均 `status=pass`；旧快照 provenance 记 `not_recorded`。
- 新增 `benchmarks/analysis/pilot-report.mjs`：把 18 次 Pilot 记录汇总为确定性 `report.json` 与 `report.md`（按 arm/task 的通过率、费用、token 与墙钟分位、失败清单）。实跑：18 次 17 通过、$2.020565，token p50 4,525,884 / p95 7,670,622，18 次均超声明 token 上限；缓存输入 token 在证据中缺失，报告写 `null`，不用 0 代替。报告只作描述性统计。
- 新增 `benchmarks/analysis/stage2-e3.mjs`：E3 消融脚手架，24 cell（T06/T08/T13/T15 × 3 reps × E/E-no-context），固定种子、路径仓库外。实跑：plan 生成 24 cell；两臂 prepare 差异哈希生效；accept 覆盖 T06/T08/T15 两臂（T08 在未实施基线上 `fail`，属预期；T13/T15 记 `not_covered`）。E1 T02–T04 accept 均为 `fail`（starter 非完整 CMS），隐藏 `not_covered`。证据 `.ocf/e1e3-runtime-final-9b4face5/`。消融只能由工作区入口与记录策略强制，宿主直接调用仓库 CLI 仍可绕过，属工具层固有边界。
- 新增 `benchmarks/analysis/stage2-qualify.mjs`：从 B/E acceptance 与 D2 manifest 生成未签署资格 draft（`formal:false`、`signed:false`、`reviewer:null`），并校验签署记录与 draft 哈希一致。实跑：draft 覆盖 B/E，验证未签署 draft 被拒（7 项原因，退出 3）。工具不写 `signed:true`，签名非密码学签名，评审者身份仍需人工核实。
- `stage2-run.mjs` 新增 `execute`：四道门禁全部通过后才动态加载 provider 并执行单个 cell，写 `receipt.json`；`--dry-run` 只校验门禁与 cell。实跑：`--dry-run` 4/4 门禁通过且未加载 provider；不存在的 cell 退出 3。限制：`runLivePilot` 目前只接受冻结 pilot 矩阵的 runId，非该矩阵的 Stage-2 cell 会在 receipt 中如实失败，不回退或跳过。
- 新增 axe 扫描：6 个关键页面执行 axe-core 4.14.1，serious/critical 违规即失败；自检页确认可检出 `button-name` 等违规，0 违规不是静默失效。两臂 browser scope 各 28 项 a11y 通过，仍标 `partial:true` 并列出 6 类未覆盖项。
- 测试：`corepack pnpm test:m0` 570/570。
- 仍未具备：外部独立评审签署、模型/单价冻结记录、预算批准文件、宿主注入的 provider 模块。缺一项即拒绝进入 Stage-2。字段结构模板见 `docs/templates/`（未签署，不可作为门禁输入），阻塞编号见文末「本轮补记」Q1–Q4。

## M6 证据（基准脚手架、真实运行时负载与离线报告）

- 实现 `scripts/bench.mjs` 及根 `package.json` 脚本（`bench:prepare` / `bench:qualify` / `bench:pilot` / `bench:run` / `bench:runtime` / `bench:report`）与 18 项测试（`node --test scripts/tests/bench.test.mjs` 全部通过）。
- **真实运行时负载实测（Docker PostgreSQL 17.12）**：
  - 5 秒 16 并发闭环压测：Arm B（`.ocf/bench/runtime-B.json`）13,049.55 req/s、错误率 0%、p50 1.114ms / p95 2.943ms / p99 7.007ms；Arm E（`.ocf/bench/runtime-E.json`）14,463.61 req/s、错误率 0%、p50 0.753ms / p95 2.919ms / p99 5.100ms。
  - **5 轮开环固定到达率压测（50 / 100 / 200 req/s × 5 轮，工具 `node-open-loop-http`，单轮采样 2s / 预热 1s）**：
    - Arm B：`.ocf/bench/runtime-openloop-B.json` — 3,498/3,500 请求，错误率 0.057%，p50 4.548ms / p95 47.770ms / p99 181.515ms（通过 <1% 门禁）。
    - Arm E：`.ocf/bench/runtime-openloop-E.json` — 3,500/3,500 请求，错误率 0%，p50 2.791ms / p95 10.353ms / p99 23.541ms（通过 <1% 门禁）。
- `sh benchmarks/analysis/runtime-smoke.sh NEW_EVIDENCE_DIR` 退出 `0`。B/E 各载入 10,000 篇文章、100 个用户和 100 个分类，文章数据摘要一致。文章状态为 30% 公开、30% 待审、20% 草稿及 20% 归档。每组分别在只读与混合模式下完成 20 次请求，均为 0 错误。混合模式的 2 个新草稿已由 PostgreSQL 读回。该次测试按每秒 20 次、采样 1 秒执行。`corepack pnpm test:m0` 77 项通过，其中包含 HTTP `200` 但内容不符的负载断言与契约临时目录竞态修复。证据见 `.ocf/runtime-real-g1ov3Vnk/evidence/`。
- **D1 技术清理已完成**：`packages/core/src/generate.ts` 已同步支持 `routes.ts`（`defineRoute`）自动发现；`go/analyzer/workspace.go` 已允许仓库边界内的安全本地 `replace`，Arm E 已移除 `backend/lib/orangeserve` 副本并直接指向 `../../../../go/orangeserve`（`corepack pnpm test:m0` 50/50 通过，Core 64/64 通过）。
- 运行时报告逐份列出收据、观测值与协议偏差。开环与闭环收据混合时，正式运行时对照维持 `NOT_RUN`。此场景的 CLI 回归已纳入 `corepack pnpm test:m0`。
- 离线汇总命令 `node scripts/bench.mjs report --input-dir .ocf/bench --output .ocf/bench/current-report.md --json` 退出 0。报告读取 10 份收据，其中有 4 份运行时收据。`experimentStatus: "NOT_RUN"`，`claimsComparativeAdvantage: false`。证据见 `.ocf/bench/current-report.md`。
- **阻塞项**：
  1. P1 已有部分付费运行，Stage-1 门禁未通过。全量实验（E1/E2/E3/Sequential）为 `NOT_RUN`；复现入口：`node scripts/bench.mjs pilot --dry-run --json` 与 `node scripts/bench.mjs run --dry-run --json`（实测未授权运行会以退出码 3 拒绝）。
  2. 独立隐藏评估环境与正式 k6 5 次重复压测尚未安排。

### 前端导航门禁实测（未通过）

- `frontend-run.sh` 生成的 `.ocf/nav-9a3f7b21/` 中，两臂 20 个步骤的 `*.exit` 全为 `0`，`flow-check.json` 均为 `pass`；`navigate` 与 `size` 收据各自为 `partial`，合并后覆盖 02-experiment §6 的前端指标，收据 `experimentStatus: "measured"`。`frontend-run.sh` 现在拒绝复用已存在的证据目录（8 类拒绝路径均退出 `2`，`.ocf/frontend-run-guard-72156967/report.txt` 全部 PASS），中断残留不会混入新收据。
- `node benchmarks/analysis/frontend-measure.mjs compare --baseline .ocf/nav-9a3f7b21/arm-b/navigate.json,.ocf/nav-9a3f7b21/arm-b/size.json --treatment .ocf/nav-9a3f7b21/arm-e/navigate.json,.ocf/nav-9a3f7b21/arm-e/size.json` 退出 `1`（本次复跑同样退出 `1`）。可比性 5 项全部 `ok`。初始 JS gzip 为 B 75,764 B / E 77,566 B，+2.38%（限 15%，`pass`）；脚本化导航冷启动 p95 为 B 395 ms / E 656 ms，+66.08%（限 10%，`fail`）。这是一次真实门禁失败，不作为 OrangeView 优势证据。收据见 `.ocf/nav-comparison-9a3f7b21/compare.json` 与 `compare-human.stdout`。

### 前端导航两次复跑（通过，但不撤销首次超限记录）

- `sh benchmarks/analysis/frontend-run.sh NEW_EVIDENCE_DIR` 两次，证据目录为 `.ocf/nav-trace-9da934cd/` 与 `.ocf/nav-trace-4b7e1d92/`。两次两臂各 20 个步骤的 `*.exit` 全为 `0`，`flow-check.json` 均为 `pass`，`navigate` 与 `size` 各自 `partial`，`experimentStatus: "measured"`。
- 两次 `frontend-measure.mjs compare` 均退出 `0`。初始 JS gzip 两次都是 B 75,764 B / E 77,566 B，+2.38%（限 15%，`pass`）；脚本化导航冷启动 p95 第一次 B 376 ms / E 269 ms（-28.46%，`pass`），第二次 B 368 ms / E 284 ms（-22.83%，`pass`）。可比性检查两次均 5/5 `ok`。收据见两个目录的 `receipt.json`，对比输出见 `.ocf/merge-XOAIDeRd/nav-trace-9da934cd.log` 与 `.ocf/merge-XOAIDeRd/nav-trace-4b7e1d92.log`。
- 首次超限的 `.ocf/nav-9a3f7b21/` 记录（E 656 ms、+66.08%、`fail`）保留未删除，也不因后两次通过而改写。三次结果并列，均为同机本地样本，不构成 OrangeView 优势证据，正式导航门禁仍记为未通过。
- 限制：逐样本诊断只覆盖 URL 变更后的观测窗口，晚于 URL 变更才到达的响应不会被记入（第一次冷态 E 的 `detailApiSeenCount` 为 `0`、热态 B 为 `1`），因此 `0` 不能推断该请求没有发生。两次采集均未测 INP，只测 TTFB、LCP、load、脚本化导航、堆与初始资源体积。

### 导航诊断窗口修复后的采集（首次超限仍保留）

- 修复逐样本诊断的观测窗口后，`sh benchmarks/analysis/frontend-run.sh .ocf/window-frontend-nav-2026-12-12T0919` 的采集完成：两臂各 20 个步骤的 `*.exit` 全为 `0`，`flow-check.json` 均为 `pass`（含 `detailApiStatus200`、`detailApiSlugMatchesClickedLink`），`navigate` 与 `size` 各自 `partial`。
- 两臂冷态 10 次加温态 10 次的 `detailApiSeenCount` 全部为 `10`，即每组 20 次详情请求全部命中并被记入；上一节记录的冷态 `0`、热态 `1` 缺口在该窗口下未再出现。
- `frontend-measure.mjs compare` 退出 `0`：初始 JS gzip 仍为 B 75,764 B / E 77,566 B，+2.38%（限 15%，`pass`）；脚本化导航冷启动 p95 为 B 329 ms / E 238 ms，-27.66%（限 10%，`pass`）；可比性检查 5/5 `ok`。汇总见 `.ocf/merge-XOAIDeRd/window.log`，逐项见证据目录的 `compare.json` 与 `compare.txt`。
- 历史首次超限记录 `.ocf/nav-9a3f7b21/`（E 656 ms、+66.08%、`fail`）及其观测窗口限制说明均保留未改写；正式导航门禁仍记为未通过，本次仍为同机本地样本，不构成 OrangeView 优势证据。

### 正式运行时 campaign 资格判定（not-formal）

- 复现命令为 `sh .ocf/campaign-env-FrSNww/campaign.sh .ocf/campaign-env-FrSNww NEW_OUT_DIR`。该脚本固定传入 `--warmup-sec 0 --sample-sec 1 --cooldown-sec 0 --repeats 1 --rates 20`，且只写新输出目录：`NEW_OUT_DIR` 必须是未使用过的目录，不可沿用旧路径 `.ocf/campaign-env-FrSNww/run1`，每次复跑另建目录，脚本把日志和退出码写到证据目录的 `campaign.<new-dir-basename>.log` 与同名 `.exit`。直接调用 `node benchmarks/analysis/runtime-campaign.mjs run` 并省略上述参数会与本节收据不符，不作为复现命令。实测该命令产出 `.ocf/campaign-env-FrSNww/run1`：4/4 单元通过（B/E × seeded-read/seeded-mixed，20 req/s、采样 1 s、预热 0、冷却 0、1 次重复），退出 `0`；`summary.json` 仍记录 `formal: false`、`label: "not-formal"`。阻塞项为协议相对 `plan.json#runtime` 被缩短（`ratesPerSecond`、`warmupSec`、`sampleSec`、`cooldownSec`、`repeats`），以及本次资格目录中 B/E 都没有通过的独立资格收据（`no qualification-receipt for this arm`）。历史上 `.ocf/bench/qualify-B.json`、`.ocf/bench/qualify-E.json` 的 71/71 通过保留为历史证据，但不构成本次 campaign 的正式资格。逐单元收据、日志与复现命令见 `.ocf/campaign-env-FrSNww/run1/summary.json`、`run1/receipts/`、`campaign.run1.log`。

## M7 证据（发布候选工件与文档）

- Linux amd64 模拟诊断（子代理报告，`/Users/breestealth/.ocf-amd64-repro/run3.log`、`runE.log`、`runF.log`）记录正常配额下 OrangeView 38/38，0.4 CPU 下 5 项超时。放宽超时的诊断进程退出 137，不计通过。原生 amd64 `corepack pnpm --filter @orangecode/orangeview coverage` 仍未验证，未更改门禁。

- 新增迁移与逃生舱指南 [docs/migration.md](migration.md)（OV-10 移除 OrangeView 与 OrangeServe 迁回原生 `net/http`）及发布核查清单 [docs/release-checklist.md](release-checklist.md)。
- 本地打包验证：`pnpm pack` 生成 `.ocf/packs/orangecode-core-0.1.0.tgz`、`.ocf/packs/orangecode-orangeview-0.1.0.tgz`、`.ocf/packs/orangecode-cli-0.1.0.tgz`。
- **RC-02 隔离安装复验失败**。四个本地包打包成功，临时消费者目录运行 `npm install --offline --ignore-scripts ../*.tgz` 退出 0。执行 `./node_modules/.bin/ocf init --stack view --dir app` 退出 1。Node 24 拒绝在 `node_modules` 内直接运行 CLI 的 `main.ts`，报 `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`。证据见 `.ocf/rc02-4qv1zssS/`。
- **CLI 隔离安装复验通过**。`node scripts/pack-cli.mjs DESTINATION` 以 TypeScript 编译 CLI 私有工件，并包含脚手架模板、契约与当前平台的 Go 分析器。安装后运行 `ocf init --stack full`、`scan --json`、`check --json`、`build --stack full` 和 `verify --full --json` 均退出 0。全量验证 17 项通过。实际命令、退出码和日志见 `.ocf/rc02-compiled-C13oLKkF/`。使用 `node scripts/pack-cli.mjs DESTINATION --frameworks` 另行生成 Core 和 OrangeView 工件。在独立 Vue 应用中离线安装这两个包，Node 导入、Vite 生产构建、`vue-tsc --noEmit` 和路由注册表产物检查均退出 0。证据见 `.ocf/rc02-framework-EO3HIXpn/`。本地工件验证环境为 macOS arm64。
- `corepack pnpm audit --prod --json` 首次退出 `1`，报告完整示例所用 `@vue/server-renderer` 的一条高危公告。将 OrangeView 开发依赖、完整示例和生成模板中的 Vue 固定为 `3.5.42` 后，冻结安装和审计均退出 `0`，审计计数为 0。OrangeView 覆盖率命令、完整示例生产构建和新生成全栈应用 `ocf verify --full --json` 均退出 `0`，全栈通过 17/17 项。`govulncheck@v1.10.0` 在 `go/orangeserve` 和 `go/analyzer` 均退出 `0`。证据见 `.ocf/rc-vue-21dvQdw4/` 和 `.ocf/rc-audits-Ys3MnB0c/`。B/E 实验应用依赖保持原锁文件。
- `corepack pnpm test:m1` 退出 `0`，Chromium 通过 3 项。`corepack pnpm exec playwright test --config examples/full/frontend/tests/playwright.config.ts` 退出 `0`，Chromium 通过 1 项。证据见 `.ocf/rc-browser-7JX18wge/`。
- 本地 Linux amd64 容器使用 Node `24.14.1` 与 Go `1.27.4`。干净源复制目录的冻结依赖安装与契约检查均退出 `0`。首次编译 Go analyzer 时 Go 工具崩溃，退出 `2`；将并行度限制为 2 并关闭 Go 模块索引后重试，仍退出 `2`。证据见 `.ocf/rc-linux-wltQ1VNm/analyzer.log` 与 `.ocf/rc-linux-retry-oysDSsKx/analyzer.log`。拆开运行 Node 检查后，OrangeView 与 CLI 类型检查、完整示例生产构建均退出 `0`。OrangeView 覆盖率命令退出 `1`，其中两个 Vite 测试达到 5 秒超时，另一个测试的断言也失败。证据见 `.ocf/rc-linux-node-cq5K0lkS/`。
- 本地 Linux arm64 使用只读 Go 模块代理缓存后，Go `1.27.4` 编译 analyzer、OrangeView 类型与覆盖率检查、CLI 类型检查、完整示例生产构建均退出 `0`。M0 的两个 CMS 隔离测试因工具链低于 Arm E 的 `go 1.27.5` 而失败。已将 `.go-version` 升至 `1.27.5` 并在 CI 的 M0 检查前预取 Arm E 模块。直接复现见 `.ocf/rc-linux-go1275-0XXbcRPM/go1274-reproduction.log`。改用 Go `1.27.5` 后，同一 Linux arm64 样本的 CMS 模块预取、analyzer 编译、M0 70 项、M3 报告契约测试、完整示例生产构建、三包打包与独立安装、`ocf init --stack full` 和 `ocf check --json` 均退出 `0`。命令与退出码见 `.ocf/rc-linux-go1275-0XXbcRPM/`。
- 发布前只读核查记录见 `.ocf/rc-review-1797049749-3903/`（命令原文 `commands.log`，结论与限定条件见 `README.md`）。RC-03 未关闭：`github.com/gin-gonic/gin v1.12.0` 本地 `go.sum` 与 sum.golang.org 一致，但 45 个传递模块中有 13 个第三方模块在本地模块缓存无许可证正文。RC-04 保持 `UNVERIFIED`：npm `@orangecode/{core,cli,orangeview}` 均返回 404，而 `/-/org/orangecode/package` 返回 200 并列出他方包名（对照随机作用域返回 404）；GitHub `orangecode` 与 `orangecms` 用户名均返回 200、组织均 404；Go `example.com` 占位模块路径返回 404。注册表不返回所有者身份，归属不能由本次核查证明。
- **RC-03 增量（13/13 正文已采集，RC-03 整体仍未 `PASS`）**：在 `GOWORK=off GOFLAGS=-mod=readonly` 下把 `GOPATH`/`GOMODCACHE`/`GOCACHE` 重定向到 `.ocf/rc-licenses-b56qih9x/`，不改全局 `go env`，也不改 `go.mod`/`go.sum`（前后 sha256 相同，`diff` 退出 `0`）。13 个模块 `go mod download -json` 全部退出 `0`，`h1:` 与 sum.golang.org `lookup` 正文 13/13 `MATCH`。许可证分布为 Apache-2.0 5、BSD-3-Clause 4、MIT 4，无 GPL/LGPL/AGPL。13/13 在 `benchmarks/apps/arm-b/backend/go.sum` 只有 `.../go.mod h1:` 行，且不在 `go list -deps ./...` 的 25 个构建模块内，可认定该基准臂构建不编译其源码；第三方通知是否列出及列出粒度仍由负责人判定。复现：`sh .ocf/rc-licenses-b56qih9x/verify.sh`、`verify2.sh`、`verify3.sh`（均退出 `0`；需先重跑 `verify.sh` 恢复约 253 MB 缓存）。证据见 `.ocf/rc-licenses-b56qih9x/{README.md,licenses.md,license-inventory.md,license-summary.txt,commands.log}`。
- 该次核查中 `git diff --check`（全工作区）退出 0；因 `docs/release-checklist.md` 当前未被 Git 跟踪，对其单独执行 `git diff --check` 属空验证，已改用行级 `awk` 检查（0 行尾空白、0 CRLF）。真实发布通道、命名空间归属与商标均未核实。

- **阻塞项**：npm `@orangecode/*` 与 Go 模块命名空间归属仍未在线核验，且现有证据显示 `@orangecode` 作用域与 GitHub 同名用户名已被他人占用。正式发布、远端推送与打包发布待项目负责人审批；M7 正式门禁未完成。

## 合并复核补记（审计读回与变更行覆盖率）

- `CMS_BROWSER_TEST=1 sh benchmarks/evaluator/cms-restart.sh B .ocf/audit-read-B-4WEU4KxV/evidence` 与其 E 对应命令（证据目录 `.ocf/audit-read-E-tHa16WWy/evidence`）退出 `0`。两轮各 23 个步骤收据 `*.exit` 全为 `0`；`qualification` 71/71（`status: pass`、`failed: 0`）；`audit-db` 各 6/6（AUDIT-DB.01…AUDIT-DB.06 全 `pass`，退出 `0`）；`article-browser.checks.tsv` 各 6/6（AB-01…AB-06）。覆盖迁移重复、填充幂等、快照前后比较、公开文章唯一标记与后端重启后读回。包装脚本自身的单一退出码未单独落盘，退出 `0` 由上列步骤收据推出。命令参数、退出码与输出见两个 `evidence/` 目录内的 `*.argv`、`*.exit`、`*.stdout`。
- `node scripts/changed-coverage.mjs` 在 `.ocf/merge-XOAIDeRd/changed.log` 记录 `status: not_measured`，按脚本约定以退出码 `2` 结束（该次只落盘日志，未单独保存退出码文件）。已映射的可执行行 1653/1989 = 83.11%，低于 95% 阈值，不等于通过；未被任何报告覆盖的变更文件仍逐条以 `no_coverage_entry` 列出。
- 该百分比是 V8 block-range 覆盖经行裁剪后的行投影（`scripts/node-coverage.mjs` 的 `COVERAGE_SOURCE: 'v8-block-range'`，`statementMap` 条目是 V8 区间而非 Istanbul 插桩语句），因此只能算行覆盖，不能算语句覆盖率。

### 覆盖率投影修正后的重算（83.11% 已被取代，仍 not_measured）

- `scripts/node-coverage.mjs` 改为按进程报告先做 V8 行投影再合并后，对同一批原始 `NODE_V8_COVERAGE` 重算：`.ocf/v8-fixed-w8kv3p0q/changed.log` 记录 `1812/1989 lines = 91.10%`（日志写作 91.1%），仍为 `status: not_measured`，退出码 `2`（`changed.exit` 记 `changed-coverage exit=2`；该目录 `node --test` 退出 `0`）。
- 上一段的 83.11%（1653/1989）由旧合并顺序产生，已被本次 91.10% 取代；旧日志 `.ocf/merge-XOAIDeRd/changed.log` 及原数字保留未改写。相对旧报告新增覆盖 347 行、无丢失行，逐行对比见 `.ocf/v8-fixed-w8kv3p0q/compare-vs-old.json`。91.10% 仍低于 95% 阈值，且未被报告覆盖的变更文件仍逐条列为 `no_coverage_entry`，不等于通过。
- 同一轮合并复核：`corepack pnpm test:m0` 退出 `0`，211/211 通过、0 失败（`.ocf/final-merge-misL99ei/{m0.log,m0.exit}`）；`corepack pnpm check:contracts` 退出 `0`，校验 3 个 JSON Schema、2 个特性样例、4 个正例、8 个负例、20 个任务及 22 个 OpenAPI 操作的类型生成（同目录 `contracts.log`、`contracts.exit`）。

### 本轮本地复核（正式验收未完成）

| 项目 | 结果与证据 |
| --- | --- |
| B/E 仪表盘 | `.ocf/sol-dashboard-B-m0oUXaOU/` 和 `.ocf/sol-dashboard-E-hZzWeYuq/` 的 `run.exit` 和浏览器步骤均为 `0`，独立资格检查各 71/71。两臂仪表盘快照均为草稿 5、审核中 1、已发布 6。各自 `evidence/admin-dashboard-axe.json` 记录 0 项违规，`admin-dashboard.overflow.json` 记录 390 px 视口与 390 px 内容宽度。 |
| INP 采集 | `.ocf/sol-inp-SGXkMieY/` 采集退出 `0`，INP 比较为 `incomplete`，退出 `3`。B 冷/热有效样本为 5/7，E 为 3/6，每组要求 10 个。详见该目录 `compare.log` 与 `nav/arm-{b,e}/navigate.json`。 |
| 前端两项比较 | `.ocf/sol-verify-iTuCRCnD/compare.log` 读取同一批导航与体积收据，比较退出 `0`，五项可比性检查通过。初始 JS gzip 为 B 75,764 B / E 77,625 B（+2.46%，限 15%），脚本化导航冷态 p95 为 B 318 ms / E 238 ms（−25.16%，限 10%）。该比较的样本检查以两臂冷/热各 10 次运行计，INP 仍不完整，历史首次超限仍有效。 |
| 变更行覆盖率 | `.ocf/sol-combined-GFSKBJVw/` 中 CLI（10 个测试文件）和 M0（21 个测试文件）采集成功，`run.exit` 为 `0`。合并报告共 352 份 V8 报告、29 个文件。扩围后的中间结果为已映射变更可执行行 10,061/11,647（86.38%），低于 95% 阈值，另有 57 个变更文件标为 `no_coverage_entry`。`changed.log` 为 `not_measured`，`changed.exit` 为 `2`，本项未通过。旧结果分母不同，历史记录保留。 |

`pilot-provider` 提供单轮文本和显式启用的多轮工作区两种适配器。按固定模型调用 OpenAI Responses 的输入 token 预检与生成接口，并经 `pilot-live` 执行预算限制、用量回执校验和超时中止。`pilot-workspace` 依赖宿主注入传输，在预备的隔离目录内受限地列目录、读取和精确替换源文件，工具操作计入预算，最多 32 轮，无命令执行动作。读取的合格源码可以进入后续请求。真实调用需要宿主注入内存 API key，并获得端点与模型访问、任务内容（工作区模式还包括合格源码）外发和费用授权。本轮仅有本地模拟传输测试，无真实模型授权通道，也无真实模型调用收据。`.ocf/sol-verify-iTuCRCnD/provider.log` 记录早期模拟测试 7/7，扩围后的 CLI/M0 采集清单见 `.ocf/sol-combined-GFSKBJVw/runs.json`，其中包含当前 provider 与 workspace 测试文件。

### 合并验收复核（本地证据）

| 项目 | 结果与证据 |
| --- | --- |
| M0 与浏览器覆盖率回归 | `corepack pnpm test:m0` 通过 261/261，`corepack pnpm test:browser-coverage` 通过 5/5，均退出 0。M0 覆盖率采集覆盖 24 个测试文件，退出 0，原生 LCOV 行交叉核对为 9491/10805（87.84%）。收据见 `.ocf/sol-gates-1uhIEbTO/`。 |
| B/E CMS 运行与浏览器验收 | 两臂各自 `run.exit` 和 24 个步骤退出码均为 0。资格检查各 71/71，审计数据库检查各 6/6，文章浏览器检查各 6/6，分类 API 和浏览器检查各 8/8、4/4，用户 API 检查各 21/21。后端实测拒绝编辑者管理用户（403），停用后旧会话失效（401），并发停用管理员时保留最后一位管理员（一次 200、一次 409）。两臂均产出 Chromium 覆盖率报告。收据见 `.ocf/sol-real-B-pTOEhly4/` 和 `.ocf/sol-real-E-P77x1aXO/`。 |
| 构建与示例覆盖率 | 构建报告映射 B/E、完整示例及模板的构建配置和 E 的路由模块，见 `.ocf/changed-cov-build-jc3bxW/evidence.json`。完整示例以 Playwright Chromium 对接 OrangeServe，View 模板以 Vitest 采集。两份范围清单均未发现缺少计数器的运行时文件，模板文章重导出入口单列为模块链接且无映射计数器。见 `.ocf/example-coverage-9mz5BV/{full-scope,template-scope}.json`。 |
| 变更行覆盖率 | 合并 11 份报告，正序与逆序结果一致，均退出 2，状态为 `not_measured`。已映射变更可执行行 11,232/13,578（82.72%），低于 95% 目标。`packages/orangeview/src/index.ts` 是运行时重导出入口，12 行变更因 `empty_statement_map` 未测。完整示例的 `src/generated/api.ts` 和 Core 的 `src/protocol.ts` 单列为纯类型模块。历史实测的输入和分母不同，继续保留。见 `.ocf/sol-gates-1uhIEbTO/{forward,reverse}.{log,exit}`。 |

本轮验收证据限于本地回归、B/E 合成数据和覆盖率采集。真实模型调用、任务内容与合格源码外发、费用支出均须专项授权，并由宿主提供可信传输与内存凭据。正式实验与发布仍需各自的验收或授权。

## 远端 CI（GitHub Actions，woyin/OrangeCodeFramework）

- `main` 首次推送后按 push 触发四个工作流。M0（ubuntu、macos）与 M1–M3（ubuntu）通过。M3 覆盖 Playwright 对 Vue/TS 源码的覆盖率采集、Go `-race`、staticcheck、govulncheck 和完整示例端到端；M0 覆盖契约检查、测试回归与脚手架验证。
- 首轮失败定位出两处真实环境缺陷，均已修复：M0 未构建 `ocf check` 依赖的本地 Go 分析器；Chromium 把临时 profile 放在深层工作区路径下，Unix socket 路径超过系统上限而中止。第二轮补上隔离工作区所需的 Go 模块缓存，并把测试的临时目录改为跨平台的 `tmpdir()`。
- Windows 兼容性已修复并恢复为强制门禁。根因是 Git 检出把 LF 转成 CRLF，破坏了 pilot 的精确替换锚点、Git 相关覆盖率测试和行结束符假设；`.gitattributes` 统一为 LF 后失败从 44 项降到 14 项。其余问题分别修在 `pilot-runner` 的 `realpathSync` 相对路径、`analyze-view` 的 TypeScript 路径分隔符、`changed-coverage` 的报告键规范化，以及测试夹具的 `/tmp`、反斜杠路径和 `fake-docker` `.cmd` 垫片。Windows 实机结果：M0 334/334 通过，跳过 0，脚手架 10/10。
- Windows 的修复过程中曾以 `continue-on-error` 临时隔离，待该分支转绿后已移除；`fail-fast: false` 保留，使任一系统失败都不再取消其他系统。
- 证据：`gh run list --limit 4` 与 `gh run view <id> --log-failed`。通过轮次的运行 ID 为 M0 `49045210281`、M1 `49045210193`、M2 `49045210205`、M3 `49045210211`（对应提交 `e6e5797`）。

### 最终本地复验与重放

| 项目 | 结果与证据 |
| --- | --- |
| 回归 | `corepack pnpm test:m0` 为 334/334，见 `.ocf/sol-v8-final-JgxYBJVg/{m0.log,m0.exit}`。`corepack pnpm test:browser-coverage` 为 11/11，`corepack pnpm check:contracts` 通过，见 `.ocf/sol-suite-TgpqUJB1/` 对应日志和退出收据。三项均退出 0。 |
| B/E 公开资格 | `.ocf/sol-public-B-ctiwmw0u/` 与 `.ocf/sol-public-E-LZZjAvWu/` 的 `run.exit` 和各自 24 个步骤退出码均为 0。`evidence/qualification.stdout` 各为 71/71，使用本地合成数据。 |
| 变更行 | `.ocf/sol-v8-final-JgxYBJVg/{forward,reverse}.{log,exit}` 记录 10 份组合报告，正序和逆序均退出 0，日志逐字一致，`pass` 为 13,066/13,703（95.35%）。分母是新鲜报告映射到的非琐碎变更行。V8 区间先投影到行，再与 Istanbul 报告按行合并，结果仅适用于行覆盖率。`packages/orangeview/src/index.ts` 的 12 行重导出单列为无本地计数点，该分类不验证依赖模块。报告也单列两个纯类型模块，并保留未映射行与零命中行。`all/runs.json` 记录 core、cli、create-ocf 和 M0 的采集，`run.exit` 与 `live.exit` 均为 0。 |
| 实际路径采集 | `.ocf/sol-v8-live-m4jAyIsC/` 的 B/E CMS、导航、前端比较、构建覆盖率和示例覆盖率收据均退出 0。前端两项本地比较为初始 JS gzip +2.46%、脚本化导航冷态 p95 从 328 ms 降至 238 ms（−27.44%）。 |

较早的 `.ocf/sol-suite-TgpqUJB1/{forward,reverse}.{log,exit}` 仍记录 `below_threshold`，12,481/13,688（91.18%），两向均退出 1。上述历史失败、首次导航超限和 INP 样本不足继续有效。独立外部评估、隐藏验收和正式 Stage-2 尚未完成，正式导航门禁仍未通过，运行时 campaign 仍为 `not-formal`。本轮按最终日志重放了两种输入顺序，输出分别与原日志逐字一致。命令见 [最终本地复验与重放](../benchmarks/analysis/README.md#最终本地复验与重放)。

## 框架对比实验（TODO 工具）

同题、同验收、同模型（DeepSeek V4.1 Flash low）对比 OrangeCodeFramework 与 Next.js 16 实现在线 TODO 工具：两臂共享验收均 **23/23 pass**；OCF 另有 `ocf verify --full --json` **17/17 pass**。规模与投入：OCF 3,613 行 / 237 轮 / $0.4874，Next.js 1,619 行 / 117 轮 / $0.2473。完整设计、指标、安全核对与局限见 [docs/todo-bench.md](todo-bench.md)，素材位于 `.ocf/todo-bench/`。

## 运行时对照与覆盖率复测

| 范围 | 命令与结果 | 本地证据 |
|---|---|---|
| 当前改动 | `corepack pnpm test:m0` 772/772，`corepack pnpm test:browser-coverage` 11/11，`corepack pnpm check:contracts` 通过，退出码均为 0 | `.ocf/current-final-ql2wOLhz/` 的 `m0-final.log`、`test:browser-coverage.log`、`check:contracts.log` 及同名 `.exit` |
| E2 对照 | `node benchmarks/analysis/stage2-e2.mjs prepare --task <任务> --arm <B或E> --snapshot benchmarks/snapshots/cms-50628edc7ac3/manifest.json --out <仓库外目录>` 退出 0，基线使用 T05。`accept --workspace <解包应用目录> --task <T09、T13或T14> --out <仓库外新目录>` 共 12 次，均退出 1。六次注入均 `fail` 且检出，六次基线均 `not_observed` 且无误报 | `.ocf/current-final-ql2wOLhz/{baseline,injected}-T*-{B,E}.json`，T09/T13 复用 `.ocf/e2-t09-t13-final/` 对应工作区 |
| 以 `fb5140d` 为基线的本轮变更 | 在上述执行与 M0 测试上设置 `NODE_V8_COVERAGE=$PWD/$e/v8`，`e=.ocf/current-final-ql2wOLhz`。`node scripts/node-coverage.mjs convert --packages m0 --out "$e"` 和 `node scripts/changed-coverage.mjs --report "$e/coverage-final.json"` 均退出 0，651/683（95.31%） | `$e/changed.log`、`$e/changed.exit`、`$e/coverage-final.json` |
| `deb3e2a..fb5140d` | 隔离检出 `fb5140d`。`node scripts/changed-coverage.mjs --root .ocf/wt-fb5140d --base deb3e2a --head fb5140d --verify-directions --report <报告文件> … --json`，每份报告使用一个 `--report`。基础采集 9,026/12,599，补采两臂 browser scope、管理台及 E1/E2/E3 后为 10,944/12,599。均退出 1，21 个文件全部计入，正逆序 JSON 一致 | `.ocf/changed-cov-fb5140d-78d51dc/`、`.ocf/opt-next/runtimecov-evidence/final-{forward,reverse}.json`，命令见 `.ocf/opt-next/runtimecov.md` |

T09 等待 B 的 3 次或 E 的 4 次 HTTP 500 响应，再核对加载与错误提示。T13 在断连前确认请求仍未结束，断连后复核 PostgreSQL 阻塞锁仍存在。缺少观测条件时 `defectObserved` 保持 `null`。这些对照不计作独立隐藏验收。快照 `cms-50628edc7ac3` 的 browser scope 补采为 B 158/158、E 160/160，full 子集分别为 45 和 47，历史收据另列。覆盖率均按行计算，不能推导语句或分支覆盖率。

## 本轮补记（Stage-2 未签署记录模板与 Q1–Q4 阻塞）

本轮只改文档与新增模板：修改 `benchmarks/analysis/README.md`、`docs/STATUS.md`，新增 `docs/templates/{stage2-qualification,stage2-budget-approval,stage2-provider-freeze}.json`。未改实现代码、未改冻结评测、未改任何快照；此前的证据目录全部保留，未删除也未改写。模板细节、每个新脚本的输入输出、退出码与限制见 [基准分析 README](../benchmarks/analysis/README.md#stage-2-与证据工具本轮新增)。

### 记录模板（未签署，不可作为门禁输入）

| 模板 | kind | 未签署字段 | `stage2-records` 结果 |
| --- | --- | --- | --- |
| `docs/templates/stage2-qualification.json` | `stage2-qualification` | `formal:false`、`independentReview.signed:false`、`signedBy:null`、`signedAt:null`、`citations.d2Manifest.sha256:null`、`citations.acceptance:[]` | 退出 3，6 个字段失败 |
| `docs/templates/stage2-budget-approval.json` | `stage2-budget-approval` | `approved:false`、`approvedBy:null`、`approvedAt:null`、`planId:null`、四项 `limits.*` 为 `null` | 退出 3 |
| `docs/templates/stage2-provider-freeze.json` | `stage2-provider-freeze` | `frozen:false`、`provider.id:null`、`provider.model:null`、两项单价 `null` | 退出 3 |

三份模板的 `notes` 都写明“未签署，不可作为门禁输入”，文件内不含已签署或已批准的取值。

### 本轮实测

| 命令 | 结果 | 证据 |
| --- | --- | --- |
| `corepack pnpm test:m0` | 547/547 通过，退出 0 | `.ocf/readme-round/m0.log` |
| `node benchmarks/analysis/stage2-plan.mjs --manifest benchmarks/snapshots/cms-fc22abda2388/manifest.json --out .ocf/readme-round/plan` | 102 cells（E1 6、E2 72、E3 24），退出 0 | `.ocf/readme-round/{plan.log,plan/plan.json}` |
| `node benchmarks/analysis/stage2-records.mjs --kind qualify\|budget\|provider --record docs/templates/…` | 三份模板各退出 3 | `.ocf/readme-round/records-{qualify,budget,provider}.log` |
| `node benchmarks/analysis/stage2-run.mjs --manifest …/cms-fc22abda2388/manifest.json --qualification docs/templates/stage2-qualification.json --budget-approval docs/templates/stage2-budget-approval.json --out .ocf/readme-round/run-dry-gates --dry-run` | `1/4 gates passed (refused)`：`d2-manifest` 通过，资格与预算按字段拒绝，provider 因未冻结拒绝；退出 3 | `.ocf/readme-round/{run-dry-gates.log,run-dry-gates/dry-run.json}` |
| 同一命令加 `--provider-freeze docs/templates/stage2-provider-freeze.json` | `0/4`：第一道门禁先因 `frozen:false` 拒绝；退出 3 | `.ocf/readme-round/{run-dry.log,run-dry/dry-run.json}` |
| `node benchmarks/evaluator/independent.mjs verify --manifest benchmarks/snapshots/cms-fc22abda2388/manifest.json --json` | `status: pass`，退出 0，manifest 文件 sha256 `68b1a064…` | `.ocf/readme-round/verify-fc22.log` |
| `node benchmarks/analysis/pilot-report.mjs --evidence-dir .ocf/bench/p1d-f4fza4ip --out .ocf/readme-round/pilot-report` | 18 次（17 通过、1 失败），`report.json` 与 `.ocf/pilot-report-iKI85NRi/report.json` 逐字节一致，退出 0 | `.ocf/readme-round/pilot-report/` |
| `node benchmarks/analysis/stage2-e2.mjs prepare --out .ocf/…` | 退出 2：`--out must resolve outside this repository` | 命令输出（未落盘为新证据） |

### Q1–Q4 阻塞

| 编号 | 阻塞 | 现状与证据 | 解除所需输入 |
| --- | --- | --- | --- |
| Q1 | 独立资格记录（门禁 `independent-qualification`） | 无签署记录。现有 acceptance 全部 `formal:false`、`independentReview:"not_performed"`。未签署 draft 可由 `stage2-qualify build` 生成，且 `verify` 拒绝未签署 draft（退出 3，`.ocf/q1-draft2-B66ndMJ2/{build.log,verify.log}`） | 外部评审者签核：`formal:true`、`independentReview.signed:true`、`signedBy`、`signedAt`，并引用 D2 manifest 哈希与 B/E 各一份 acceptance 哈希 |
| Q2 | provider 模型与单价冻结（门禁 `trusted-provider` 的冻结记录部分） | 无 `stage2-provider-freeze` 记录。不带 `--provider-freeze` 时 `stage2-plan` 输出 `protocol.provider.frozen: false` 且不报 USD 金额（`.ocf/readme-round/plan.log`） | 以字面值写出 `provider.id`、`provider.model`、`inputPerMillionTokensUsd`、`outputPerMillionTokensUsd` |
| Q3 | 预算批准（门禁 `budget-approval`） | 无 `stage2-budget-approval`。当前计划上限 12,600,000 token / 11,400 次工具调用 / 216,000 秒（`.ocf/readme-round/plan/plan.json`）；USD 上限不得超过冻结的 100 美元信封 | 项目负责人按当前 planId 批准，给出 `approvedBy`、`approvedAt` 与四项上限 |
| Q4 | 宿主注入 provider 模块（门禁 `trusted-provider` 的注入部分）与正式实验门禁 | 没有宿主注入的 provider 模块；未提供时第四道门禁直接拒绝（本轮 `.ocf/readme-round/run-dry-gates.log` 记录 `no provider, model or price is frozen for this plan`）。provider 执行入口的已验证范围见 D3 段历史记录。并存的独立阻塞：正式导航门禁未通过（首次超限保留）、INP 样本不足、运行时 campaign 为 `not-formal`、变更行覆盖率未达 95% | 宿主进程注入 model 等于冻结模型的 provider 模块；正式实验另需冻结时长的协议、按臂通过的资格收据与不在本轮产生的独立全量验收 |

Q2 与 Q4 同属门禁 `trusted-provider`，但证据不同：Q2 是冻结记录（模型与单价），Q4 是宿主注入的代码模块。四道门禁中 `d2-manifest` 已通过，其余三道按设计拒绝，`Stage-2` 仍为 `NOT_RUN`。
