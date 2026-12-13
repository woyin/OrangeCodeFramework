import { defineOperation, OperationError } from "@orangecode/orangeview";
import { z } from "zod";
import type { paths } from "../../generated/api";

type ArticlesResponse = paths["/api/articles"]["get"]["responses"][200]["content"]["application/json"];

const articles = z.object({
  items: z.array(z.object({ id: z.string(), title: z.string() })),
}) satisfies z.ZodType<ArticlesResponse>;

export const listArticles = defineOperation({
  id: "articles.list",
  input: z.undefined(),
  output: articles,
  async execute(_input, { signal }) {
    const response = await fetch("/api/articles", { signal });
    if (!response.ok) {
      throw new OperationError("network", "ARTICLES_HTTP", response.headers.get("X-Request-ID") ?? undefined);
    }
    return response.json();
  },
});
