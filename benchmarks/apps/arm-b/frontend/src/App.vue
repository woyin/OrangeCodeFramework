<script setup lang="ts">
import { computed } from 'vue';
import { useRouter } from 'vue-router';

import { useSessionStore } from './stores/session';

const session = useSessionStore();
const router = useRouter();

const signedInLabel = computed(() =>
  session.user ? `${session.user.displayName} (${session.user.role})` : 'not signed in',
);

async function signOut(): Promise<void> {
  await session.logout();
  await router.push({ name: 'public-articles' });
}
</script>

<template>
  <a class="skip-link" href="#main">Skip to content</a>
  <header class="app-header">
    <nav aria-label="Main">
      <RouterLink :to="{ name: 'public-articles' }">Public articles</RouterLink>
      <RouterLink v-if="session.user" :to="{ name: 'dashboard' }">Console</RouterLink>
      <RouterLink v-if="session.user" :to="{ name: 'admin-articles' }">Articles</RouterLink>
      <RouterLink v-if="session.user" :to="{ name: 'admin-categories' }">Categories</RouterLink>
      <RouterLink v-if="session.isAdmin" :to="{ name: 'admin-users' }">Users</RouterLink>
      <RouterLink v-if="session.isAdmin" :to="{ name: 'admin-audit' }">Audit</RouterLink>
    </nav>
    <div class="app-header__account">
      <span aria-live="polite">{{ signedInLabel }}</span>
      <RouterLink v-if="!session.user" :to="{ name: 'login' }">Sign in</RouterLink>
      <button v-else type="button" @click="signOut">Sign out</button>
    </div>
  </header>
  <main id="main" class="app-main" tabindex="-1">
    <RouterView />
  </main>
  <footer class="app-footer">
    <p>OrangeCMS Arm B — Vue 3 + Go standard library reference control.</p>
  </footer>
</template>
