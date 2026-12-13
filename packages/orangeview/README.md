# OrangeView 运行时

OrangeView 使用 Vue 3 和 Zod。应用负责注册 Vue Router、提供 HTTP 客户端和创建 QueryClient。

## 定义和执行操作

```ts
import { defineOperation, useOperation } from '@orangecode/orangeview';
import { z } from 'zod';

const getArticle = defineOperation({
  id: 'articles.read',
  httpOperationId: 'getArticle',
  effects: ['read'],
  input: z.string().min(1),
  output: z.object({ title: z.string() }),
  async execute(id, { signal }) {
    return api.getArticle(id, { signal });
  },
});

const { state, execute, cancel, reset } = useOperation(getArticle, { kind: 'read' });
```

`defineOperation` 先校验参数，再调用 `execute`，最后校验返回值。Zod 转换后的输入传给执行函数，转换后的输出传给调用方。直接调用操作时，可传入 `{ signal }`。操作公开只读的 `metadata`。

`metadata` 包含 `id`，并可选择包含 `httpOperationId`、`effects` 和 `invalidates`。`effects` 取 `read`、`write`、`external` 或 `none`；`none` 必须单独使用。`invalidates` 只列操作 ID，可带 `view:` 或 `serve:` 前缀。这些字段与特性清单一致，静态分析直接读取它们。未声明的字段不出现在 `metadata` 中，因此既有调用方无需改动。

`useOperation` 返回只读 Vue ref。状态包括 `idle`、`pending`、`success`、`error` 和 `cancelled`。成功状态包含 `data`，失败状态包含 `error`。执行调用返回数据或拒绝 Promise。读取默认取消旧请求。写入默认拒绝并行调用，并要求显式设置 `abortOnDispose`。已取消的写入仍锁定到执行函数结束。服务端是否已提交写入由服务端决定。需要调整策略时，可为此调用方指定 `concurrency`。

客户端适配器可用 `OperationError` 传递已分类的错误、稳定错误码和请求 ID。对外错误统一采用固定消息。未知错误归为 `unknown`。

## 声明路由

```ts
import { defineRoute } from '@orangecode/orangeview';

export const articleListRoute = defineRoute({
  id: 'articles.listPage',
  path: '/admin/articles',
  component: () => import('./views/ArticleList.vue'),
  permission: 'articles.read',
});
```

`defineRoute` 校验非空 `id`、以 `/` 开头的 `path` 和可选的 `permission`，并返回冻结对象。它不写入任何全局状态。路由 ID 与操作 ID 相互独立；`invalidates` 只引用操作 ID。

把导出的 `defineRoute(...)` 调用放在 `features/<id>/routes.ts`。Vite 插件和静态分析器都从这里自动发现路由。特性清单的 `routes` 只作为显式覆盖。

## 查询缓存

```ts
import { useMutationOperation, useQueryOperation } from '@orangecode/orangeview';

const articles = useQueryOperation(getArticle, id);
const create = useMutationOperation(createArticle, { onSuccess: () => notify() });
```

`useQueryOperation` 是 `useQuery` 的薄适配层。查询键默认为 `[operation.metadata.id, input]`，可用 `queryKey` 覆盖。适配器把 TanStack Query 的取消信号传给操作，并默认 `retry: false`；`retry`、`enabled` 和 `staleTime` 可按调用覆盖。

`useMutationOperation` 是 `useMutation` 的薄适配层。它默认 `retry: false`，并保持单次写入：并发调用以 `OPERATION_IN_PROGRESS` 拒绝，除非设置 `allowConcurrent: true`。写入成功后，它用 `useQueryClient()` 使 `operation.metadata.invalidates` 声明的查询键失效，并去掉可选的 `view:` 或 `serve:` 前缀。`onSuccess` 在失效完成后运行。

原生 `operationQueryOptions` 和 `invalidateOperationQueries` 仍可用。应用的 QueryClient 管理缓存和失效。

## 本地验证

```sh
corepack pnpm --filter @orangecode/orangeview typecheck
corepack pnpm --filter @orangecode/orangeview coverage
```

## Vite 路由清单

从构建专用入口导入插件。在 `frontend/vite.config.ts` 中声明应用工作区。

```ts
import { fileURLToPath } from 'node:url';
import vue from '@vitejs/plugin-vue';
import { orangeviewRegistry } from '@orangecode/orangeview/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [vue(), orangeviewRegistry({
    workspaceRoot: fileURLToPath(new URL('..', import.meta.url)),
  })],
});
```

从 `frontend/.ocf/generated/registry.ts` 导入 `routes` 和 `operations`。把路由交给应用自己的 Vue Router。开发服务器会在 `feature.json` 或 `routes.ts` 新增、改变或删除后重新生成文件。生产构建也会检查清单，并让路由组件按需加载。若流水线先运行 `vue-tsc`，先从应用工作区运行 `ocf generate`，确保类型检查可读取生成文件。

特性清单省略 `routes` 时，插件读取同目录的 `routes.ts`。只接受导出的 `defineRoute(...)` 调用，且 `id`、`path` 和 `permission` 必须是字符串字面量，`component` 必须是对相对路径的惰性导入。无法静态读取的定义会报告明确错误，不会静默跳过。同一特性声明了 `routes` 时，以清单为准。

项目的浏览器代码从 `@orangecode/orangeview` 导入运行时。Vite 插件使用独立的构建入口。
