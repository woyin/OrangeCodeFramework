import { defineOperation } from "@orangecode/orangeview";
import { z } from "zod";
import { apiRequest, queryString } from "../../platform/api";
import { categoryInputSchema, categorySchema, pageSchema } from "../../platform/schema";

export const listCategories = defineOperation({
  id: "categories.list",
  httpOperationId: "listCategories",
  effects: ["read"],
  input: z.object({ page: z.number().int().min(1), pageSize: z.number().int().min(1).max(100) }),
  output: pageSchema(categorySchema),
  async execute(input, { signal }) {
    return apiRequest(`/categories${queryString({ ...input })}`, { signal });
  },
});

export const createCategory = defineOperation({
  id: "categories.create",
  httpOperationId: "createCategory",
  effects: ["write"],
  invalidates: ["categories.list"],
  input: categoryInputSchema,
  output: categorySchema,
  async execute(input, { signal }) {
    return apiRequest("/categories", { method: "POST", body: input, signal });
  },
});

export const updateCategory = defineOperation({
  id: "categories.update",
  httpOperationId: "updateCategory",
  effects: ["write"],
  invalidates: ["categories.list"],
  input: categoryInputSchema.extend({ id: z.string().min(1) }),
  output: categorySchema,
  async execute(input, { signal }) {
    const { id, ...body } = input;
    return apiRequest(`/categories/${encodeURIComponent(id)}`, { method: "PUT", body, signal });
  },
});

export const deleteCategory = defineOperation({
  id: "categories.delete",
  httpOperationId: "deleteCategory",
  effects: ["write"],
  invalidates: ["categories.list"],
  input: z.object({ id: z.string().min(1) }),
  output: z.void(),
  async execute(input, { signal }) {
    await apiRequest(`/categories/${encodeURIComponent(input.id)}`, { method: "DELETE", signal });
    return undefined;
  },
});
