import { defineRoute } from "@orangecode/orangeview";

export const loginRoute = defineRoute({
  id: "auth.login",
  path: "/login",
  component: () => import("./LoginView.vue"),
});

export const usersRoute = defineRoute({
  id: "auth.users",
  path: "/admin/users",
  permission: "console.admin",
  component: () => import("./UsersView.vue"),
});

export const auditRoute = defineRoute({
  id: "auth.audit",
  path: "/admin/audit",
  permission: "console.admin",
  component: () => import("./AuditView.vue"),
});
