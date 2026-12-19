# 基准分析目录（M6 / M7 证据）

本目录存放基准测试脚手架的**实测收据**和**合成夹具**。本轮本地复验为 M0 547/547（`.ocf/readme-round/m0.log`），此前记录为 334/334；浏览器覆盖率回归 11/11、B/E 公开资格各 71/71 为既有收据；组合报告的变更行覆盖率为 13,066/13,703（95.35%），达到 95% 目标。评分、独立外部评估与正式运行时实验仍待完成。最近一次真实运行时 campaign 为 `not-formal`，正式前端导航门禁仍未通过。

## 目录结构

| 路径 | 内容 | 性质 |
| --- | --- | --- |
| `fixtures/` | 合成试运行记录 | 只验证记录形状，不是实验数据 |
| `receipts/` | 资格验收与运行时负载收据 | 由命令生成，含真实测量值 |
| `report.md` | 汇总报告，结构对照 `templates/report.md` | 由 `report` 命令生成 |

`receipts/` 和 `report.md` 在第一次运行对应命令时创建。它们不预置任何内容。

## 命令

| 命令 | 作用 | 退出码 |
| --- | --- | --- |
| `node scripts/bench.mjs prepare --json` | 校验 `plan.json`、`run.schema.json`、`tasks.json`，检查各组应用目录 | 0 通过，1 校验失败 |
| `node scripts/bench.mjs qualify --arm B --base-url <url>` | 调用独立 CMS 验收套件并保存收据 | 0 全部通过，1 有失败，2 参数错误 |
| `node scripts/bench.mjs pilot --dry-run --json` | 校验 Stage-1 Pilot 矩阵、预算上限和夹具 | 0 通过，1 校验失败 |
| `node scripts/bench.mjs run --dry-run --json` | 校验正式实验矩阵和预算上限 | 0 通过，1 校验失败 |
| `node scripts/bench.mjs pilot --json` | 真实付费执行前置检查 | 3 拒绝（`NOT_RUN`） |
| `node scripts/bench.mjs runtime --arm B --base-url <url>` | 真实 HTTP 负载测量 | 0 达标，1 未达标 |
| `node scripts/bench.mjs report --json` | 汇总收据，生成 `report.md` | 0 完成 |

退出码 3 表示拒绝。拒绝不是错误。它输出结构化的 `NOT_RUN` 报告，并列出缺少的前置条件和复现命令。

## 收据格式

所有收据使用 `schemaVersion: "1.0"`，并用 `kind` 区分类型。

| `kind` | 生产者 | 关键字段 |
| --- | --- | --- |
| `prepare-report` | `prepare` | 计划哈希、Schema 编译结果、任务列表、各组目录、阻塞项 |
| `experiment-stage-report` | `pilot` / `run` | 矩阵与预算上限、夹具校验、前置条件、`executedRuns: 0` |
| `qualification-receipt` | `qualify` | 评估器路径与退出码、通过数与失败数、逐项检查结果 |
| `runtime-load-receipt` | `runtime` | 请求数、每秒请求数、错误数与错误率、p50/p95/p99、逐端点明细 |
| `report-receipt` | `report` | 输入目录、输出路径、收据计数 |
| `harness-error` | 任意命令 | 校验错误明细 |

Agent 运行记录使用 `benchmark/run.schema.json`（v1.1）。运行时负载不写入该 Schema，因为该 Schema 明确规定运行时负载使用独立的负载生成器记录。

## 诚实性规则

1. 没有 `--approve-spend` 和 `MODEL_API_KEY` 时，不启动任何付费模型执行。
2. `scripts/bench.mjs` 不驱动模型。真实阶段在拒绝处停止，并交给外部冻结的 Agent 执行器。
3. 合成夹具记录必须保持 `status: "not_run"`，用量、费用和耗时为 `null`。夹具自称结果时，校验失败。
4. 报告对未执行阶段写 `NOT_RUN`。缺失用量写 `NA`，不写 0。
5. 报告不声称比较优势。没有评分运行收据时，结论为 `inconclusive`。

## 夹具说明

`fixtures/mock-pilot-traces.json` 是**合成试运行夹具**，不是实验数据。

- 它包含 18 条记录，覆盖 `plan.json#pilot` 的 B、E、E-no-context × T06、T08、T15 × 2 次重复。
- 每条记录的 `status` 为 `not_run`，`fullSuccess` 为 `null`，全部用量字段为 `null`。
- 它证明三件事：记录形状符合 v1.1 Schema；矩阵覆盖与预注册计划一致；夹具无法伪装成实测结果。
- 真实 pilot 记录在负责人批准预算并运行冻结执行器后才产生，届时不要把它复制进本文件。

## 运行时负载的协议偏差

`runtime` 命令支持闭环并发和开环固定到达率。`--workload seeded-read` 测量公开和登录后的列表与详情。`--workload seeded-mixed` 增加草稿创建，按 70% 公开读取、20% 登录读取和 10% 写入调度，并核对响应内容。两个模式都需要认证和 `--mode open-loop`。混合模式会向目标数据库写入草稿，应使用一次性本地实例。

从仓库根目录运行真实 B/E 冒烟。脚本创建临时 PostgreSQL，向两个空库装载 `runtime-seed.sql`，核对记录数量、状态分布和文章摘要，再运行只读和混合负载并读回新草稿。

```sh
mkdir -p .ocf
run_dir=$(mktemp -d .ocf/runtime-smoke-XXXXXXXX)
sh benchmarks/analysis/runtime-smoke.sh "$run_dir/evidence"
```

`plan.json#runtime` 规定的是 k6 或等价工具的固定到达率协议：50/100/200 req/s，预热 60 秒，采样 180 秒，冷却 30 秒，至少 5 次随机重复。

本地冒烟使用 20 req/s、采样 1 秒。正式运行需要独立资格验收、可比部署、按预注册协议随机重复，以及资源和前端指标。现有收据记录 `scoredProtocolConformant: false`，并列出协议偏差。

收据同时列出未测量项：峰值 RSS、CPU 秒、数据库查询次数与延迟、前端 gzip 体积、LCP/INP、脚本化导航延迟、构建与热更新耗时。

## 真实 campaign 的正式性判定

```sh
sh .ocf/campaign-env-FrSNww/campaign.sh .ocf/campaign-env-FrSNww NEW_OUT_DIR
```

该脚本固定传入 `--warmup-sec 0 --sample-sec 1 --cooldown-sec 0 --repeats 1 --rates 20`（2 臂 × 2 负载 × 1 次重复）。`NEW_OUT_DIR` 必须是未使用过的新目录，不可沿用旧路径 `.ocf/campaign-env-FrSNww/run1`；每次复跑另建目录，脚本把日志与退出码写到证据目录的 `campaign.<new-dir-basename>.log` 与同名 `.exit`。直接调用 `runtime-campaign.mjs run` 并省略上述参数会与本节收据不符，不作为复现命令。

实测 4/4 单元通过（B/E × seeded-read/seeded-mixed，20 req/s、采样 1 秒、预热 0 秒、冷却 0 秒、1 次重复，命令退出 `0`），`summary.json` 仍记录 `formal: false`、`label: "not-formal"`。`formalBlockers` 与收据一同落盘：①协议相对 `plan.json#runtime` 被缩短（`ratesPerSecond`、`warmupSec`、`sampleSec`、`cooldownSec`、`repeats`）；②B 与 E 在本次资格目录中都没有通过的独立资格收据（`no qualification-receipt for this arm`）。通过的单元只证明请求与读回正确，不构成性能资格。

`--qualification-dir` 默认 `benchmarks/analysis/receipts`，本次该目录不存在，因此没有找到 `.ocf/bench/qualify-B.json`、`.ocf/bench/qualify-E.json` 的历史 71/71 收据。历史证据保留，但不计入本次正式判定。正式运行还需要冻结时长的协议、按臂通过的资格收据，以及不在本次 campaign 内产生的独立全量验收记录。

## 前端导航采集与门禁

`sh benchmarks/analysis/frontend-run.sh NEW_EVIDENCE_DIR` 在真实 Compose 生产容器上完成两臂构建、迁移、填充、公开 API 与浏览器流程校验，再运行 `frontend-measure.mjs navigate`（冷/热各 10 次）和 `size`。它拒绝复用已存在的证据目录（退出 `2`），中断残留不会混入新收据。

实测 `.ocf/nav-9a3f7b21/`：两臂 20 个步骤的 `*.exit` 全为 `0`，`flow` 均为 `pass`；`navigate` 与 `size` 各自 `partial`，合并覆盖 02-experiment §6 的前端指标。门禁比较：

```sh
node benchmarks/analysis/frontend-measure.mjs compare \
  --baseline .ocf/nav-9a3f7b21/arm-b/navigate.json,.ocf/nav-9a3f7b21/arm-b/size.json \
  --treatment .ocf/nav-9a3f7b21/arm-e/navigate.json,.ocf/nav-9a3f7b21/arm-e/size.json --json
```

退出 `1`：初始 JS gzip +2.38%（限 15%，`pass`；B 75,764 B、E 77,566 B），脚本化导航冷启动 p95 +66.08%（限 10%，`fail`；B 395 ms、E 656 ms）。可比性检查 5/5 `ok`。这是真实门禁失败，不得表述为通过或优势。收据见 `.ocf/nav-comparison-9a3f7b21/compare.json`。

两次复跑 `sh benchmarks/analysis/frontend-run.sh NEW_EVIDENCE_DIR` 的证据目录为 `.ocf/nav-trace-9da934cd/` 与 `.ocf/nav-trace-4b7e1d92/`，两臂各 20 个步骤 `*.exit` 全为 `0`、`flow` 为 `pass`。两次 `compare` 均退出 `0`：初始 JS gzip 仍为 B 75,764 B / E 77,566 B，+2.38%（限 15%，`pass`）；脚本化导航冷启动 p95 第一次 B 376 ms / E 269 ms（-28.46%，`pass`），第二次 B 368 ms / E 284 ms（-22.83%，`pass`），可比性两次均 5/5 `ok`。首次超限的 `.ocf/nav-9a3f7b21/` 记录（E 656 ms、+66.08%、`fail`）保留未删除，也不因后两次通过而改写：三次结果并列，正式导航门禁仍记为未通过。对比输出见 `.ocf/merge-XOAIDeRd/nav-trace-9da934cd.log` 与 `.ocf/merge-XOAIDeRd/nav-trace-4b7e1d92.log`。

限制：逐样本诊断只覆盖 URL 变更后的观测窗口，晚于 URL 变更才到达的响应不会被记入（第一次冷态 E 的 `detailApiSeenCount` 为 `0`、热态 B 为 `1`），因此 `0` 不能推断该请求没有发生。两次采集均未测 INP，只测 TTFB、LCP、load、脚本化导航、堆与初始资源体积。

窗口修复后的再次采集记录在 `.ocf/window-frontend-nav-2026-12-12T0919/`：两臂各 20 个步骤 `*.exit` 全为 `0`、`flow` 为 `pass`；冷态 10 次与温态 10 次的 `detailApiSeenCount` 两臂全为 `10`，即每组 20 次详情请求都被记入。`compare` 退出 `0`：初始 JS gzip 仍为 +2.38%（限 15%，`pass`），脚本化导航冷启动 p95 为 B 329 ms / E 238 ms、-27.66%（限 10%，`pass`），可比性 5/5 `ok`；汇总见 `.ocf/merge-XOAIDeRd/window.log`。首次超限的 `.ocf/nav-9a3f7b21/` 记录与其 `0`/`1` 观测窗口限制说明保留未改写，正式导航门禁仍未通过。

## 本轮本地复核

| 项目 | 观察结果与证据 |
| --- | --- |
| B/E 仪表盘 | `.ocf/sol-dashboard-B-m0oUXaOU/` 与 `.ocf/sol-dashboard-E-hZzWeYuq/` 均退出 `0`，各自资格检查 71/71。两份仪表盘快照的草稿、审核中、已发布计数均为 5/1/6，axe 均为 0 项违规，390 px 视口均无横向溢出。原件在各自 `evidence/`。 |
| INP | `.ocf/sol-inp-SGXkMieY/` 采集退出 `0`。`compare.log` 为 `incomplete`，退出 `3`。B 冷/热有效样本为 5/7，E 为 3/6，每组要求 10 个。 |
| 前端两项比较 | `.ocf/sol-verify-iTuCRCnD/compare.log` 对同一批收据的两项比较为 `pass`，退出 `0`，五项可比性检查通过。初始 JS gzip 为 B 75,764 B / E 77,625 B（+2.46%，限 15%），脚本化导航冷态 p95 为 B 318 ms / E 238 ms（−25.16%，限 10%）。该比较的样本检查以两臂冷/热各 10 次运行计，INP 仍不完整，首次超限与正式导航门禁未通过的记录仍有效。 |
| 变更行覆盖率 | `.ocf/sol-combined-GFSKBJVw/changed.log` 记录扩围后的中间结果 10,061/11,647（86.38%），低于 95% 阈值，另有 57 个变更文件标为 `no_coverage_entry`。状态 `not_measured`，退出 `2`，未通过。 |

`pilot-provider` 实现 OpenAI Responses 的输入 token 预检、受限生成和用量回执处理，支持单轮文本和显式启用的多轮工作区模式。`pilot-workspace` 使用宿主注入的传输，在预备的隔离目录内执行受预算约束的列目录、读取和精确替换，读取结果可进入后续请求。本轮仅验证本地模拟传输，无真实模型授权通道。真实运行要求宿主提供内存凭证，以及模型访问、内容外发和费用授权。本轮收据未完成正式验收。组件和覆盖率细节见 [开发状态](../../docs/STATUS.md)。


## Stage-2 与证据工具（本轮新增）

本节记录本轮新增脚本的用途、输入输出、退出码、证据路径与限制。除 `stage2-run.mjs execute` 在四道门禁全部通过后经宿主注入的 provider 执行单个 cell 外，这些命令都不调用模型、不产生付费请求。

| 命令 | 作用 | 退出码 |
| --- | --- | --- |
| `node benchmarks/analysis/pilot-report.mjs --evidence-dir <dir> --out <dir>` | Pilot 记录汇总为确定性 `report.json` 与 `report.md` | 0 完成，2 参数错误，3 证据拒绝 |
| `node benchmarks/analysis/stage2-plan.mjs --manifest <manifest.json> [--proposal <plan.json>] [--provider-freeze <record.json>] [--out <dir>] [--json]` | 由 D2 快照生成确定性 102-cell Stage-2 计划 | 0 生成，1 冻结输入校验失败，2 参数错误 |
| `node benchmarks/analysis/stage2-run.mjs --manifest <m> --qualification <r> --budget-approval <r> --provider-module <mjs> --out <dir> [--dry-run]` | 评估四道门禁；四道全通过且非 dry-run 才执行 | 0 门禁全通过，1 执行的 cell 失败，2 参数错误，3 门禁拒绝 |
| `node benchmarks/analysis/stage2-records.mjs --kind qualify\|budget\|provider --record <r.json> [--plan <plan.json>]` | 校验资格、预算批准与 provider 冻结三类记录 | 0 通过，2 调用错误，3 字段不合格 |
| `node benchmarks/analysis/stage2-qualify.mjs build\|verify ...` | 生成未签署资格 draft，校验签署记录与 draft 哈希一致 | 0 通过，2 调用错误，3 拒绝 |
| `node benchmarks/analysis/stage2-e1.mjs prepare\|accept\|run ...` | E1 绿地任务的 prepare/accept 脚手架 | 0 通过，1 验收失败，2 参数错误，3 拒绝，4 `not_covered` |
| `node benchmarks/analysis/stage2-e2.mjs prepare\|accept\|evolve ...` | E2 维护任务的 prepare/accept/evolve 脚手架 | 同上 |
| `node benchmarks/analysis/stage2-e3.mjs plan\|prepare\|accept ...` | E3 消融的 plan/prepare/accept 脚手架 | 同上 |
| `node benchmarks/evaluator/freeze.mjs [--out <dir>] [--revision <rev>] [--force] [--json]` | 从 git 提交冻结 B/E 应用与链接模块快照 | 0 已写快照，1 意外失败，2 参数错误，3 拒绝 |
| `node benchmarks/evaluator/independent.mjs [run\|verify] --manifest <manifest.json> ...` | 校验并解包快照，在仓库外跑独立验收 | 0 通过，1 失败，2 参数错误，3 拒绝 |

### pilot-report.mjs

- 用途：把 Pilot 证据目录汇总成确定性 `report.json` 与 `report.md`：按 arm/task 的通过率、费用、token 与墙钟分位、失败清单与超限计数。
- 输入：`--evidence-dir <dir>`（读取 `<runId>.evaluation.json` 与 `<runId>.trace.json`）与 `--out <dir>`，两者必填。
- 输出：`<out>/report.json` 与 `<out>/report.md`。缺失的用量、费用、耗时与缓存输入 token 写 `null`，不用 `0` 代替；`trace.usage` 缺失时列入该次记录的 `missing`。
- 退出码：0 完成；2 参数错误（缺参数、目录不存在或不是目录）；3 证据拒绝（目录内既无 `.evaluation.json` 也无 `.trace.json`，或记录无法解析）。
- 证据：`.ocf/pilot-report-iKI85NRi/{report.json,report.md}`。本轮复跑 `.ocf/readme-round/pilot-report/` 退出 0，`report.json` 与既有报告逐字节一致（18 次，17 通过、1 失败，$2.020565）。
- 限制：只做描述性统计，不做显著性检验，不声称比较优势；不驱动模型；统计口径来自记录自身字段，缺失即记为缺失。

### stage2-plan.mjs

- 用途：按 D2 arm 快照 manifest 校验归档哈希与 `manifestSha256`，生成确定性 102-cell 计划（E1 6、E2 72、E3 24）、固定种子随机化顺序与预算上限。
- 输入：`--manifest <manifest.json>` 必填；可选 `--proposal <plan.json>`（默认自动发现工作区内唯一的冻结 proposal）、`--provider-freeze <record.json>`、`--out <dir>`、`--json`。
- 输出：给 `--out` 时写 `<out>/plan.json`；stdout 打印 cell 数、上限（12,600,000 token / 11,400 次工具调用 / 216,000 秒）、预算金额（未冻结单价时明确写不报金额）、provider 状态、planId 与复现命令；`--json` 追加整份计划。
- 退出码：0 生成；1 冻结输入校验失败（manifest 自哈希、归档 sha256/bytes、proposal 与冻结协议不一致）；2 参数错误。
- 证据：`.ocf/s2-final/plan/plan.json`；本轮 `.ocf/readme-round/plan/plan.json`（102 cells，未带 provider 冻结记录，退出 0，日志 `.ocf/readme-round/plan.log`）。
- 限制：只校验冻结输入哈希，不跑验收、不启容器；未冻结 provider 时 `protocol.provider.frozen: false` 且不编造 USD 金额；planId 绑定输入，任何批准或记录都不跨 plan 继承。

### stage2-run.mjs

- 用途：评估四道门禁——D2 manifest、独立资格记录、预算批准、trusted provider；四道全通过且非 `--dry-run` 时才动态加载 provider 并执行。
- 输入：`--manifest`、`--qualification`、`--budget-approval`、`--provider-module`、`--out`，可选 `--proposal`、`--provider-freeze`、`--dry-run`；`execute` 子命令另需 `--plan <plan.json> --cell <cellId>`。
- 输出：`--out` 内写 `plan.json` 与 `dry-run.json`；真实运行先独占写 `claim.json`（目录已有 `claim.json` 即拒绝复用），`execute` 另写 `receipt.json`。stdout 逐条列出通过与拒绝的门禁、修复提示与复现命令。
- 退出码：0 四道门禁全部通过（`execute` 还要求该 cell 完成）；1 执行的 cell 失败；2 参数错误；3 门禁拒绝。`--dry-run` 通过为 0、拒绝为 3，两者都不加载 provider。
- 证据：`.ocf/d3-dry-D9nKtoL6/run/dry-run.json`；本轮用模板文件 `.ocf/readme-round/run-dry-gates/dry-run.json`（1/4 门禁通过，退出 3）。
- 限制：`--dry-run` 只检查 provider 模块存在，不 import；门禁未过时绝不 import provider 模块（副作用留在门禁之后）；注入 provider 的 model 必须等于冻结模型；`execute` 只接受计划内且不重复的 cell；单 cell 的 provider 执行入口与其已验证范围见 [开发状态](../../docs/STATUS.md) 的 D3 段，未通过门禁时不加载 provider，因此没有付费执行。

### stage2-records.mjs

- 用途：三类 Stage-2 记录的字段契约校验器，`stage2-run` 复用同一实现。
- 输入：`--kind qualify|budget|provider --record <record.json>`，可选 `--plan <plan.json>`（`budget` 必填）、`--required-arms B,E`、`--manifest-sha256 <hex>`、`--json`。记录必须位于工作区内。
- 输出：stdout 逐条列出失败字段；`--json` 追加结构化结果；通过时打印已核验的评审者、arms 与引用哈希，或 planId 与上限。
- 退出码：0 通过；2 调用错误（未知 `--kind`、缺 `--plan`、文件不存在/不是 JSON/在仓库外）；3 字段不合格。
- 证据：本轮三份模板分别被拒并退出 3，日志 `.ocf/readme-round/records-{qualify,budget,provider}.log`。
- 限制：只校验字段契约，不验证签名真伪，也不推断缺失的单价、评审者或上限；不改写记录字节。

### stage2-qualify.mjs

- 用途：`build` 从 B/E acceptance 与 D2 manifest 生成未签署资格 draft；`verify` 校验签署记录与 draft 哈希、字段一致。
- 输入：`build --acceptance <a.json>`（可多次）`[--arm B|E]` `--manifest <D2 manifest>` `--out <dir> [--json]`；`verify --draft <draft.json> --signed <signed.json> [--json]`。
- 输出：`<out>/qualification-draft.json`；`build` 打印需签署的 acceptance 与 manifest 哈希；`verify` 逐条列出失败字段。
- 退出码：0 通过；2 调用错误（缺命令、缺参数、指定位置没有文件）；3 拒绝（draft 未签署、哈希不符、字段不合格）。
- 证据：`.ocf/stage2-qualify-d2-browser-lmgpawjh/qualification-draft.json`；未签署 draft 被拒的复现记录 `.ocf/q1-draft2-B66ndMJ2/{build.log,verify.log,draft/qualification-draft.json}`（退出 3）。
- 限制：draft 恒为未签署（`formal:false`、`reviewer:null`），工具不会写签署字段；签名不是密码学签名，评审者身份仍需人工核实。

### stage2-e1.mjs（E1 绿地）

- 用途：`prepare` 为 T01–T04 生成 fresh workspace 与确定性哈希；`accept` 构建并启动隔离后端、执行公开与隐藏验收；`run` 恒拒绝。
- 输入：`prepare --task <T01..T04> --out <dir>`；`accept --workspace <dir> --task <id> --out <dir>`（可调 `--docker-image` 与三个超时参数）；`run [--task <id>] [--provider-module <file>] [--out <dir>]`。
- 输出：`e1-prepare.json`、`e1-acceptance.json`、公开检查 `public-checks.json`；`run` 写 `e1-run-refusal.json`。
- 退出码：0 通过；1 验收失败；2 参数错误（含 `--out`/`--workspace` 不在 `.ocf/` 内）；3 拒绝；4 `not_covered`（隐藏用例未覆盖该任务）。
- 证据：`.ocf/stage2-e1-evidence/T01/e1-prepare.json` 与 `.ocf/stage2-e1-evidence/T01-accept/e1-acceptance.json`；T01 公开 CMS 检查因 starter 不是完整 CMS 而失败，是真实结果而非通过。
- 限制：不调用模型或付费端点；隐藏用例只覆盖 T06/T08/T15，E1 任务记 `not_covered`，缺证据不算通过；写入目录只允许仓库内 `.ocf/`。

### stage2-e2.mjs（E2 维护）

- 用途：`prepare` 生成带缺陷注入的 workspace；`accept` 构建并跑公开/隐藏检查；`evolve` 只做 dry-run。
- 输入：`prepare --task <T05..T16> --arm <B|E> --snapshot <manifest> --out <dir>`；`accept --workspace <dir> --task <id> --out <dir>`；`evolve --arm <B|E> --snapshot <manifest> --out <dir> --dry-run [--steps <T05,T07,…>]`。
- 输出：`e2-prepare.json`、`e2-acceptance.json`、`e2-evolve.json`（恒记 `executed:false`）。
- 退出码：0 通过；1 验收失败；2 参数错误（含 `--out`/`--workspace` 未落在仓库外）；3 拒绝；4 `not_covered`。
- 证据：`.ocf/stage2-e2-final-194523/`（`t05-b`/`t05-e`、`accept-t05-*`、`evolve-b`/`evolve-e`、`t06-b`）。该目录在仓库内，是"写入必须落在仓库外"限制生效前留下的历史证据；现行实现用仓库内 `--out` 会以退出 2 拒绝（本轮实测 `prepare --out .ocf/…` 退出 2）。
- 本地预演不调用模型。`pilot-hidden.mjs` 仅定义 T06、T08、T15 的断言。故障注入任务为 T06、T09、T10、T13、T14。公开检查和额外的运行时观测不能代替独立隐藏验收。
- T09 在浏览器中让文章列表请求返回 HTTP 500。当前快照的 B 臂请求共 3 次，E 臂查询 4 类状态。收齐响应后检查加载提示和错误提示。T14 在文章编辑器中检查标题输入框的可访问名称。两者记录在 `browser-witness.json`。
- T13 在临时 PostgreSQL 上锁住 `articles`，确认计数查询正在等锁，再断开 HTTP 客户端。默认观察 1,500 毫秒，复核锁仍被持有，结果写入 `cancellation-witness.json`。
- 这三项对照均须读取 `defectObserved`。`true` 表示观察到缺陷，`false` 表示本次未观察到，`null` 表示证据不足。注入检出和未注入基线的顶层状态分别为 `fail` 和 `not_observed`，均退出 1。E3 传入空故障目录，跳过上述检查。

### stage2-e3.mjs（E3 消融）

- 用途：`plan` 生成 24-cell 消融计划（E 与 E-no-context × T06/T08/T13/T15 × 3 次重复）；`prepare` 展开某个 cell 并施加消融；`accept` 跑公开/隐藏验收。
- 输入：`plan --snapshot <manifest> --out <dir>`；`prepare --cell <cellId> --snapshot <manifest> --out <dir>`；`accept --workspace <dir> --task <T06|T08|T13|T15> --out <dir> [--arm E|E-no-context] [--cell <cellId> --snapshot <manifest>]`。
- 输出：`e3-plan.json`、`e3-prepare.json`、`e3-acceptance.json`。
- 退出码：0 通过；1 验收失败；2 参数错误；3 拒绝；4 `not_covered`。
- 证据：`.ocf/stage2-e3/{plan,evidence}/`；实跑 T06/T08/T13，T08 在未实施基线上失败属预期，T13 因隐藏用例缺失记 `not_covered`。
- 限制：`plan` 的 `--out` 只允许 `.ocf/` 或仓库外，`prepare`/`accept` 必须落在仓库外；消融只由工作区入口与记录策略强制，宿主直接调用仓库 CLI 仍可绕过，属工具层固有边界；不调用任何模型。

### benchmarks/evaluator/freeze.mjs

- 用途：从 git 提交冻结 arm-b/arm-e 应用源码、OrangeServe 副本、`packages/orangeview` 与 `packages/core`，逐文件 sha256、确定性排序，并记录 `dependencyProvenance`。
- 输入：`[--out <dir>]`（默认 `benchmarks/snapshots/cms-<commit12>`）、`[--revision <rev>]`（默认 `HEAD`）、`[--force]`、`[--json]`。
- 输出：快照目录内 `manifest.json`（sourceCommit、排除规则、逐文件与归档哈希、自哈希、`dependencyProvenance`）与 `arm-b.tar`、`arm-e.tar`、`linked-*.tar`。
- 退出码：0 已写快照；1 意外失败；2 参数错误；3 拒绝（待冻结树无法安全冻结）。
- 证据：`benchmarks/snapshots/cms-fc22abda2388/`（源提交 `fc22abd`，含 B/E、OrangeServe、orangeview、core 与依赖来源）；旧快照 `cms-8ba4ac76fb32`、`cms-deb3e2afb373` 保留。
- 限制：冻结的是源码而非依赖；`--force` 会替换既有快照目录；同一提交重复生成应字节一致。

### benchmarks/evaluator/independent.mjs

- 用途：`run`（默认）校验快照、解包到仓库外并在一次性 PostgreSQL 容器上跑冻结评估器；`verify` 离线只校验 manifest 自哈希、归档 sha256/bytes、路径逃逸与依赖来源，不启动数据库、不构建、不写文件。
- 输入：`run --manifest <manifest.json> --arm <B|E> --out <dir> [--scope backend|full|browser] [--task T06|T08|T15] [--docker-image postgres:17.12] [--timeout-ms] [--ready-timeout-ms] [--keep] [--json]`；`verify --manifest <manifest.json> [--json]`。
- 输出：`<out>/acceptance.json`（`formal` 恒为 `false`，`independentReview` 恒为 `not_performed`）与各套件收据（`cms-suite.json`、`cms-workflow.json`、`cms-categories.json`、`cms-users.json`、`cms-audit-db.json`、`frontend-build.json`）。`backend` 跑 71 项 CMS 套件；`full` 追加 workflow/categories/users/audit-db 与前端构建；`browser` 再追加 7 条 Playwright 流程。
- 退出码：0 通过；1 失败；2 参数错误；3 拒绝（哈希不符、工作区落在仓库内、隐藏夹具可达、宿主 lockfile 或链接模块声明漂移、缺 `node_modules`、缺 playwright/chromium 等）。
- 证据：最新快照 `cms-fc22abda2388` 的 full scope 两臂各 116/116 通过、`dependencyProvenance.status=verified`（`.ocf/d2/cms-fc22abda2388/arm-{b,e}/acceptance.json`）；`verify` 本轮退出 0、`status: pass`、manifest 文件 sha256 `68b1a064…`（`.ocf/readme-round/verify-fc22.log`）；browser scope 只在旧快照上跑过——`cms-8ba4ac76fb32` 两臂各 123（`.ocf/d2-browser2-iAY4OP4Y/`）、`f16723e` 快照 B 123 / E 125 且 browser 7/7（`.ocf/d2-browser-lmgpawjh/`）。最新快照 `cms-fc22abda2388` 尚无 browser scope 收据。
- 限制：`full`/`browser` 的前端构建复用宿主已安装的 `node_modules` 与 `packages/*` 依赖，快照冻结的是源码而非依赖，宿主缺依赖即失败关闭；`cms-users` 并发停用竞态的 `unverified` 观测既不计通过也不计失败；工具自身 `formal` 恒 `false`，同作者预演不能充当正式独立签核。

## Stage-2 记录模板（未签署，不可作为门禁输入）

`docs/templates/` 下有三份记录模板，只展示字段结构，全部标注 `unsigned` / `example`，不含任何签署或批准声明（不含已签署或已批准取值）：

| 模板 | kind | 未签署字段 | 被拒原因（节选） |
| --- | --- | --- | --- |
| `docs/templates/stage2-qualification.json` | `stage2-qualification` | `formal:false`、`independentReview.signed:false`、`signedBy:null`、`signedAt:null`、`citations.d2Manifest.sha256:null`、`citations.acceptance:[]` | 非 formal、未签署、未命名评审者、缺 manifest 与两臂 acceptance 哈希 |
| `docs/templates/stage2-budget-approval.json` | `stage2-budget-approval` | `approved:false`、`approvedBy:null`、`approvedAt:null`、`planId:null`、四项 `limits.*` 为 `null` | 未批准、未命名批准人、无 planId、上限非数值 |
| `docs/templates/stage2-provider-freeze.json` | `stage2-provider-freeze` | `frozen:false`、`provider.id:null`、`provider.model:null`、两项单价 `null` | 未冻结、无 provider/model、单价缺失（单价从不从模型名推断） |

三份模板的 `notes` 都写明“未签署，不可作为门禁输入”。判定它们的实际命令：

```sh
node benchmarks/analysis/stage2-records.mjs --kind qualify  --record docs/templates/stage2-qualification.json
node benchmarks/analysis/stage2-records.mjs --kind budget   --record docs/templates/stage2-budget-approval.json --plan <plan.json>
node benchmarks/analysis/stage2-records.mjs --kind provider --record docs/templates/stage2-provider-freeze.json
```

三条命令都退出 `3` 并逐条列出未签署字段（本轮日志 `.ocf/readme-round/records-{qualify,budget,provider}.log`）。把模板当成门禁输入时，`stage2-run --dry-run` 同样退出 `3`：

```sh
node benchmarks/analysis/stage2-run.mjs \
  --manifest benchmarks/snapshots/cms-fc22abda2388/manifest.json \
  --qualification docs/templates/stage2-qualification.json \
  --budget-approval docs/templates/stage2-budget-approval.json \
  --out .ocf/<新目录> --dry-run
```

本轮实测 `.ocf/readme-round/run-dry-gates/`：`d2-manifest` 通过，其余 3 道拒绝，合计 `1/4 gates passed (refused)`，退出 `3`。把 `--provider-freeze docs/templates/stage2-provider-freeze.json` 一并传入时，第一道门禁的 `planStage2` 会先拒绝（`frozen:false`），合计 `0/4`，仍退出 `3`（`.ocf/readme-round/run-dry/`）。模板本身不能让任何门禁通过。

## 分组目录

`prepare` 检查 `benchmarks/apps/arm-b` 与 `benchmarks/apps/arm-e`。目录缺失时，命令仍退出 0，因为契约校验是硬门禁，应用目录属于阻塞项。缺失的目录会记录在 `blockers` 中，并阻止资格验收与评分运行。

## 相关文档

- 实验协议：`benchmark/02-experiment.md`
- 计划与预算：`benchmark/plan.json`
- 运行记录 Schema：`benchmark/run.schema.json`
- 报告模板：`templates/report.md`
- 独立验收套件：`benchmarks/evaluator/README.md`
- 发布门禁：`docs/release-checklist.md`
- Stage-2 未签署记录模板：`docs/templates/stage2-{qualification,budget-approval,provider-freeze}.json`（未签署，不可作为门禁输入）
- 独立验收交接：`docs/independent-review.md`

## 最终本地复验与重放

- `.ocf/sol-v8-final-JgxYBJVg/{m0.log,m0.exit}` 记录 M0 334/334，`.ocf/sol-suite-TgpqUJB1/test:browser-coverage.{log,exit}` 记录浏览器覆盖率回归 11/11，均退出 0。后者目录的契约检查也退出 0，早期覆盖率组合仍为 `below_threshold`（12,481/13,688，91.18%，正反均退出 1）。
- `.ocf/sol-public-B-ctiwmw0u/` 与 `.ocf/sol-public-E-LZZjAvWu/` 的公开资格检查各 71/71，运行及各自 24 个步骤均退出 0。`.ocf/sol-v8-live-m4jAyIsC/` 的 B/E CMS、导航、前端比较、构建和示例覆盖率均退出 0。该轮初始 JS gzip 为 +2.46%，脚本化导航冷态 p95 为 B 328 ms / E 238 ms（−27.44%）。历史首次超限和 INP 样本不足仍有效。独立外部评估、隐藏验收与正式 Stage-2 尚未完成，正式导航门禁仍未通过，运行时 campaign 仍为 `not-formal`。
- `.ocf/sol-v8-final-JgxYBJVg/all/runs.json` 记录 core、cli、create-ocf 和 M0 的采集。最终 10 份报告的正序与逆序日志逐字一致，退出码均为 0，`pass` 为 13,066/13,703（95.35%）。分母是新鲜报告映射到的非琐碎变更行。V8 区间投影到行，再与 Istanbul 报告按行合并。该百分比仅衡量行覆盖率，语句覆盖率不适用。无本地计数点的 `packages/orangeview/src/index.ts`（12 行）单列，该分类不验证依赖模块。两个纯类型模块也单列，日志保留未映射行与零命中行。

在仓库根目录使用当前工作区差异与现有报告重放。命令从 `forward.log` 的 `reports:` 行提取全部输入，显式传递每个 `--report`，并校验两种顺序的退出码和日志。重放需要保留报告及其相对于源文件的新鲜度，命令本身只读取现有证据。

```sh
node --input-type=module <<'NODE'
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const dir = '.ocf/sol-v8-final-JgxYBJVg';
const forward = readFileSync(`${dir}/forward.log`, 'utf8');
const line = forward.split('\n').find((entry) => entry.startsWith('reports: '));
const reports = line.slice('reports: '.length).split(', ').map((entry) => {
  if (!entry.endsWith(' (loaded)')) throw new Error(entry);
  return entry.slice(0, -' (loaded)'.length);
});
for (const [order, paths] of [['forward', reports], ['reverse', [...reports].reverse()]]) {
  const args = paths.flatMap((path) => ['--report', path]);
  const run = spawnSync(process.execPath, ['scripts/changed-coverage.mjs', ...args], { encoding: 'utf8' });
  const expected = readFileSync(`${dir}/${order}.log`, 'utf8');
  if (run.status !== 0 || run.stdout !== expected) {
    throw new Error(`${order}: exit=${run.status}\n${run.stderr}\n${run.stdout.slice(0, 220)}`);
  }
  console.log(`${order}: exit=0, ${run.stdout.split('\n')[2]}`);
}
NODE
```
