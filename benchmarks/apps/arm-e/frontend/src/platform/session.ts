import { defineStore } from "pinia";
import { computed, ref } from "vue";
import { apiRequest, setCSRFToken } from "./api";
import { sessionSchema } from "./schema";
import type { Role, Session } from "./schema";

/** Session state shared by every console view. The cookie stays HttpOnly. */
export const useSessionStore = defineStore("session", () => {
  const user = ref<Session["user"] | null>(null);
  const csrfToken = ref("");
  const restored = ref(false);
  const pending = ref(false);

  const isAuthenticated = computed(() => user.value !== null);
  const role = computed<Role | null>(() => user.value?.role ?? null);
  const canModerate = computed(() => role.value === "editor" || role.value === "admin");
  const isAdmin = computed(() => role.value === "admin");

  function apply(session: Session): void {
    user.value = session.user;
    csrfToken.value = session.csrfToken;
    setCSRFToken(session.csrfToken);
    restored.value = true;
  }

  function clear(): void {
    user.value = null;
    csrfToken.value = "";
    setCSRFToken("");
    restored.value = true;
  }

  /** Loads the current session once; a missing session is not an error. */
  async function restore(): Promise<void> {
    if (restored.value || pending.value) return;
    pending.value = true;
    try {
      apply(sessionSchema.parse(await apiRequest("/me")));
    } catch {
      clear();
    } finally {
      pending.value = false;
    }
  }

  return { user, csrfToken, restored, isAuthenticated, role, canModerate, isAdmin, apply, clear, restore };
});
