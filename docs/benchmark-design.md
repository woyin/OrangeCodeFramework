# CMS 对照实验设计与冻结检查

M0 已核对上游能力和候选包的版本元数据。各组应用、独立验收、正式实验均为待办。正式实验状态为 `NOT RUN`。实验协议、默认参数、业务行为分别以 [实验协议](../benchmark/02-experiment.md)、[计划](../benchmark/plan.json) 和 [CMS 规范](../benchmark/01-cms-spec.md) 为准。

## 对照组

| 组别 | 前端 | 后端 | 用途 |
| --- | --- | --- | --- |
| A | Vue 3、Vite、Vue Router 的常规脚手架 | Gin 常规脚手架 | 描述常规起点 |
| B | Vue 3、Vite、Vue Router，按需使用 Pinia 或 TanStack | Gin，按功能模块组织，显式组装依赖 | 主要对照 |
| C | OrangeView | B 的 Gin 后端 | 衡量前端替换的影响 |
| D | B 的 Vue 前端 | OrangeServe | 衡量后端替换的影响 |
| E | OrangeView | OrangeServe | 主要实验组 |
| F | Nuxt 客户端渲染与静态部署 | chi 和标准库中间件 | 补充生态对照 |

A 至 F 使用相同 CMS 行为和安全验收。B 至 E 必须全部通过资格验收。B 可使用 Vue 官方开发工具、语言服务、原生搜索、代码生成、校验库和常用代理工具。冻结前比较 B 与 E 的质量门禁、公开文档、OpenAPI 生成、UI 基础组件、数据库和执行上限，记录实质差异。C 应复用 B 的后端快照，D 应复用 B 的前端快照。运行同一外部套件，核对混搭组的 HTTP 契约和行为。

Vue 的官方工具支持 Vite 和原生单文件组件。命令行使用 `vue-tsc` 检查组件类型。Vue Router 处理客户端路由。Pinia 按需管理跨页面状态。Gin 提供路由组和请求绑定。OrangeServe 可使用 Go 1.22 起提供的标准库方法匹配和通配符路由。 [Vue 工具链](https://vuejs.org/guide/scaling-up/tooling) · [Vue Router](https://router.vuejs.org/installation.html) · [Pinia](https://pinia.vuejs.org/introduction.html) · [Gin](https://gin-gonic.com/en/docs/quickstart/) · [Go ServeMux](https://go.dev/blog/routing-enhancements)

F 使用 `ssr: false` 和 `nuxt generate`，静态部署 `.output/public/`。验证首次访问、直接打开嵌套路由和页面内导航。API 请求由独立的 chi 服务处理。chi 兼容 `net/http` 的处理器和中间件接口。 [Nuxt 渲染模式](https://nuxt.com/docs/4.x/guide/concepts/rendering#deploying-a-static-client-rendered-app) · [chi](https://github.com/go-chi/chi)

## 版本候选核对

候选用于验证兼容范围。以实际构建的锁文件为准。共享的 Vue、Vite 和工具链版本与框架 ADR 对齐。冻结前运行 B、C、D、E 的完整资格验收；如果纳入 F，也运行 F 的完整资格验收。

| 组件 | 已核对的版本 | 上游声明 |
| --- | --- | --- |
| Vue | `3.5.39` | MIT。 [npm 元数据](https://registry.npmjs.org/vue/3.5.39) |
| Vite | `8.0.16` | MIT。Node 范围为 `^20.19.0 \|\| >=22.12.0`。 [npm 元数据](https://registry.npmjs.org/vite/8.0.16) |
| Vue Router | `4.6.4` | MIT。Vue 范围为 `^3.5.0`。 [npm 元数据](https://registry.npmjs.org/vue-router/4.6.4) |
| Pinia | `3.0.4` | MIT。Vue 范围为 `^3.5.11`。 [npm 元数据](https://registry.npmjs.org/pinia/3.0.4) |
| Gin | `v1.12.0` | MIT。模块声明 Go `1.25.0`。 [go.mod](https://raw.githubusercontent.com/gin-gonic/gin/v1.12.0/go.mod) · [许可证](https://raw.githubusercontent.com/gin-gonic/gin/v1.12.0/LICENSE) |
| Nuxt | `4.4.8` | MIT。Node 范围包含 `^24.11.0`，覆盖本机的 `24.14.1`。 [npm 元数据](https://registry.npmjs.org/nuxt/4.4.8) |
| chi | `v5.5.0` | MIT。模块声明 Go `1.24`。 [go.mod](https://raw.githubusercontent.com/go-chi/chi/v5.5.0/go.mod) · [许可证](https://raw.githubusercontent.com/go-chi/chi/v5.5.0/LICENSE) |

Nuxt `4.7.1` 的 Node 24 范围从 `24.15.0` 开始。若锁定 Node `24.14.1`，F 组应选用支持这一版本的 Nuxt，并通过依赖漏洞检查。初步许可证核对覆盖表中的直属候选。最终检查以锁文件中的实际直接依赖、传递依赖、镜像和交付工件为准。 [Nuxt 4.7.1 npm 元数据](https://registry.npmjs.org/nuxt/4.7.1)

## 独立评估与冻结检查

| ID | 冻结前的工作 | 验收证据 |
| --- | --- | --- |
| B1 | 由独立评估负责人维护单独的只读评估仓库与容器。给执行代理提供公开规范和公开冒烟测试。给每次运行分配独立工作区与测试数据库。 | 记录评估负责人、审查结果、评估器提交和镜像摘要。用执行代理的权限验证其无法访问隐藏用例、其他组的实现和评估数据。记录已知泄漏风险。 |
| B2 | 将 15 项 CMS 验收编号映射到外部 API、浏览器、安全和回归检查。预先确定权重、关键失败、反馈范围和退出码。 | 保存验收映射、公开测试命令以及独立评估产物。评估器用已知成功和失败的夹具核对两条路径。M0 公开合成夹具只验证框架骨架。 |
| B3 | 固定合同、脚手架与合格 CMS 快照。记录工具、浏览器、数据库、镜像、依赖锁和生成器。比较从相同数据种子部署后的 CMS 行为。 | 保存各组提交、锁文件摘要、数据库种子摘要、框架能力、脚手架大小、文档上下文大小和资格结果。保存独立构建及失败记录。 |
| B4 | 由项目负责人批准实际费用上限和工具访问。预先确定 E1、E2、E3 的任务、变体、配对区组、重复、随机种子、资源和重试政策。 | 保存批准记录。正式实验清单包含模型与设置、代理运行器版本、工具、公共提示词、硬件、网络策略、时间和调用上限、令牌可用性和故障分类。 |
| B5 | 在试运行后冻结主要端点、聚合规则、置信区间方法、性能负载和门槛。记录分组标识可见性。 | 为清单生成实验 ID 和摘要。锁定分析版本和随机种子。试运行数据单独标记。冻结后修改生成新的实验 ID。 |
| B6 | 保存原始结果、用量来源、环境、命令、状态、质量数据和评估证据。导出前脱敏。 | 验证导出数据符合 [运行记录契约](../benchmark/run.schema.json)。缺失数据记录原因。只对合格组运行生产负载并生成复现报告。 |

正式运行需要实际模型与用量访问、负责人批准预算，以及独立验收快照。合成夹具可校验本地评估器的通过和失败路径。候选版本核对与合成测试均不提供框架收益数据。
