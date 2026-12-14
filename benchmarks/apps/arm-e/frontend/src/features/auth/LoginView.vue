<script setup lang="ts">
import { OperationError, useMutationOperation } from "@orangecode/orangeview";
import { ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import { z } from "zod";
import { focusFirstInvalid, type FocusTarget } from "../../platform/focus";
import { useSessionStore } from "../../platform/session";
import { loginOperation } from "./operations";

const session = useSessionStore();
const route = useRoute();
const router = useRouter();

const email = ref("");
const credential = ref("");
const errorMessage = ref("");
const fieldErrors = ref<{ email?: string; credential?: string }>({});
const login = useMutationOperation(loginOperation);

const emailInput = ref<HTMLInputElement | null>(null);
const credentialInput = ref<HTMLInputElement | null>(null);
const errorSurface = ref<HTMLElement | null>(null);

/** Document order decides which invalid control takes focus after a rejected submit. */
const FOCUS_TARGETS: FocusTarget[] = [
  { key: "email", input: emailInput },
  { key: "credential", input: credentialInput },
];

const form = z.object({
  email: z.string().min(1, "Enter the account email.").max(254),
  credential: z.string().min(1, "Enter the credential."),
});

/** Only a local console path is accepted, so the form cannot be used for an open redirect. */
function safeRedirect(value: unknown): string {
  return typeof value === "string" && value.startsWith("/") && !value.startsWith("//") ? value : "/admin";
}

async function submit() {
  errorMessage.value = "";
  fieldErrors.value = {};
  const parsed = form.safeParse({ email: email.value.trim(), credential: credential.value });
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const key = issue.path[0];
      if (key === "email" || key === "credential") fieldErrors.value[key] = issue.message;
    }
    await focusFirstInvalid(FOCUS_TARGETS, Object.keys(fieldErrors.value), errorSurface);
    return;
  }
  try {
    const result = await login.mutateAsync(parsed.data);
    session.apply(result);
    await router.replace(safeRedirect(route.query.redirect));
  } catch (failure) {
    // One generic message matches the server's uniform 401 anti-enumeration rule.
    errorMessage.value = failure instanceof OperationError && failure.category === "auth"
      ? "The email or credential is not valid."
      : "The console is unavailable. Try again.";
  }
}
</script>

<template>
  <section aria-labelledby="login-title">
    <h1 id="login-title">Log in</h1>
    <form novalidate @submit.prevent="submit">
      <p>
        <label for="login-email">Email</label>
        <input
          id="login-email"
          ref="emailInput"
          v-model="email"
          type="email"
          name="email"
          autocomplete="username"
          required
          :aria-invalid="fieldErrors.email ? 'true' : undefined"
          :aria-describedby="fieldErrors.email ? 'login-email-error' : undefined"
        >
        <span v-if="fieldErrors.email" id="login-email-error" role="alert">{{ fieldErrors.email }}</span>
      </p>
      <p>
        <label for="login-credential">Credential</label>
        <input
          id="login-credential"
          ref="credentialInput"
          v-model="credential"
          type="password"
          name="credential"
          autocomplete="current-password"
          required
          :aria-invalid="fieldErrors.credential ? 'true' : undefined"
          :aria-describedby="fieldErrors.credential ? 'login-credential-error' : undefined"
        >
        <span v-if="fieldErrors.credential" id="login-credential-error" role="alert">{{ fieldErrors.credential }}</span>
      </p>
      <p v-if="errorMessage" ref="errorSurface" role="alert" tabindex="-1">{{ errorMessage }}</p>
      <button type="submit" :disabled="login.isPending.value">
        {{ login.isPending.value ? "Signing in…" : "Log in" }}
      </button>
    </form>
  </section>
</template>
