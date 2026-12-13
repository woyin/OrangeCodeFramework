import type { components, paths } from "../../generated/api";

export type ArticleSource = "fixture" | "api";
type Article = components["schemas"]["Article"];
type ArticlesResponse =
  paths["/api/articles"]["get"]["responses"][200]["content"]["application/json"];

function isArticle(value: unknown): value is Article {
  return (
    value !== null &&
    typeof value === "object" &&
    "id" in value &&
    typeof value.id === "string" &&
    "title" in value &&
    typeof value.title === "string"
  );
}

function isArticlesResponse(value: unknown): value is ArticlesResponse {
  return (
    value !== null &&
    typeof value === "object" &&
    "items" in value &&
    Array.isArray(value.items) &&
    value.items.every(isArticle)
  );
}

/** Loads articles from a fixture for the standalone demo or from the starter API. */
export async function listArticles(
  source: ArticleSource,
  signal: AbortSignal,
): Promise<ArticlesResponse> {
  if (source === "fixture") {
    signal.throwIfAborted();
    return { items: [{ id: "1", title: "Orange starter article" }] };
  }

  const response = await fetch("/api/articles", { signal });
  if (!response.ok) {
    throw new Error(`Articles request failed (${response.status})`);
  }

  const data: unknown = await response.json();
  if (!isArticlesResponse(data)) {
    throw new Error("Invalid articles response");
  }
  return data;
}
