import { z } from "zod";

/** Wire schemas for the frozen CMS contract. Responses are validated on read. */
export const roleSchema = z.enum(["admin", "editor", "author"]);

export const userSchema = z.object({
  id: z.string(),
  email: z.string(),
  displayName: z.string(),
  role: roleSchema,
  active: z.boolean(),
  createdAt: z.string(),
});

export const sessionSchema = z.object({ user: userSchema, csrfToken: z.string().min(1) });

export const statusSchema = z.enum(["draft", "in_review", "published", "archived"]);

export const tagSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/u);

export const slugSchema = z.string().min(1).max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);

export const articleInputSchema = z.object({
  title: z.string().min(1).max(160),
  slug: slugSchema,
  body: z.string().min(1).max(50000),
  categoryId: z.string().min(1),
  tags: z.array(tagSchema).max(10),
});

export const articleSchema = articleInputSchema.extend({
  id: z.string(),
  authorId: z.string(),
  status: statusSchema,
  version: z.number().int().min(1),
  createdAt: z.string(),
  updatedAt: z.string(),
  publishedAt: z.string().nullable(),
});

export const publicArticleSchema = articleInputSchema.extend({
  id: z.string(),
  publishedAt: z.string(),
});

export const categorySchema = z.object({ id: z.string(), name: z.string(), slug: z.string() });

export const categoryInputSchema = z.object({
  name: z.string().min(1).max(100),
  slug: slugSchema,
});

export const auditEventSchema = z.object({
  id: z.string(),
  actorId: z.string(),
  action: z.string(),
  targetType: z.enum(["article", "category", "user"]),
  targetId: z.string(),
  timestamp: z.string(),
  requestId: z.string(),
  details: z.record(z.string(), z.unknown()),
});

export function pageSchema<T extends z.ZodType>(item: T) {
  return z.object({
    items: z.array(item),
    total: z.number().int().min(0),
    page: z.number().int().min(1),
    pageSize: z.number().int().min(1).max(100),
  });
}

export type User = z.infer<typeof userSchema>;
export type Session = z.infer<typeof sessionSchema>;
export type Article = z.infer<typeof articleSchema>;
export type ArticleInput = z.infer<typeof articleInputSchema>;
export type PublicArticle = z.infer<typeof publicArticleSchema>;
export type Category = z.infer<typeof categorySchema>;
export type CategoryInput = z.infer<typeof categoryInputSchema>;
export type AuditEvent = z.infer<typeof auditEventSchema>;
export type ArticleStatus = z.infer<typeof statusSchema>;
export type Role = z.infer<typeof roleSchema>;
