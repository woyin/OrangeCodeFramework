import { defineOperation } from "@orangecode/orangeview";
import { z } from "zod";
import { apiRequest, queryString } from "../../platform/api";
import { categorySchema, pageSchema, publicArticleSchema } from "../../platform/schema";

/** Anonymous catalog page with search, category filter and pagination. */
export const listPublicArticles = defineOperation({
  id: "public.articles.list",
  httpOperationId: "listPublicArticles",
  effects: ["read"],
  input: z.object({
    page: z.number().int().min(1),
    pageSize: z.number().int().min(1).max(100),
    q: z.string().optional(),
    categoryId: z.string().optional(),
  }),
  output: pageSchema(publicArticleSchema),
  async execute(input, { signal }) {
    return apiRequest(`/public/articles${queryString({ ...input })}`, { signal });
  },
});

/** One published article by slug. A missing article surfaces as NOT_FOUND. */
export const getPublicArticle = defineOperation({
  id: "public.articles.get",
  httpOperationId: "getPublicArticle",
  effects: ["read"],
  input: z.object({ slug: z.string().min(1) }),
  output: publicArticleSchema,
  async execute(input, { signal }) {
    return apiRequest(`/public/articles/${encodeURIComponent(input.slug)}`, { signal });
  },
});

/** Category options for the public filter control. */
export const listPublicCategories = defineOperation({
  id: "public.categories.list",
  httpOperationId: "listPublicCategories",
  effects: ["read"],
  input: z.object({ page: z.number().int().min(1), pageSize: z.number().int().min(1).max(100) }),
  output: pageSchema(categorySchema),
  async execute(input, { signal }) {
    return apiRequest(`/public/categories${queryString({ ...input })}`, { signal });
  },
});
