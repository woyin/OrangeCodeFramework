<script setup lang="ts">
import { computed } from "vue";
import { RouterLink, useRouter } from "vue-router";
import { logoutOperation } from "./features/auth/operations";
import { useSessionStore } from "./platform/session";

const session = useSessionStore();
const router = useRouter();
const signedIn = computed(() => session.isAuthenticated);

async function signOut() {
  try {
    await logoutOperation(undefined);
  } finally {
    session.clear();
    await router.push({ name: "public.articles" });
  }
}
</script>

<template>
  <a class="skip-link" href="#main">Skip to content</a>
  <header>
    <nav aria-label="Main">
      <RouterLink :to="{ name: 'public.articles' }">Catalog</RouterLink>
      <template v-if="signedIn">
        <RouterLink :to="{ name: 'articles.dashboard' }">Console</RouterLink>
        <RouterLink :to="{ name: 'articles.console' }">Articles</RouterLink>
        <RouterLink :to="{ name: 'categories.console' }">Categories</RouterLink>
        <template v-if="session.isAdmin">
          <RouterLink :to="{ name: 'auth.users' }">Users</RouterLink>
          <RouterLink :to="{ name: 'auth.audit' }">Audit</RouterLink>
        </template>
        <span class="who">{{ session.user?.displayName }} ({{ session.role }})</span>
        <button type="button" @click="signOut">Log out</button>
      </template>
      <RouterLink v-else :to="{ name: 'auth.login' }">Log in</RouterLink>
    </nav>
  </header>
  <main id="main" tabindex="-1">
    <slot />
  </main>
</template>
