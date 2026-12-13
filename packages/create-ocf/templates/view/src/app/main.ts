import { createApp } from "vue";
import { createRouter, createWebHistory } from "vue-router";
import { ArticleListView } from "../features/articles";
import type { ArticleSource } from "../features/articles";
import App from "./App.vue";

const source: ArticleSource =
  import.meta.env.VITE_OCF_API === "1" ? "api" : "fixture";
const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  routes: [
    { path: "/", redirect: "/articles" },
    { path: "/articles", component: ArticleListView, props: { source } },
  ],
});

createApp(App).use(router).mount("#app");
