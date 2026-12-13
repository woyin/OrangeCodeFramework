# 基准分析目录（M6 / M7 证据）

本目录存放基准测试脚手架的**实测收据**和**合成夹具**。最新本地复验为 M0 334/334、浏览器覆盖率回归 11/11、B/E 公开资格各 71/71，组合报告的变更行覆盖率为 13,066/13,703（95.35%），达到 95% 目标。评分、独立外部评估与正式运行时实验仍待完成。最近一次真实运行时 campaign 为 `not-formal`，正式前端导航门禁仍未通过。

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

## 分组目录

`prepare` 检查 `benchmarks/apps/arm-b` 与 `benchmarks/apps/arm-e`。目录缺失时，命令仍退出 0，因为契约校验是硬门禁，应用目录属于阻塞项。缺失的目录会记录在 `blockers` 中，并阻止资格验收与评分运行。

## 相关文档

- 实验协议：`benchmark/02-experiment.md`
- 计划与预算：`benchmark/plan.json`
- 运行记录 Schema：`benchmark/run.schema.json`
- 报告模板：`templates/report.md`
- 独立验收套件：`benchmarks/evaluator/README.md`
- 发布门禁：`docs/release-checklist.md`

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
