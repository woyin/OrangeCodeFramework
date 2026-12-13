# Arm E — OrangeView + OrangeServe + OrangeCore 全栈 CMS

本目录是 M4 主治疗组 E 的实现。后端实现 `benchmark/cms.openapi.json` 的全部 22 个操作。前端使用 Vue 3、Vite、Vue Router、Pinia、TanStack Query、Zod 和 OrangeView。验收以 `benchmarks/evaluator/cms-suite.mjs` 的黑盒检查为准。

## 目录结构

```text
benchmarks/apps/arm-e/
├── ocf.config.json            OCF 项目配置（stack=full）
├── api/openapi.json           benchmark/cms.openapi.json 的逐字节副本
├── backend/                   Go 模块 example.com/orangecode/arm-e（go 1.27.5）
│   ├── cmd/server/            migrate、seed 和默认 HTTP 服务
│   ├── internal/platform/     配置、数据库、问题对象、会话、校验、审计
│   └── internal/features/*/   六个 serve 特性及其 feature.json
└── frontend/                  Vue 3 应用
    ├── src/platform/          API 传输、Zod 线格式、Pinia 会话、错误消息
    └── src/features/*/        四个 view 特性、routes.ts、operations.ts、feature.json
```

后端通过本地 Go 模块替换直接使用仓库中的 `go/orangeserve`。

## 前置条件

- Go 1.27.5（`go version`）。
- Node.js 26 与 npm（前端依赖用 npm 安装，因为本目录不在 pnpm 工作区内）。
- Docker，用于临时 PostgreSQL 17.12。

## 后端

```sh
cd benchmarks/apps/arm-e/backend

export DATABASE_URL='postgres://ocf:ocf@127.0.0.1:55433/ocf?sslmode=disable'
export OCF_ADDR=127.0.0.1:8080
export ALLOW_INSECURE_COOKIE=1        # 仅在纯 HTTP 本地环境设置

GOWORK=off go build ./...
GOWORK=off go vet ./...
GOWORK=off go test -race ./...

GOWORK=off go run ./cmd/server migrate
GOWORK=off go run ./cmd/server seed
GOWORK=off go run ./cmd/server        # 默认子命令：HTTP 服务
```

环境变量：

| 变量 | 作用 |
| --- | --- |
| `DATABASE_URL` | 必填，PostgreSQL 连接串。 |
| `ADDR` / `OCF_ADDR` | 监听地址，默认 `127.0.0.1:8080`。 |
| `ALLOW_INSECURE_COOKIE` | 设为 `1` 时省略会话 Cookie 的 `Secure` 属性。生产环境不要设置。 |
| `CMS_SEED_PASSWORD` | 覆盖全部种子账号口令，默认与评估器一致。 |

`migrate` 幂等，可重复执行。`seed` 使用固定 UUID 并只插入缺失行，因此重复执行不改变已有账号。

### 种子账号

| 角色 | 邮箱 | 状态 |
| --- | --- | --- |
| admin | `admin@example.com` | active |
| admin | `admin2@example.com` | active |
| editor | `editor@example.com` | active |
| editor | `editor2@example.com` | active |
| author | `author@example.com`、`author2@example.com`、`author3@example.com`、`author4@example.com` | active |
| author | `disabled@example.com` | disabled |

全部种子账号共用同一口令（`CMS_SEED_PASSWORD`，默认值与 `benchmarks/evaluator/cms-suite.mjs` 的默认口令相同）。口令使用 Argon2id（m=19456 KiB、t=2、p=1、salt 16 字节、key 32 字节）存储。

### 安全与契约要点

- 会话保存在数据库，只存令牌的 SHA-256；Cookie `ocf_session` 为 `HttpOnly`、`SameSite=Lax`，生产环境加 `Secure`。
- 登录对未知邮箱、错误口令和停用账号统一返回 `401 INVALID_CREDENTIALS`，并对未知邮箱执行一次哑校验以抑制时序差异。
- 全部认证写操作要求 `X-CSRF-Token`，与会话绑定；缺失或错误返回 `403 CSRF_INVALID`。
- 文章写操作要求 `If-Match` 引号版本：缺失 `428`，语法错误 `400`，过期 `409 VERSION_CONFLICT`；更新使用 `UPDATE ... WHERE version = $n` 原子判版本。
- 授权作者只能访问自己的文章，越权读取或写入返回 `404 NOT_FOUND`，避免存在性泄露。
- 所有失败响应为 `application/problem+json`，含 `type,title,status,code,requestId`（可选 `detail`）与 `X-Request-ID` 响应头。
- 审计事件与变更写在同一事务；被拒绝的变更不写成功事件；删除文章后审计保留。

## 前端

```sh
cd benchmarks/apps/arm-e/frontend

npm install
npm run build          # vite build && vue-tsc --noEmit
npm run typecheck      # vue-tsc --noEmit
```

开发或预览时，Vite 把 `/api/` 代理到后端（`xfwd: true` 转发公共主机名，供登录来源校验使用）。

```sh
OCF_API_ORIGIN=http://127.0.0.1:8080 npx vite dev --host 127.0.0.1 --port 5173
OCF_API_ORIGIN=http://127.0.0.1:8080 npx vite preview --host 127.0.0.1 --port 4173
```

`vite build` 通过 `orangeviewRegistry` 插件生成 `frontend/.ocf/generated/registry.ts`。Vue Router 使用该注册表中的路由，因此必须先构建设置文件，再运行 `vue-tsc`。

页面：`/`（重定向到 `/articles`）、`/articles`、`/articles/:slug`、`/login`、`/admin/articles`、`/admin/articles/new`、`/admin/articles/:id/edit`、`/admin/categories`、`/admin/users`、`/admin/audit`。

## 架构检查

```sh
cd benchmarks/apps/arm-e
node ../../../packages/cli/ocf.mjs check --json
```

结果必须为 `status: "pass"` 且退出码 0。检查项包括：6 个 serve 特性清单与 4 个 view 特性清单符合 `contracts/feature.schema.json` v1.1、操作 ID 在 OpenAPI 中存在、跨特性引用已声明（`view:articles` 依赖 `view:categories`）、无循环依赖。分析器的 `OCF-GRAPH-TS-UNKNOWN` 警告只表示无法静态解析的外部调用（zod、fetch、全局 `RouterLink` 等），不是错误。

## 端到端验收

从仓库根目录执行。

```sh
docker rm -f arm-e-pg >/dev/null 2>&1 || true
docker run -d --name arm-e-pg \
  -e POSTGRES_PASSWORD=ocf -e POSTGRES_USER=ocf -e POSTGRES_DB=ocf \
  -p 55433:5432 postgres:17.12
until docker exec arm-e-pg pg_isready -U ocf -d ocf >/dev/null 2>&1; do sleep 0.5; done

export DATABASE_URL='postgres://ocf:ocf@127.0.0.1:55433/ocf?sslmode=disable'
(cd benchmarks/apps/arm-e/backend && GOWORK=off go run ./cmd/server migrate)
(cd benchmarks/apps/arm-e/backend && GOWORK=off go run ./cmd/server seed)

(cd benchmarks/apps/arm-e/backend && OCF_ADDR=127.0.0.1:18080 ALLOW_INSECURE_COOKIE=1 \
  GOWORK=off go run ./cmd/server &)
until curl -sf http://127.0.0.1:18080/api/v1/health/ready >/dev/null; do sleep 0.3; done

node benchmarks/evaluator/cms-suite.mjs --base-url http://127.0.0.1:18080 --json
echo "suite exit: $?"

docker rm -f arm-e-pg
```

验收通过标准：报告 `status: "pass"`、`passed: 71`、`failed: 0`，退出码 0。

## 已执行的验证

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 严格编译与静态检查 | `GOWORK=off go vet ./...` | 通过 |
| 单元测试（含竞态） | `GOWORK=off go test -race ./...` | 通过（platform、auth、articles、public） |
| 架构与清单检查 | `node ../../../packages/cli/ocf.mjs check --json` | `status: pass`，0 个错误，退出码 0 |
| 前端类型检查 | `npx vue-tsc --noEmit` | 退出码 0 |
| 前端生产构建 | `npx vite build` | 退出码 0 |
| 黑盒验收 | `node benchmarks/evaluator/cms-suite.mjs --base-url … --json` | `passed: 71`，`failed: 0`，退出码 0 |
