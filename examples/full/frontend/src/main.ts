import { createApp, h } from "vue";
import { createRouter, createWebHistory, RouterView } from "vue-router";
import { routes } from "../.ocf/generated/registry";

const router = createRouter({
  history: createWebHistory(),
  routes: [{ path: "/", redirect: "/articles" }, ...routes],
});

createApp({ render: () => h(RouterView) }).use(router).mount("#app");
