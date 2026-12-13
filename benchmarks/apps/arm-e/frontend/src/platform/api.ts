import { OperationError } from "@orangecode/orangeview";
import type { OperationErrorCategory } from "@orangecode/orangeview";

const base = "/api/v1";

let csrfToken = "";

/** Records the session-bound CSRF token that every mutating request repeats. */
export function setCSRFToken(value: string): void {
  csrfToken = value;
}

export interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

function categoryFor(status: number): OperationErrorCategory {
  if (status === 400 || status === 428) return "validation";
  if (status === 401 || status === 403) return "auth";
  if (status === 409) return "domain";
  if (status >= 500) return "network";
  return "unknown";
}

function queryString(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === "") continue;
    search.set(key, String(value));
  }
  const encoded = search.toString();
  return encoded ? `?${encoded}` : "";
}

/** Sends one same-origin API request and maps failures to OperationError. */
export async function apiRequest<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = {
    accept: "application/json, application/problem+json",
    ...options.headers,
  };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  if (method !== "GET" && csrfToken) headers["x-csrf-token"] = csrfToken;

  let response: Response;
  try {
    response = await fetch(`${base}${path}`, {
      method,
      headers,
      credentials: "same-origin",
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new OperationError("network", "NETWORK_UNAVAILABLE");
  }
  const requestId = response.headers.get("x-request-id") ?? undefined;
  if (!response.ok) {
    let code = `HTTP_${response.status}`;
    try {
      const problem: unknown = await response.json();
      if (problem && typeof problem === "object" && "code" in problem && typeof problem.code === "string") {
        code = problem.code;
      }
    } catch {
      // A problem body is optional; the status still decides the category.
    }
    throw new OperationError(categoryFor(response.status), code, requestId ?? undefined);
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export { queryString };
