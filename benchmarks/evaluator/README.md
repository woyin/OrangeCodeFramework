# 评估器

本目录包含两类评估器。

1. `evaluator.mjs`：M0 离线格式评估器。它只读取合成的响应文件。
2. `cms-suite.mjs`：M4 CMS 黑盒验收套件。它用 HTTP 请求真实 CMS 服务器。

## M0 离线评估器

M0 评估器使用 Node.js 内置模块。两份公开的合成响应验证退出码和报告格式。固定检查要求状态码为 200，并要求响应体包含布尔值 `ready: true`。

```sh
node --test benchmarks/evaluator/evaluator.test.mjs
node benchmarks/evaluator/evaluator.mjs pass
node benchmarks/evaluator/evaluator.mjs fail
```

`pass` 退出码为 0。`fail` 退出码为 1。命令参数不合法时，退出码为 2。两份合成响应的报告均使用 `mode: dry-run` 和 `experimentStatus: NOT_RUN`。正式实验记录使用 `benchmark/run.schema.json`。

正式评估由独立评审者维护 CMS 验收用例及测试数据。冻结时记录评估器提交、镜像摘要和用例权重。实施代理的工作区只挂载公开规范和公开测试。提交后，评估环境通过 API 和浏览器检查各组应用，并记录每条验收项的结果。正式评分需要冻结的评估快照和已批准的实验预算。

## CMS 黑盒验收套件

`cms-suite.mjs` 检查一个已运行的 CMS 服务器。它的依据是 [CMS 规格](../../benchmark/01-cms-spec.md)（草案 0.3.0）与 [Wire 契约](../../benchmark/cms.openapi.json)。套件不导入应用代码，只发 HTTP 请求。

```sh
node benchmarks/evaluator/cms-suite.mjs --base-url http://127.0.0.1:8080
node benchmarks/evaluator/cms-suite.mjs --base-url http://127.0.0.1:8080 --json
node --test benchmarks/evaluator/cms-suite.test.mjs
```

`corepack pnpm test:m0` 同时运行 `evaluator.test.mjs` 和 `cms-suite.test.mjs`。

### 启动前置条件

- 服务器已运行，数据库已完成迁移和种子写入。
- 种子账号与本文件列出的凭据一致，或通过环境变量覆盖。
- 服务器可写。套件会创建并删除自己的分类、文章和会话数据。

### 参数与退出码

| 参数 | 作用 |
| --- | --- |
| `--base-url <url>` | 服务器地址，必需。也可用环境变量 `CMS_BASE_URL`。 |
| `--json` | 关闭 stderr 的人读进度行。stdout 始终输出 JSON 报告。 |
| `--timeout-ms <ms>` | 单请求超时，默认 15000。 |
| `--help` | 显示用法。 |

| 退出码 | 含义 |
| --- | --- |
| 0 | 全部检查通过。 |
| 1 | 至少一项检查失败。 |
| 2 | 参数不合法，或程序自身异常。 |

`--base-url` 接受服务器根地址。套件自动加上 /`api/v1` 前缀；若地址已以 /`api/v1` 结尾，则不再追加。

### 凭据

规格 §2 要求种子至少包含 2 名管理员、2 名编辑、4 名作者和 1 名停用用户。套件为每个角色使用一个账号。默认值与种子一致：

| 角色 | 默认邮箱 | 环境变量前缀 |
| --- | --- | --- |
| 管理员 | `admin@example.com` | `CMS_ADMIN_EMAIL`、`CMS_ADMIN_PASSWORD` |
| 编辑 | `editor@example.com` | `CMS_EDITOR_EMAIL`、`CMS_EDITOR_PASSWORD` |
| 作者 | `author@example.com` | `CMS_AUTHOR_EMAIL`、`CMS_AUTHOR_PASSWORD` |
| 第二名作者 | `author2@example.com` | `CMS_AUTHOR2_EMAIL`、`CMS_AUTHOR2_PASSWORD` |
| 停用账号 | `disabled@example.com` | `CMS_DISABLED_EMAIL`、`CMS_DISABLED_PASSWORD` |

所有默认密码相同：`Benchmark-Passw0rd-1`。可用 `CMS_USER_PASSWORD` 为所有角色设置统一密码。角色专属变量优先于 `CMS_USER_PASSWORD`。

### 报告格式

```json
{
  "schemaVersion": "1.0",
  "status": "pass",
  "baseUrl": "http://127.0.0.1:8080/api/v1",
  "passed": 71,
  "failed": 0,
  "checks": [
    { "id": "CMS-01.01", "name": "Liveness reports process health as application/json with X-Request-ID", "status": "pass" }
  ]
}
```

`detail` 只在有内容时出现。失败时它记录实际状态码、响应片段或断言差异。通过时它记录路径解析结果、排序条数等证据。

### 验收项覆盖

检查编号格式为 `CMS-NN.MM`。前缀对应规格 §6 的验收项。

| 验收项 | 套件检查 | 覆盖内容 |
| --- | --- | --- |
| CMS-01 | 01.01–01.03 | 存活与就绪检查、JSON 结构、X-Request-ID、未知路由的问题对象 |
| CMS-02 | 02.01–02.08 | 登录会话、反枚举（未知邮箱、错误密码、停用账号均为 401 INVALID_CREDENTIALS）、/me、登出与 204、会话吊销、缺少 CSRF 时的登出 |
| CMS-03 | 03.01–03.06 | 公开列表与详情只含 published、草稿与归档返回 404、公开搜索不泄露草稿、匿名可读 |
| CMS-04 | 04.01–04.07 | 匿名 401、作者不能创建或删除分类、编辑不能读用户列表、跨作者读取与写入被拒且版本不变 |
| CMS-05 | 05.01–05.08 | 草稿 v1、authorId 服务端赋值、ETag、严格小写标签、重复标签、非法标签、重复 slug 409、未知分类 404、标题上限、缺少必填字段 |
| CMS-06 | 06.01–06.04 | 缺少 If-Match 428、过期 If-Match 409 VERSION_CONFLICT、正常更新递增版本、并发写一次成功一次冲突且无丢失更新 |
| CMS-07 | 07.01–07.06 | 提交、作者不能自审、编辑发布并写入 publishedAt、非法转换 409、非草稿不可编辑、归档为终态 |
| CMS-08 | 08.01–08.03 | 删除缺 If-Match 428、正确版本删除 204 后 404、删除非草稿 409 ARTICLE_NOT_EDITABLE |
| CMS-09 | 09.01–09.07 | 分类创建、重复 slug 409、控制台与公开列表的形状和排序、更新、使用中删除 409 CATEGORY_IN_USE、删除未使用分类 |
| CMS-11 | 11.01–11.05 | 审计仅管理员可读、受控 action 与 targetType 枚举、timestamp desc 排序、记录本套件产生的动作、失败变更不写成功事件、删除后审计保留 |
| CMS-12 | 12.01–12.06 | tag 与 categoryId 过滤、q 子串不区分大小写、publishedAt desc 加 id asc 排序、分页边界 400、total 与分页无关 |
| CMS-14 | 14.01–14.08 | 缺少或错误 CSRF 皆 403 CSRF_INVALID、非 JSON 415、畸形 JSON 400、未知字段 400、问题对象无内部信息、GET 无副作用、公开正文转义原始 HTML |

原有 HTTP 套件覆盖范围以表格为准。`cms-restart.sh` 可在一次性本机 PostgreSQL 上复用这套检查，并额外运行用户生命周期 API 检查和生产后端重启验证。在仓库根目录运行。将 `B` 替换为 `E` 可检查另一组。

```sh
mkdir -p .ocf
run_dir=$(mktemp -d .ocf/cms-restart-XXXXXXXX)
sh benchmarks/evaluator/cms-restart.sh B "$run_dir/evidence"
```

脚本在一次性 PostgreSQL 实例中验证两名活跃管理员并发停用对方。要求只有一个请求成功，随后从 API 读回并确认仍有一个活跃管理员。

如已安装 `agent-browser` 和浏览器，并在对应组的 `frontend/` 下执行过 `npm run build`，可在命令前加 `CMS_BROWSER_TEST=1`。浏览器验证错误登录后的恢复、键盘跳到正文，以及创建和停用用户。它还检查主要页面在 390 px 视口下的 axe 结果和页面宽度。脚本保存分项退出码、输出和浏览器快照。完整 CMS-13 与独立隐藏验收仍需各自的证据。

### 两种路径写法

`cms.openapi.json` 是权威 wire 契约，路径为 /`health/live`、/`health/ready`、/`me` 和 /`audit`。部分验收文字使用 /`healthz`、/`readyz`、/`auth/me` 和 /`audit-events`。套件先探测 OpenAPI 路径，探测失败后再尝试别名。报告中的 `detail` 记录实际使用的路径。

### 测试

`cms-suite.test.mjs` 启动一个进程内 mock CMS，并调用套件 CLI。

- 符合契约的 mock：全部检查通过，退出码 0。
- 未实现 CSRF 校验的 mock：CMS-02.08、CMS-14.01、CMS-14.02 失败，退出码 1。
- 对非法标签返回 422 的 mock：CMS-05 的多项检查失败，退出码 1。
- 公开接口泄露草稿的 mock：CMS-03 的多项检查失败，退出码 1。
- 不写审计事件的 mock：CMS-11 的检查失败，退出码 1。
- 缺少 `--base-url`：退出码 2。

### 运行限制

- 套件按顺序执行检查。前一项检查创建的数据会供后一项使用。早期失败会导致依赖它的检查一并失败，`detail` 会指出根本原因。
- 每次运行使用一个运行标识后缀（`runId`）生成 slug、标签和搜索词，避免与种子数据或其他运行冲突。
- 套件会消耗登录次数。若目标服务器对登录限流，请先确认阈值。
- 同一服务器上并发运行多个套件实例可能互相影响审计总数与排序断言。请串行运行。
