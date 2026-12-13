import { z } from 'zod';

export const userSchema = z.object({
  id: z.string(),
  email: z.string(),
  displayName: z.string(),
  role: z.enum(['admin', 'editor', 'author']),
  active: z.boolean(),
  createdAt: z.string(),
});

export const sessionSchema = z.object({
  user: userSchema,
  csrfToken: z.string().min(1),
});

export const articleStatusSchema = z.enum(['draft', 'in_review', 'published', 'archived']);

export const articleSchema = z.object({
  id: z.string(),
  title: z.string(),
  slug: z.string(),
  body: z.string(),
  categoryId: z.string(),
  tags: z.array(z.string()),
  authorId: z.string(),
  status: articleStatusSchema,
  version: z.number().int().positive(),
  createdAt: z.string(),
  updatedAt: z.string(),
  publishedAt: z.string().nullable(),
});

export const publicArticleSchema = z.object({
  id: z.string(),
  title: z.string(),
  slug: z.string(),
  body: z.string(),
  categoryId: z.string(),
  tags: z.array(z.string()),
  publishedAt: z.string(),
});

export const categorySchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
});

export const auditEventSchema = z.object({
  id: z.string(),
  actorId: z.string(),
  action: z.string(),
  targetType: z.enum(['article', 'category', 'user']),
  targetId: z.string(),
  timestamp: z.string(),
  requestId: z.string(),
  details: z.record(z.string(), z.unknown()),
});

export function pageSchema<T extends z.ZodTypeAny>(item: T) {
  return z.object({
    items: z.array(item),
    total: z.number().int().nonnegative(),
    page: z.number().int().positive(),
    pageSize: z.number().int().positive(),
  });
}

export type User = z.infer<typeof userSchema>;
export type Session = z.infer<typeof sessionSchema>;
export type Article = z.infer<typeof articleSchema>;
export type PublicArticle = z.infer<typeof publicArticleSchema>;
export type ArticleStatus = z.infer<typeof articleStatusSchema>;
export type Category = z.infer<typeof categorySchema>;
export type AuditEvent = z.infer<typeof auditEventSchema>;

export interface Page<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}
