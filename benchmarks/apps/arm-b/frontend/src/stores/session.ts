import { computed, ref } from 'vue';
import { defineStore } from 'pinia';

import { setCSRFToken } from '../api/client';
import { authApi } from '../api/endpoints';
import type { Session, User } from '../api/schemas';

export const useSessionStore = defineStore('session', () => {
  const user = ref<User | null>(null);
  const loaded = ref(false);

  const isAdmin = computed(() => user.value?.role === 'admin');
  const canReview = computed(() => user.value?.role === 'admin' || user.value?.role === 'editor');

  function apply(session: Session): void {
    user.value = session.user;
    setCSRFToken(session.csrfToken);
  }

  function clear(): void {
    user.value = null;
    setCSRFToken('');
  }

  async function load(): Promise<void> {
    try {
      apply(await authApi.me());
    } catch {
      clear();
    } finally {
      loaded.value = true;
    }
  }

  async function login(email: string, secret: string): Promise<void> {
    apply(await authApi.login(email, secret));
    loaded.value = true;
  }

  async function logout(): Promise<void> {
    try {
      await authApi.logout();
    } finally {
      clear();
    }
  }

  return { user, loaded, isAdmin, canReview, load, login, logout };
});
