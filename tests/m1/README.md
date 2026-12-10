# M1 脚手架集成测试

需要仓库固定版本的 Node.js、Go 和 pnpm，以及可运行 Linux 容器的 Docker。首次安装需要访问包、浏览器和镜像仓库。

```sh
corepack pnpm install --frozen-lockfile --ignore-scripts
corepack pnpm exec playwright install chromium
corepack pnpm exec playwright test --config tests/m1/playwright.config.mjs
```

Linux 环境缺少 Chromium 系统依赖时，使用 `corepack pnpm exec playwright install --with-deps chromium` 安装。Playwright 版本由根锁文件固定。PostgreSQL 使用固定摘要的官方 17.12 Alpine 镜像。镜像索引包含 Linux amd64 和 arm64。 [Playwright 安装文档](https://playwright.dev/docs/intro) · [PostgreSQL 官方镜像](https://hub.docker.com/_/postgres)

测试通过 `ocf init` 分别生成 Vue、Go 和全栈项目。Vue 测试使用锁文件安装依赖，检查生成类型，运行单元测试并构建项目。随后在 Chromium 中读取页面。Go 测试构建本机程序并检查 HTTP 响应。全栈测试先迁移 PostgreSQL 和填充种子。它通过页面访问接口，再用 `psql` 更新数据库中的标题。刷新后，页面必须显示新标题。两个后端场景均按生成项目的 OpenAPI 校验实际 HTTP 响应。

应用和数据库端口只监听本机环回地址。每次运行使用临时项目和一次性容器。浏览器失败截图、轨迹和 Go 进程覆盖率原始数据位于 `.ocf/m1-playwright/`。可以对其中的 `go-coverage` 目录运行 `go tool covdata percent -i=<目录>`，查看执行过的 Go 包的覆盖率。
