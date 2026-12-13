# 迁移指南：移除 OrangeView（OV-10）与 OrangeServe 逃生口

状态：指南已编写，应用级迁移尚未在基准组应用上执行。OV-10 的"度量迁移成本"仍为 `NOT_RUN`。

本文件覆盖两件事：

1. 从一个应用中移除 `@orangecode/orangeview`，同时保持原生 Vue 3、Vue Router 与 TanStack Query 的运行语义不变。
2. 在 OrangeServe 中注册原生 `http.Handler`，以及把服务从 `orangeserve` 迁移到纯 `net/http`。

两项迁移都以 `specs/03-orangeview.md` 的 OV-10 和 `specs/04-orangeserve.md` 的原生互操作要求为验收依据。

## 1. 移除 OrangeView

### 1.1 目标与验收

目标：删除框架依赖后，应用继续用原生 Vue 生态运行，行为与删除前等价。

验收条件，全部必须成立：

- `vue-tsc --noEmit` 与 `vite build` 退出 0。
- 单元测试与浏览器回归数量与结果同基线一致。
- 构建产物中不再出现 `@orangecode/orangeview` 标识。
- 移除 `features/<id>/feature.json` 后，应用仍能构建和导航。这些文件只服务框架的发现与校验。
- TanStack Query 仍是唯一的服务端数据缓存。不得出现第二套缓存。

### 1.2 先记录基线

移除前在目标应用目录执行并保存输出：

```sh
corepack pnpm --filter <app> typecheck
corepack pnpm --filter <app> test
corepack pnpm --filter <app> build
```

基线记录内容：Vue、Vite、Vue Router、TanStack Query、zod 的锁定版本，构建产物体积，测试数量，浏览器回归结果。

移除后用同一组命令对比。这项对比就是 OV-10 的成本证据。

### 1.3 找出全部引用点

```sh
rg -n "@orangecode/orangeview" --glob '!node_modules'
rg -n "defineOperation|defineRoute|useOperation|useQueryOperation|useMutationOperation" src
rg -n "orangeviewRegistry|\.ocf/generated" vite.config.ts src
```

| 引用点 | 位置 | 移除后替代 |
| --- | --- | --- |
| `defineOperation` | `features/<id>/operations.ts` | 普通 `async` 函数加 zod 校验 |
| `useQueryOperation` | 页面组件 | TanStack `useQuery` |
| `useMutationOperation` | 表单组件 | TanStack `useMutation` |
| `useOperation` | 本地动作组件 | 组件内 `shallowRef` 状态机，或直接使用 `useMutation` |
| `defineRoute` | `features/<id>/routes.ts` | Vue Router 路由记录数组 |
| `orangeviewRegistry` | `vite.config.ts` | 删除插件，改用静态路由表 |
| `.ocf/generated/registry.ts` | 生成目录 | 删除生成物，改用手写路由表 |
| `OperationError` | 错误处理 | 本地错误类型，保留 `code` 与 `requestId` |

### 1.4 逐类等价替换

操作声明。移除前：

```ts
export const listArticles = defineOperation({
  id: "articles.list",
  input: z.undefined(),
  output: articles,
  async execute(_input, { signal }) {
    return api.listArticles({ signal });
  },
});
```

移除后：

```ts
const articles = z.object({ items: z.array(z.object({ id: z.string(), title: z.string() })) });

export async function listArticles(_input?: undefined, options: { signal?: AbortSignal } = {}) {
  const response = await api.listArticles({ signal: options.signal });
  const parsed = articles.safeParse(response);
  if (!parsed.success) throw new OperationError("validation", "INVALID_OUTPUT");
  return parsed.data;
}
listArticles.metadata = { id: "articles.list", effects: ["read"] } as const;
```

保留的三点语义：调用前校验输入、调用后校验输出、取消信号透传。可以丢弃：全局注册表和自动发现。

读取。移除前 `useQueryOperation(listArticles, input)`。移除后：

```ts
useQuery({
  queryKey: ["articles.list", input],
  retry: false,
  queryFn: ({ signal }) => listArticles(input, { signal }),
});
```

写入。移除前 `useMutationOperation(createArticle, { onSuccess })`。移除后必须手工保留三条约束：

```ts
const client = useQueryClient();
let active = false;
const create = useMutation({
  retry: false,
  mutationFn: async (input: CreateInput) => {
    if (active) throw new OperationError("domain", "OPERATION_IN_PROGRESS");
    active = true;
    try {
      return await createArticle(input);
    } finally {
      active = false;
    }
  },
  async onSuccess(data) {
    await client.invalidateQueries({ queryKey: ["articles.list"] });
    onSuccess?.(data);
  },
});
```

路由。移除前 `defineRoute({ id, path, component: () => import(...), permission })`。移除后：

```ts
export const routes = [
  {
    name: "articles.listPage",
    path: "/admin/articles",
    component: () => import("./views/ArticleList.vue"),
    meta: { permission: "articles.read", featureId: "view:articles" },
  },
];
```

生成的路由表结构与 `.ocf/generated/registry.ts` 的形状相同，因此可以直接作为替换基础：把生成内容复制成手写文件，再删除生成目录。

### 1.5 移除依赖与生成物

按顺序执行：

1. 删除 `vite.config.ts` 中的 `orangeviewRegistry` 导入与插件项。
2. 把 `.ocf/generated/registry.ts` 的内容改写为手写路由表。
3. 删除 `.ocf/generated` 目录与构建脚本中对它的引用。
4. 从 `package.json` 删除 `@orangecode/orangeview` 依赖，重新生成锁文件。
5. 删除不再使用的 `routes.ts` 中 `defineRoute` 调用，保留路由表本身。
6. 若同一仓库后端仍使用 OCF，保留 `ocf.config.json` 的后端字段。前端字段是否仍被 CLI 读取，先运行 `ocf doctor --json` 确认，再决定是否删除。

### 1.6 等价性检查清单

| 行为 | 移除前由框架提供 | 原生实现位置 | 验证方式 |
| --- | --- | --- | --- |
| 输入校验先于调用 | `defineOperation` | 函数首行 `safeParse` | 单测：非法输入不触达 HTTP |
| 输出校验 | `defineOperation` | 函数末行 `safeParse` | 单测：伪造响应返回 `INVALID_OUTPUT` |
| 取消传播 | `AbortSignal` 透传 | `queryFn` 的 `signal` | 单测：abort 后请求中止 |
| 写请求单飞 | `useMutationOperation` | 组件内 `active` 标志 | 单测：并发两次第二次抛错 |
| 写请求不重试 | `retry: false` | `useMutation` 配置 | 配置断言 |
| 成功后失效缓存 | `invalidates` | `invalidateQueries` | 单测：mock client 断言调用键 |
| 路由懒加载 | 生成器 | 动态 `import` | 构建产物分块检查 |
| 权限元数据 | `defineRoute` 的 `permission` | `route.meta.permission` | 路由表断言 |
| 无全局注册表副作用 | 无 | 无 | 导入模块两次后无重复注册 |

### 1.7 记录迁移成本（OV-10 要求）

在 `docs/STATUS.md` 中记录下表，作为 OV-10 证据：

| 项目 | 数值 | 证据 |
| --- | --- | --- |
| 涉及文件数 | 待记录 | `git diff --stat` |
| 删除行数 / 新增行数 | 待记录 | `git diff --numstat` |
| 人工工时（分钟） | 待记录 | 计时记录 |
| 遇到的问题 | 待记录 | 问题清单 |
| 移除后测试与浏览器回归 | 待记录 | 命令输出 |

本期只完成了本指南。数值留空表示未测量，不表示 0。

### 1.8 回滚

移除应作为一个独立提交。回滚等于回退该提交，并用 1.2 保存的基线验证恢复。不要在同一次提交中混入其他重构。

## 2. OrangeServe：注册原生 http.Handler

OrangeServe 的 `Registry` 本身实现 `http.Handler`。它与原生 `http.ServeMux` 共用同一个 mux，因此原生处理器、原生中间件和类型化操作可以共存。

```go
mux := http.NewServeMux()
mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
    w.Header().Set("Content-Type", "application/json")
    _, _ = w.Write([]byte("{\"status\":\"ok\"}"))
})

registry := orangeserve.NewRegistry(mux)
if err := orangeserve.Register(registry, orangeserve.Route{
    Method: http.MethodGet,
    Path:   "/articles/{id}",
    Public: true,
}, showArticle); err != nil {
    return err
}

var handler http.Handler = registry
handler = requestLogging(handler)
```

要点：

- 同一个 `mux` 只能注册一次同一路径模式。重复注册会 panic，因此 `Register` 在写入前返回错误。
- 路由模式用 Go 1.22 起的方法与通配符语法，例如 `"GET /articles/{id}"`。
- 类型化操作的 `Bind` 回调中读取路径参数：`r.PathValue("id")`。
- 中间件按 `http.Handler` 包装。授权、日志、请求 ID 中间件可以包在 `registry` 外层，也可以只包某个原生处理器。
- 操作内部使用 `orangeserve.RequestID(ctx)` 获取请求 ID。原生处理器若要拿到同一个 ID，需要自行从中间件写入的 header 或 context 读取。

## 3. 从 OrangeServe 迁移到纯 net/http

### 3.1 先固定基线

```sh
GOWORK=off go build ./...
GOWORK=off go vet ./...
GOWORK=off go test -race ./...
node benchmarks/evaluator/cms-suite.mjs --base-url http://127.0.0.1:8080
```

基线包含单元测试、契约测试和外部验收结果。迁移每一处后重跑同一组命令。

### 3.2 需要手工保留的语义

下表列出 `orangeserve` 提供的语义，以及手写时的等价做法。漏掉任一项都会改变线上行为。

| 语义 | `orangeserve` 的实现 | 手写 `net/http` 的做法 |
| --- | --- | --- |
| 只接受 `application/json` | `JSONBody` 用 `mime.ParseMediaType` 检查 | 处理器开头做同样检查，否则返回 415 |
| 拒绝未知字段、重复成员、尾随值与 `null` | `json.UnmarshalRead` 加 `RejectUnknownMembers(true)` | 同一 API，或自定义解码器；不得退回宽松解码 |
| 请求体上限 | 路由默认 256 KiB | `http.MaxBytesReader`，超出返回 413 |
| 授权先于绑定 | 先调用 `Authorize` 再解码请求体 | 先鉴权再读 body，避免无权限请求消耗解析资源 |
| 错误对象 | `application/problem+json`，含 `type`、`title`、`status`、`code`、`requestId` | 统一错误写入函数，禁止把内部错误文本放进响应 |
| 请求 ID | 中间件生成，回写 `X-Request-ID` | 同样的中间件，注入 context |
| 请求超时 | 路由 `Timeout`，超时返回 504 | `context.WithTimeout` 或 `http.TimeoutHandler` |
| panic 不泄露 | 恢复后返回 500 与通用错误 | 恢复中间件，日志记录堆栈，响应不含堆栈 |
| 204 无响应体 | 不写 body 与 content-type | 同样处理 |
| 事务 | `InTransaction`，成功提交，失败或 panic 回滚 | `BeginTx` 加 `defer` 回滚，panic 时也回滚 |
| 服务器超时 | `NewHTTPServer` 设置读头、读、写、空闲超时 | 手写 `&http.Server{...}` 的同名字段 |
| 优雅关闭 | `Serve` 等待进行中的请求，超时后关闭连接 | `Shutdown(ctx)` 加 `Close()` 兜底 |

现有测试是这套语义的基线：`go/orangeserve/operation_test.go` 覆盖绑定、授权顺序、错误对象与超时；`lifecycle_test.go` 覆盖排空、强制关闭与事务回滚。迁移时把这些断言搬到新处理器上。

### 3.3 迁移顺序

1. 选一个特性，先迁移一个只读操作。跑基线命令。确认契约测试与外部验收无变化。
2. 迁移一个写操作，重点验证 `If-Match`、状态转换与审计写入。
3. 迁移事务边界，确认失败路径回滚。
4. 迁移服务器构造与关闭流程，确认信号处理、排空和强制关闭。
5. 从 `go.mod` 删除 `orangeserve` 依赖，重新生成 `go.sum`，再跑一次完整基线。

每步一个提交。不要在同一步同时迁移多个特性，否则失败时无法归因。

### 3.4 常见错误

- 保留两套 JSON 绑定实现。结果是一个端点校验未知字段，另一个不校验。
- 授权放在解码之后。无权限请求会先消耗解析与数据库资源。
- 错误直接写 `err.Error()`。这会泄露内部信息，并破坏问题对象结构。
- 忘记请求体上限，导致大请求占用内存。
- 用 `server.Close()` 代替 `Shutdown`。进行中的请求会被中断。

### 3.5 记录迁移成本

与 1.7 相同，把文件数、删除与新增行数、工时、遇到的问题写入 `docs/STATUS.md`。这些数值同时是 OS-09 与 OS-10 的证据输入。

## 4. 相关文档

- 前端框架契约：`specs/03-orangeview.md`
- 后端框架契约：`specs/04-orangeserve.md`
- 验收编号：OV-10、OS-09、OS-10
- 示例应用：`examples/full/`
- 发布门禁：`docs/release-checklist.md`
