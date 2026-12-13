import { defineRoute } from "@orangecode/orangeview";

export const publicArticlesRoute = defineRoute({
  id: "public.articles",
  path: "/articles",
  component: () => import("./PublicArticleListView.vue"),
});

export const publicArticleRoute = defineRoute({
  id: "public.article",
  path: "/articles/:slug",
  component: () => import("./PublicArticleDetailView.vue"),
});
