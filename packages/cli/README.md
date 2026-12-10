# OCF CLI

从仓库根目录运行以下命令。目标必须位于当前目录下。可以使用空目录，也可以指定尚未创建的目录。

```sh
node packages/cli/ocf.mjs init --stack full --dir .ocf/starter
cd .ocf/starter
node ../../packages/cli/ocf.mjs doctor --json
```

`--stack` 可选 `view`、`serve` 或 `full`。生成的项目都包含 `api/openapi.json` 和 `ocf.config.json`。前端位于 `frontend/`，后端位于 `backend/`。

`doctor` 检查当前目录的配置文件。它报告 Node.js、pnpm、Go 和 Docker 的版本或检测状态。配置决定哪些工具为必需项。退出码 `0` 表示检查通过，`1` 表示缺少必需工具，`2` 表示参数或配置无效，`3` 表示工具内部失败。

## 图谱与生成

在本仓库安装锁定的依赖。扫描 Go 项目前，下载项目锁定的 Go 依赖，再构建独立分析器。

```sh
mkdir -p .ocf/bin
(cd go/analyzer && GOWORK=off go build -mod=readonly -o ../../.ocf/bin/orangecode-go-analyzer ./cmd/orangecode-go-analyzer)
```

以下命令从应用根目录运行。若在本仓库生成应用，`node ../packages/cli/ocf.mjs` 对应该处的 `ocf`。

```sh
ocf scan --json
ocf inspect feature view:articles --json
ocf graph api:listArticles --direction dependents --json
ocf context view:articles --level 3 --budget-bytes 5000 --json
ocf check --json
ocf generate --dry-run --json
ocf generate --json
ocf generate --check --json
ocf impact --base HEAD~1 --head HEAD --json
```

`scan` 输出清单与静态分析生成的图谱。`check` 还检查依赖方向、公开符号和循环。`generate --check` 在生成物缺失或过期时退出 1。Go 生成在 Linux 和 macOS 上通过固定版本的 oapi-codegen 读取已校验的契约。

`impact` 会尝试从 Git 基准提交重建图谱。基准不可用、工作区与目标提交不符、涉及配置等全局输入，或图谱存在未知引用时，输出 `fallbackReason`，提示执行完整验证。
