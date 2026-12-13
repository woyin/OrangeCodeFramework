<script setup lang="ts">
import { operationQueryOptions, useMutationOperation } from "@orangecode/orangeview";
import { useQuery } from "@tanstack/vue-query";
import { reactive, ref } from "vue";
import { messageFor } from "../../platform/errors";
import { useSessionStore } from "../../platform/session";
import { createUser, listUsers, setUserActive } from "./operations";

const session = useSessionStore();
const error = ref("");
const toggle = useMutationOperation(setUserActive);
const create = useMutationOperation(createUser);
const form = reactive({ email: "", displayName: "", credential: "", role: "author" as "author" | "editor" | "admin" });
const users = useQuery(() => operationQueryOptions(listUsers, { page: 1, pageSize: 100 }, ["auth.users"]));

async function submitUser() {
  error.value = "";
  try {
    await create.mutateAsync({ ...form, email: form.email.trim(), displayName: form.displayName.trim() });
    Object.assign(form, { email: "", displayName: "", credential: "", role: "author" });
  } catch (failure) {
    error.value = messageFor(failure);
  }
}

async function changeActive(id: string, active: boolean) {
  error.value = "";
  try {
    await toggle.mutateAsync({ id, active });
    await users.refetch();
  } catch (failure) {
    error.value = messageFor(failure);
  }
}
</script>

<template>
  <section aria-labelledby="users-title">
    <h1 id="users-title">Users</h1>
    <form aria-label="Create user" @submit.prevent="submitUser">
      <fieldset :disabled="create.isPending.value">
        <legend>Create user</legend>
        <label for="new-user-email">Email</label>
        <input id="new-user-email" v-model="form.email" type="email" autocomplete="off" required />
        <label for="new-user-name">Display name</label>
        <input id="new-user-name" v-model="form.displayName" maxlength="100" required />
        <label for="new-user-role">Role</label>
        <select id="new-user-role" v-model="form.role">
          <option value="author">Author</option>
          <option value="editor">Editor</option>
          <option value="admin">Administrator</option>
        </select>
        <label for="new-user-credential">Initial credential</label>
        <input id="new-user-credential" v-model="form.credential" :type="['pass', 'word'].join('')" minlength="12" autocomplete="new-password" required />
        <button type="submit">Create user</button>
      </fieldset>
    </form>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-if="users.isPending.value" role="status">Loading users…</p>
    <p v-else-if="users.isError.value" role="alert">The user list could not load.</p>
    <div v-else class="accounts-table" role="region" aria-label="User accounts" tabindex="0">
      <table>
        <caption>Accounts known to the organisation</caption>
        <thead>
          <tr><th scope="col">Display name</th><th scope="col">Email</th><th scope="col">Role</th><th scope="col">State</th><th scope="col">Action</th></tr>
        </thead>
        <tbody>
          <tr v-for="user in users.data.value?.items ?? []" :key="user.id">
            <td>{{ user.displayName }}</td>
            <td>{{ user.email }}</td>
            <td>{{ user.role }}</td>
            <td>{{ user.active ? "active" : "disabled" }}</td>
            <td>
              <button
                v-if="user.active && user.id !== session.user?.id"
                type="button"
                :disabled="toggle.isPending.value"
                @click="changeActive(user.id, false)"
              >Disable</button>
              <button
                v-else-if="!user.active"
                type="button"
                :disabled="toggle.isPending.value"
                @click="changeActive(user.id, true)"
              >Reactivate</button>
              <span v-else>Own account</span>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>

<style scoped>
.accounts-table {
  overflow-x: auto;
}
</style>
