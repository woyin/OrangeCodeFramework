# OrangeServe Go 运行时

OrangeServe 使用 Go 1.27 的 `net/http`、`context` 和 `database/sql`。模块可独立构建。模块路径 `example.com/orangecode/orangeserve` 用于本地开发。

应用通过 `Bind` 解析输入。对 JSON 请求可使用 `JSONBody`。它要求 `application/json`，拒绝未知字段、重复字段、尾随值和 `null`。路由的默认请求体上限为 256 KiB。用 `Validate` 检查必填值、枚举和领域约束。

```go
mux := http.NewServeMux()
mux.HandleFunc("GET /health", health)
registry := orangeserve.NewRegistry(mux)
operation := orangeserve.Operation[CreateInput, Article]{
    ID:        "articles.create",
    Bind:      orangeserve.JSONBody[CreateInput],
    Authorize: requireEditor,
    Validate:  validateCreate,
    Execute:   articleService.Create,
}
err := orangeserve.Register(registry, orangeserve.Route{
    Method:        http.MethodPost,
    Path:          "/articles",
    SuccessStatus: http.StatusCreated,
}, operation)
```

处理注册错误后，将 `registry` 作为 `http.Handler` 交给原生服务器。需要 OpenAPI 路径参数时，在 `Bind` 中读取 `r.PathValue`。保留原生 `mux.Handle` 可直接注册其他处理器。

操作明确选择 `Authorize` 或 `Route.Public`。授权回调先于请求体解析。服务函数负责需要业务数据的权限判断。操作可返回 `ErrUnauthorized`、`ErrConflict` 等错误标识。可用标准 Go 错误包装保留原因。HTTP 响应只包含安全的错误类型、状态、代码和服务端请求 ID。可选的 `Route.Logger` 记录请求 ID、操作 ID、状态和耗时。

`NewHTTPServer` 返回配置了读写超时的标准 HTTP 服务器。`Serve` 接收监听器和生命周期上下文，在取消后停止接收连接并等待进行中的请求。超过关闭时限后，它关闭尚未完成的连接。业务服务可通过 `InTransaction` 显式创建事务。回调成功时提交，失败或发生 panic 时回滚。

```sh
GOWORK=off go test -race -cover ./...
GOWORK=off go vet ./...
GOWORK=off go test -run '^$' -fuzz FuzzJSONOperation -fuzztime 3s
```
