import { defineRoute } from "@orangecode/orangeview";

export const dashboardRoute = defineRoute({
  id: "articles.dashboard",
  path: "/admin",
  permission: "console.read",
  component: () => import("./DashboardView.vue"),
});

export const articlesConsoleRoute = defineRoute({
  id: "articles.console",
  path: "/admin/articles",
  permission: "console.read",
  component: () => import("./ArticleConsoleView.vue"),
});

export const articleCreateRoute = defineRoute({
  id: "articles.create",
  path: "/admin/articles/new",
  permission: "console.read",
  component: () => import("./ArticleEditorView.vue"),
});

export const articleEditRoute = defineRoute({
  id: "articles.edit",
  path: "/admin/articles/:id/edit",
  permission: "console.read",
  component: () => import("./ArticleEditorView.vue"),
});
