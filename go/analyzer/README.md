# Go 静态分析器

分析器读取 Go 模块。它使用 `go/packages`、Go AST 和类型信息生成导入、声明及调用边。结果附带工作区相对路径和源码位置。

在仓库根目录构建本地命令。

```sh
mkdir -p .ocf/bin
(cd go/analyzer && GOWORK=off go build -o ../../.ocf/bin/orangecode-go-analyzer ./cmd/orangecode-go-analyzer)
```

在标准输入提供一份 JSON 记录。字段 `root` 为工作区绝对路径。`backend` 为工作区内 Go 模块的相对路径。`buildTags` 可省略。标准输出返回 `nodes`、`edges` 和 `diagnostics`。例如，以下命令分析后端脚手架。

```sh
node -e 'console.log(JSON.stringify({root:process.cwd(),backend:"packages/create-ocf/templates/serve"}))' |
  .ocf/bin/orangecode-go-analyzer
```

包和声明的标识符可用于查询与策略检查。包节点使用 `package:serve:<importPath>`，并通过 `owns` 边指向源码。文件使用 `file:<path>`。函数使用 `symbol:<path>#<name>`。方法名称含接收者类型。已解析的跨包引用和调用分别生成 `imports` 和 `calls` 边。

分析使用当前 Go 工具链、目标平台和指定构建标签。模块依赖必须已缓存在本机。接口分派、函数值、反射和未参与当前构建的文件带有 `unknown` 证据。分析会报告模块加载和类型检查错误。

```sh
(cd go/analyzer && GOWORK=off go vet ./... && GOWORK=off go test -race ./...)
(cd go/analyzer && GOWORK=off go test -run '^$' -fuzz '^FuzzRelativeBackend$' -fuzztime 2s)
```
