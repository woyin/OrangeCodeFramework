# OrangeCodeFramework 全栈示例

这个示例用 Vue Router 打开生成的文章路由。Vue 页面通过 OrangeView 执行读取操作。Go 服务用 OrangeServe 注册同一个 OpenAPI 操作。HTTP 响应带有框架生成的请求 ID。

## 构建和运行

从仓库根目录安装锁定依赖，确认 OpenAPI 客户端类型和严格类型检查通过。

```sh
corepack pnpm install --frozen-lockfile --ignore-scripts
corepack pnpm --filter @orangecode/example-full-view check:api
corepack pnpm --filter @orangecode/example-full-view build
(cd examples/full/backend && GOWORK=off go test -race ./...)
```

在两个终端从仓库根目录分别运行下面的命令。浏览器使用 Vite 打印的地址。Vite 将 `/api/` 代理到本机 Go 端口 8080。

```sh
(cd examples/full/backend && GOWORK=off go run ./cmd/server)
corepack pnpm --filter @orangecode/example-full-view dev
```

后端模块在开发阶段通过 `replace` 使用本仓库的 OrangeServe。Node 工作区解析 OrangeView。Vite 插件生成 `frontend/.ocf/generated/registry.ts`。Vue Router 使用该注册表中的延迟加载路由。前端构建先运行 Vite 生成注册表，再执行 `vue-tsc`。

## 浏览器和数据库验证

构建前端后，从仓库根目录执行。浏览器测试启动 Go 和 Vite Preview，打开文章页面，检查标题、列表角色、HTTP JSON 与请求 ID。

```sh
corepack pnpm exec playwright install chromium
corepack pnpm exec playwright test --config examples/full/frontend/tests/playwright.config.ts
```

数据库验证使用测试专用的本地 PostgreSQL。设置 `OCF_TEST_DATABASE_URL` 后，从仓库根目录执行。测试在单一连接内创建临时表，验证提交保留记录和回滚撤销记录。连接关闭后 PostgreSQL 删除临时表。

```sh
(cd examples/full/backend && GOWORK=off go test -race -tags=integration ./tests/integration/...)
```

本地验证使用与 M1 相同的 PostgreSQL 17.12 镜像。该测试不需要改变文章页面使用的内置示例数据。
