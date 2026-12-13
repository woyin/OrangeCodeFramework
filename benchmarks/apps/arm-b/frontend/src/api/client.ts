import type { z } from 'zod';

const BASE_PATH = '/api/v1';

export interface Problem {
  type: string;
  title: string;
  status: number;
  code: string;
  requestId: string;
  detail?: string;
}

/** ApiError carries the RFC 9457 problem so views can react to the code. */
export class ApiError extends Error {
  readonly status: number;
  readonly problem: Problem | null;

  constructor(status: number, problem: Problem | null) {
    super(problem?.detail ?? problem?.code ?? `request failed with HTTP ${status}`);
    this.name = 'ApiError';
    this.status = status;
    this.problem = problem;
  }

  get code(): string {
    return this.problem?.code ?? 'UNKNOWN';
  }
}

let csrfToken = '';

export function setCSRFToken(token: string): void {
  csrfToken = token;
}

function isProblem(value: unknown): value is Problem {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.code === 'string' && typeof candidate.status === 'number';
}

async function toError(response: Response): Promise<ApiError> {
  let problem: Problem | null = null;
  const text = await response.text();
  if (text) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (isProblem(parsed)) problem = parsed;
    } catch {
      problem = null;
    }
  }
  return new ApiError(response.status, problem);
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  ifMatch?: number;
  authenticated?: boolean;
}

async function parseResponse<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  if (!response.ok) throw await toError(response);
  const text = await response.text();
  const data: unknown = text ? JSON.parse(text) : null;
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    throw new ApiError(response.status, null);
  }
  return parsed.data;
}

export async function request<T>(
  path: string,
  schema: z.ZodType<T>,
  options: RequestOptions = {},
): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json, application/problem+json' };
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const method = options.method ?? 'GET';
  const mutating = method !== 'GET';
  if (mutating && options.authenticated !== false && csrfToken) {
    headers['x-csrf-token'] = csrfToken;
  }
  if (options.ifMatch !== undefined) headers['if-match'] = `"${options.ifMatch}"`;
  const response = await fetch(`${BASE_PATH}${path}`, {
    method,
    headers,
    credentials: 'same-origin',
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  return parseResponse(response, schema);
}

export async function requestEmpty(path: string, options: RequestOptions = {}): Promise<void> {
  const headers: Record<string, string> = {};
  const method = options.method ?? 'DELETE';
  if (method !== 'GET' && csrfToken) headers['x-csrf-token'] = csrfToken;
  if (options.ifMatch !== undefined) headers['if-match'] = `"${options.ifMatch}"`;
  const response = await fetch(`${BASE_PATH}${path}`, {
    method,
    headers,
    credentials: 'same-origin',
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  if (!response.ok) throw await toError(response);
}
