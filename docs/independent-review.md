# 独立验收与 Stage-2 资格交接

本文件说明外部评审者需要检查什么、如何复现，以及什么才算签署。当前状态：**未签署**。

## 当前产物

| 产物 | 路径 | 状态 |
| --- | --- | --- |
| CMS 冻结快照 | `benchmarks/snapshots/cms-50628edc7ac3/` | 已冻结，源提交 `50628ed`；含 B/E 应用、OrangeServe、orangeview、core、依赖来源记录、两臂焦点修复与 axe 依赖 |
| 快照 manifest | 同上 `manifest.json` | 逐文件 sha256；旧快照 `cms-deb3e2afb373` 保留 |
| full scope 预演 | `.ocf/d2-freeze2-bc645fd9b08b/arm-{B,E}/acceptance.json` | 均 `status=pass`，`formal:false` |
| 独立验收工具 | `benchmarks/evaluator/{freeze,independent}.mjs` | 已实现，15 项测试通过 |
| B/E 预演记录 | `.ocf/d2-accept-keaJd7k1/arm-{B,E}/acceptance.json` | 各 71/71，`formal:false` |
| Stage-2 计划 | `benchmarks/analysis/stage2-plan.mjs` | 102 cell，确定性 |
| Stage-2 门禁 | `benchmarks/analysis/stage2-run.mjs` | 4 道门禁，缺 3 道即拒绝 |

## 复现命令

```sh
node benchmarks/evaluator/independent.mjs \
  --manifest benchmarks/snapshots/cms-50628edc7ac3/manifest.json \
  --arm B --scope browser --out .ocf/review-B   # full 的后端套件 + Playwright 浏览器流程
node benchmarks/analysis/stage2-plan.mjs \
  --manifest benchmarks/snapshots/cms-fc22abda2388/manifest.json \
  --out .ocf/review-plan --json
node benchmarks/analysis/stage2-run.mjs \
  --manifest benchmarks/snapshots/cms-fc22abda2388/manifest.json \
  --qualification <签署记录> --budget-approval <批准记录> \
  --provider-module <宿主模块> --out .ocf/review-run --dry-run
```

## 评审者必须确认

0. 用 `node benchmarks/analysis/stage2-qualify.mjs build --acceptance <B> --acceptance <E> --manifest <manifest> --out <dir>` 生成未签署 draft，核对其中 acceptance 与 manifest 哈希；再用 `verify --draft <draft> --signed <签署记录>` 校验签署。
1. 快照哈希与 manifest 一致，且解包目录位于仓库之外。
2. 隐藏夹具不在被测工作区内，评审者独立持有隐藏用例。
3. `acceptance.json` 的 `formal` 只能由签署流程改为 `true`，工具自身恒输出 `false`。
3a. `--scope full` 与 `--scope browser` 的前端构建复用宿主依赖，评审者须确认宿主的 `node_modules` 与 `packages/*` 依赖来源可审计；依赖未随快照冻结是已知限制。
3b. `--scope browser` 的 7 条流程必须全部通过；`cms-users` 并发停用竞态产生的 `unverified` 观测既不计通过也不计失败，评审者应单独复核其条数。
3c. `a11y` 小节是 CMS-13 的部分检查（`partial:true`）：6 个关键页面执行 axe-core，serious/critical 违规即失败，另含可访问名称、Tab 顺序、无效提交焦点恢复与移动端溢出；22–28 项通过不等于 CMS-13 通过，人工 WCAG 审核、屏幕阅读器、键盘陷阱与缩放仍未验证。
4. Stage-2 资格记录须为 `kind: stage2-qualification`、`formal: true`、`independentReview.signed: true`，并覆盖 B 与 E。
5. 预算批准记录须引用计划 id，且金额与上限一致。
6. 模型与单价已冻结；未冻结时 Stage-2 必须继续拒绝。

## 边界

本仓库作者与工具作者相同，预演结果不构成独立签核。未获得外部签署前，Stage-2 保持 `NOT_RUN`，`stage2-run` 按设计以退出码 3 拒绝执行。
