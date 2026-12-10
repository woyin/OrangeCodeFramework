# 评估器离线验证

M0 评估器使用 Node.js 内置模块。两份公开的合成响应验证退出码和报告格式。固定检查要求状态码为 200，并要求响应体包含布尔值 `ready: true`。

```sh
node --test benchmarks/evaluator/evaluator.test.mjs
node benchmarks/evaluator/evaluator.mjs pass
node benchmarks/evaluator/evaluator.mjs fail
```

`pass` 退出码为 0。`fail` 退出码为 1。命令参数不合法时，退出码为 2。两份合成响应的报告均使用 `mode: dry-run` 和 `experimentStatus: NOT_RUN`。正式实验记录使用 `benchmark/run.schema.json`。

正式评估由独立评审者维护 CMS 验收用例及测试数据。冻结时记录评估器提交、镜像摘要和用例权重。实施代理的工作区只挂载公开规范和公开测试。提交后，评估环境通过 API 和浏览器检查各组应用，并记录每条验收项的结果。正式评分需要冻结的评估快照和已批准的实验预算。
