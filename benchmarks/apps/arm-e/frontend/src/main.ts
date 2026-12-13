import { VueQueryPlugin } from "@tanstack/vue-query";
import { createPinia } from "pinia";
import { createApp, h } from "vue";
import { createRouter, createWebHistory, RouterView } from "vue-router";
import { routes } from "../.ocf/generated/registry";
import AppShell from "./AppShell.vue";
import { useSessionStore } from "./platform/session";

const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: "/", redirect: "/articles" },
    ...routes,
    { path: "/:pathMatch(.*)*", name: "not-found", component: () => import("./NotFoundView.vue") },
  ],
});

// Console routes declare a permission; the guard enforces it before rendering.
router.beforeEach(async (to) => {
  const permission = typeof to.meta.permission === "string" ? to.meta.permission : "";
  if (permission === "") return true;
  const session = useSessionStore();
  await session.restore();
  if (!session.isAuthenticated) {
    return { name: "auth.login", query: { redirect: to.fullPath } };
  }
  if (permission === "console.admin" && !session.isAdmin) {
    return { name: "articles.dashboard" };
  }
  return true;
});

const app = createApp({ render: () => h(AppShell, null, { default: () => h(RouterView) }) });
app.use(createPinia());
app.use(VueQueryPlugin);
app.use(router);
app.mount("#app");
