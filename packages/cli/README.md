# OCF CLI

从仓库根目录运行以下命令。目标必须位于当前目录下。可以使用空目录，也可以指定尚未创建的目录。

```sh
node packages/cli/ocf.mjs init --stack full --dir .ocf/starter
cd .ocf/starter
node ../../packages/cli/ocf.mjs doctor --json
```

`--stack` 可选 `view`、`serve` 或 `full`。生成的项目都包含 `api/openapi.json` 和 `ocf.config.json`。前端位于 `frontend/`，后端位于 `backend/`。

`doctor` 检查当前目录的配置文件。它报告 Node.js、pnpm、Go 和 Docker 的版本或检测状态。配置决定哪些工具为必需项。退出码 `0` 表示检查通过，`1` 表示缺少必需工具，`2` 表示参数或配置无效，`3` 表示工具内部失败。
