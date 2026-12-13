import { defineOperation } from "@orangecode/orangeview";
import { z } from "zod";
import { apiRequest, queryString } from "../../platform/api";
import { auditEventSchema, pageSchema, sessionSchema, userSchema } from "../../platform/schema";

/** Credential login. Every failure surfaces as the uniform INVALID_CREDENTIALS. */
export const loginOperation = defineOperation({
  id: "auth.login",
  httpOperationId: "login",
  effects: ["write"],
  input: z.object({ email: z.string().min(1), credential: z.string().min(1) }),
  output: sessionSchema,
  async execute(input, { signal }) {
    return apiRequest("/auth/login", {
      method: "POST",
      body: { email: input.email, password: input.credential },
      signal,
    });
  },
});

/** Server-side logout; it revokes the stored session. */
export const logoutOperation = defineOperation({
  id: "auth.logout",
  httpOperationId: "logout",
  effects: ["write"],
  input: z.undefined(),
  output: z.void(),
  async execute(_input, { signal }) {
    await apiRequest("/auth/logout", { method: "POST", signal });
    return undefined;
  },
});

export const listUsers = defineOperation({
  id: "auth.users",
  httpOperationId: "listUsers",
  effects: ["read"],
  input: z.object({ page: z.number().int().min(1), pageSize: z.number().int().min(1).max(100) }),
  output: pageSchema(userSchema),
  async execute(input, { signal }) {
    return apiRequest(`/users${queryString({ ...input })}`, { signal });
  },
});

export const createUser = defineOperation({
  id: "auth.users.create",
  httpOperationId: "createUser",
  effects: ["write"],
  invalidates: ["auth.users"],
  input: z.object({
    email: z.email(),
    displayName: z.string().min(1).max(100),
    credential: z.string().min(12),
    role: z.enum(["author", "editor", "admin"]),
  }),
  output: userSchema,
  async execute({ credential, ...input }, { signal }) {
    return apiRequest("/users", { method: "POST", body: { ...input, password: credential }, signal });
  },
});

export const setUserActive = defineOperation({
  id: "auth.users.active",
  httpOperationId: "setUserActive",
  effects: ["write"],
  invalidates: ["auth.users"],
  input: z.object({ id: z.string().min(1), active: z.boolean() }),
  output: userSchema,
  async execute(input, { signal }) {
    return apiRequest(`/users/${encodeURIComponent(input.id)}`, {
      method: "PATCH",
      body: { active: input.active },
      signal,
    });
  },
});

export const listAudit = defineOperation({
  id: "auth.audit",
  httpOperationId: "listAudit",
  effects: ["read"],
  input: z.object({ page: z.number().int().min(1), pageSize: z.number().int().min(1).max(100) }),
  output: pageSchema(auditEventSchema),
  async execute(input, { signal }) {
    return apiRequest(`/audit${queryString({ ...input })}`, { signal });
  },
});
