import { ApiError, request, requestEmpty } from './client';
import {
  articleSchema,
  auditEventSchema,
  categorySchema,
  pageSchema,
  publicArticleSchema,
  sessionSchema,
  userSchema,
} from './schemas';
import type { Article, ArticleStatus, AuditEvent, Category, Page, PublicArticle, User } from './schemas';

const articlePageSchema = pageSchema(articleSchema);
const publicArticlePageSchema = pageSchema(publicArticleSchema);
const categoryPageSchema = pageSchema(categorySchema);
const auditPageSchema = pageSchema(auditEventSchema);
const userPageSchema = pageSchema(userSchema);

function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === '') continue;
    search.set(key, String(value));
  }
  const encoded = search.toString();
  return encoded ? `?${encoded}` : '';
}

export interface ArticleInput {
  title: string;
  slug: string;
  body: string;
  categoryId: string;
  tags: string[];
}

export interface PublicArticleQuery {
  page?: number;
  pageSize?: number;
  q?: string;
  categoryId?: string;
  tag?: string;
}

export interface ConsoleArticleQuery extends PublicArticleQuery {
  status?: ArticleStatus | '';
}

export interface NewUser {
  email: string;
  displayName: string;
  role: 'admin' | 'editor' | 'author';
  password: string;
}

export const authApi = {
  login: (email: string, secret: string): Promise<{ user: User; csrfToken: string }> =>
    request('/auth/login', sessionSchema, { method: 'POST', body: { email, password: secret } }),
  logout: (): Promise<void> => requestEmpty('/auth/logout', { method: 'POST' }),
  me: (): Promise<{ user: User; csrfToken: string }> => request('/me', sessionSchema),
};

export const publicApi = {
  articles: (params: PublicArticleQuery): Promise<Page<PublicArticle>> =>
    request(`/public/articles${query({ ...params })}`, publicArticlePageSchema),
  article: (slug: string): Promise<PublicArticle> =>
    request(`/public/articles/${encodeURIComponent(slug)}`, publicArticleSchema),
  categories: (): Promise<Page<Category>> =>
    request(`/public/categories${query({ pageSize: 100 })}`, categoryPageSchema),
};

export const articleApi = {
  list: (params: ConsoleArticleQuery): Promise<Page<Article>> =>
    request(`/articles${query({ ...params })}`, articlePageSchema),
  get: (id: string): Promise<Article> => request(`/articles/${encodeURIComponent(id)}`, articleSchema),
  create: (input: ArticleInput): Promise<Article> =>
    request('/articles', articleSchema, { method: 'POST', body: input }),
  update: (id: string, input: ArticleInput, version: number): Promise<Article> =>
    request(`/articles/${encodeURIComponent(id)}`, articleSchema, {
      method: 'PUT',
      body: input,
      ifMatch: version,
    }),
  remove: (id: string, version: number): Promise<void> =>
    requestEmpty(`/articles/${encodeURIComponent(id)}`, { method: 'DELETE', ifMatch: version }),
  transition: (
    id: string,
    action: 'submit' | 'approve' | 'reject' | 'archive',
    version: number,
  ): Promise<Article> =>
    request(`/articles/${encodeURIComponent(id)}/transition`, articleSchema, {
      method: 'POST',
      body: { action },
      ifMatch: version,
    }),
};

export const categoryApi = {
  list: (): Promise<Page<Category>> => request(`/categories${query({ pageSize: 100 })}`, categoryPageSchema),
  create: (name: string, slug: string): Promise<Category> =>
    request('/categories', categorySchema, { method: 'POST', body: { name, slug } }),
  update: (id: string, name: string, slug: string): Promise<Category> =>
    request(`/categories/${encodeURIComponent(id)}`, categorySchema, { method: 'PUT', body: { name, slug } }),
  remove: (id: string): Promise<void> =>
    requestEmpty(`/categories/${encodeURIComponent(id)}`, { method: 'DELETE' }),
};

export const userApi = {
  list: (): Promise<Page<User>> => request(`/users${query({ pageSize: 100 })}`, userPageSchema),
  create: (input: NewUser): Promise<User> => request('/users', userSchema, { method: 'POST', body: input }),
  setActive: (id: string, active: boolean): Promise<User> =>
    request(`/users/${encodeURIComponent(id)}`, userSchema, { method: 'PATCH', body: { active } }),
};

export const auditApi = {
  list: (page: number): Promise<Page<AuditEvent>> =>
    request(`/audit${query({ page, pageSize: 20 })}`, auditPageSchema),
};

export { ApiError };
