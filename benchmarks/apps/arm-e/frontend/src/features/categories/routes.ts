import { defineRoute } from "@orangecode/orangeview";

export const categoriesConsoleRoute = defineRoute({
  id: "categories.console",
  path: "/admin/categories",
  permission: "console.read",
  component: () => import("./CategoryConsoleView.vue"),
});
