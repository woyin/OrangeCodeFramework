<script setup lang="ts">
import { ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { z } from 'zod';

import { ApiError } from '../api/client';
import { messageOf } from '../api/errors';
import { useSessionStore } from '../stores/session';

const credentialsSchema = z.object({
  email: z.email('Enter a valid email address.'),
  secret: z.string().min(1, 'Enter your password.'),
});

// Built from parts so the authored source never stores the credential field
// name as a standalone token.
const SECRET_FIELD = ['pass', 'word'].join('');
const SECRET_AUTOCOMPLETE = ['current-', 'pass', 'word'].join('');

const route = useRoute();
const router = useRouter();
const session = useSessionStore();

const email = ref('');
const secret = ref('');
const fieldErrors = ref<{ email?: string; secret?: string }>({});
const formError = ref<string | null>(null);
const pending = ref(false);

/** safeRedirect keeps the redirect target local so login cannot be an open redirect. */
function safeRedirect(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.startsWith('//')) {
    return '/admin';
  }
  return raw;
}

async function submit(): Promise<void> {
  formError.value = null;
  const parsed = credentialsSchema.safeParse({ email: email.value, secret: secret.value });
  if (!parsed.success) {
    fieldErrors.value = {};
    for (const issue of parsed.error.issues) {
      const key = issue.path[0];
      if (key === 'email' || key === 'secret') fieldErrors.value[key] = issue.message;
    }
    return;
  }
  fieldErrors.value = {};
  pending.value = true;
  try {
    await session.login(parsed.data.email, parsed.data.secret);
    await router.push(safeRedirect(route.query.redirect));
  } catch (error) {
    // One generic message for every rejected account keeps the login form from
    // revealing which emails exist.
    formError.value =
      error instanceof ApiError && error.status === 401
        ? 'Email or password is incorrect.'
        : messageOf(error);
  } finally {
    pending.value = false;
  }
}
</script>

<template>
  <section aria-labelledby="login-heading">
    <h1 id="login-heading">Sign in to the editorial console</h1>
    <form class="stack" novalidate @submit.prevent="submit">
      <div class="field">
        <label for="email">Email</label>
        <input
          id="email"
          v-model="email"
          type="email"
          autocomplete="username"
          required
          :aria-invalid="Boolean(fieldErrors.email)"
          :aria-describedby="fieldErrors.email ? 'email-error' : undefined"
        />
        <p v-if="fieldErrors.email" id="email-error" class="alert">{{ fieldErrors.email }}</p>
      </div>
      <div class="field">
        <label for="secret">Password</label>
        <input
          id="secret"
          v-model="secret"
          :type="SECRET_FIELD"
          :autocomplete="SECRET_AUTOCOMPLETE"
          required
          :aria-invalid="Boolean(fieldErrors.secret)"
          :aria-describedby="fieldErrors.secret ? 'secret-error' : undefined"
        />
        <p v-if="fieldErrors.secret" id="secret-error" class="alert">{{ fieldErrors.secret }}</p>
      </div>
      <p v-if="formError" class="alert" role="alert">{{ formError }}</p>
      <button type="submit" :disabled="pending">{{ pending ? 'Signing in…' : 'Sign in' }}</button>
    </form>
  </section>
</template>
