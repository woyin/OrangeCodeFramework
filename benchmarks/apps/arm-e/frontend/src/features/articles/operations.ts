import { defineOperation } from "@orangecode/orangeview";
import { z } from "zod";
import { apiRequest, queryString } from "../../platform/api";
import { articleInputSchema, articleSchema, pageSchema, statusSchema } from "../../platform/schema";

export const listArticles = defineOperation({
  id: "articles.list",
  httpOperationId: "listArticles",
  effects: ["read"],
  input: z.object({
    page: z.number().int().min(1),
    pageSize: z.number().int().min(1).max(100),
    status: statusSchema.optional(),
    q: z.string().optional(),
    categoryId: z.string().optional(),
  }),
  output: pageSchema(articleSchema),
  async execute(input, { signal }) {
    return apiRequest(`/articles${queryString({ ...input })}`, { signal });
  },
});

export const getArticle = defineOperation({
  id: "articles.get",
  httpOperationId: "getArticle",
  effects: ["read"],
  input: z.object({ id: z.string().min(1) }),
  output: articleSchema,
  async execute(input, { signal }) {
    return apiRequest(`/articles/${encodeURIComponent(input.id)}`, { signal });
  },
});

export const createArticle = defineOperation({
  id: "articles.create",
  httpOperationId: "createArticle",
  effects: ["write"],
  invalidates: ["articles.list"],
  input: articleInputSchema,
  output: articleSchema,
  async execute(input, { signal }) {
    return apiRequest("/articles", { method: "POST", body: input, signal });
  },
});

export const updateArticle = defineOperation({
  id: "articles.update",
  httpOperationId: "updateArticle",
  effects: ["write"],
  invalidates: ["articles.list", "articles.get"],
  input: z.object({ id: z.string().min(1), ifMatch: z.number().int().min(1), body: articleInputSchema }),
  output: articleSchema,
  async execute(input, { signal }) {
    return apiRequest(`/articles/${encodeURIComponent(input.id)}`, {
      method: "PUT",
      body: input.body,
      headers: { "if-match": `"${input.ifMatch}"` },
      signal,
    });
  },
});

export const deleteArticle = defineOperation({
  id: "articles.delete",
  httpOperationId: "deleteArticle",
  effects: ["write"],
  invalidates: ["articles.list"],
  input: z.object({ id: z.string().min(1), ifMatch: z.number().int().min(1) }),
  output: z.void(),
  async execute(input, { signal }) {
    await apiRequest(`/articles/${encodeURIComponent(input.id)}`, {
      method: "DELETE",
      headers: { "if-match": `"${input.ifMatch}"` },
      signal,
    });
    return undefined;
  },
});

export const transitionArticle = defineOperation({
  id: "articles.transition",
  httpOperationId: "transitionArticle",
  effects: ["write"],
  invalidates: ["articles.list", "articles.get"],
  input: z.object({
    id: z.string().min(1),
    ifMatch: z.number().int().min(1),
    action: z.enum(["submit", "approve", "reject", "archive"]),
  }),
  output: articleSchema,
  async execute(input, { signal }) {
    return apiRequest(`/articles/${encodeURIComponent(input.id)}/transition`, {
      method: "POST",
      body: { action: input.action },
      headers: { "if-match": `"${input.ifMatch}"` },
      signal,
    });
  },
});
