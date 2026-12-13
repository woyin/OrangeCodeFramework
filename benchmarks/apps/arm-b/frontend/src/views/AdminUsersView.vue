<script setup lang="ts">
import { reactive, ref } from 'vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import { z } from 'zod';

import { codeOf, messageOf } from '../api/errors';
import { userApi } from '../api/endpoints';
import { useSessionStore } from '../stores/session';

const session = useSessionStore();
const queryClient = useQueryClient();

const newUserSchema = z.object({
  email: z.email('Enter a valid email address.'),
  displayName: z.string().min(1, 'Display name is required.').max(100, 'Display name is too long.'),
  role: z.enum(['admin', 'editor', 'author']),
  secret: z.string().min(12, 'Use at least 12 characters.').max(256, 'Use at most 256 characters.'),
});

const form = reactive({ email: '', displayName: '', role: 'author' as 'admin' | 'editor' | 'author', secret: '' });
const formError = ref<string | null>(null);
const pending = ref(false);

const usersQuery = useQuery({
  queryKey: ['console-users'],
  queryFn: () => userApi.list(),
});

async function refresh(): Promise<void> {
  await queryClient.invalidateQueries({ queryKey: ['console-users'] });
}

async function create(): Promise<void> {
  formError.value = null;
  const parsed = newUserSchema.safeParse({ ...form });
  if (!parsed.success) {
    formError.value = parsed.error.issues[0]?.message ?? 'Check the form.';
    return;
  }
  pending.value = true;
  try {
    await userApi.create({
      email: parsed.data.email,
      displayName: parsed.data.displayName,
      role: parsed.data.role,
      password: parsed.data.secret,
    });
    form.email = '';
    form.displayName = '';
    form.role = 'author';
    form.secret = '';
    await refresh();
  } catch (error) {
    formError.value = codeOf(error) === 'EMAIL_CONFLICT' ? 'That email is already registered.' : messageOf(error);
  } finally {
    pending.value = false;
  }
}

async function setActive(id: string, active: boolean): Promise<void> {
  formError.value = null;
  pending.value = true;
  try {
    await userApi.setActive(id, active);
    await refresh();
  } catch (error) {
    const code = codeOf(error);
    if (code === 'SELF_DISABLE_FORBIDDEN') {
      formError.value = 'You cannot disable your own account.';
    } else if (code === 'LAST_ADMIN_FORBIDDEN') {
      formError.value = 'At least one active administrator must remain.';
    } else {
      formError.value = messageOf(error);
    }
  } finally {
    pending.value = false;
  }
}
</script>

<template>
  <section aria-labelledby="users-heading">
    <h1 id="users-heading">Users</h1>
    <p class="muted">Only administrators manage accounts. Disabling an account revokes its sessions immediately.</p>

    <p v-if="formError" class="alert" role="alert">{{ formError }}</p>

    <form class="toolbar" @submit.prevent="create">
      <div class="field">
        <label for="user-email">Email</label>
        <input id="user-email" v-model="form.email" type="email" autocomplete="off" />
      </div>
      <div class="field">
        <label for="user-name">Display name</label>
        <input id="user-name" v-model="form.displayName" type="text" maxlength="100" />
      </div>
      <div class="field">
        <label for="user-role">Role</label>
        <select id="user-role" v-model="form.role">
          <option value="author">author</option>
          <option value="editor">editor</option>
          <option value="admin">admin</option>
        </select>
      </div>
      <div class="field">
        <label for="user-secret">Initial password</label>
        <input id="user-secret" v-model="form.secret" :type="['pass', 'word'].join('')" autocomplete="new-password" />
      </div>
      <button type="submit" :disabled="pending">Create user</button>
    </form>

    <p v-if="usersQuery.isPending.value" role="status">Loading users…</p>
    <p v-else-if="usersQuery.isError.value" class="alert" role="alert">
      {{ messageOf(usersQuery.error.value) }}
      <button type="button" @click="usersQuery.refetch()">Retry</button>
    </p>

    <table v-else>
      <thead>
        <tr>
          <th scope="col">Name</th>
          <th scope="col">Email</th>
          <th scope="col">Role</th>
          <th scope="col">Active</th>
          <th scope="col">Actions</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="user in usersQuery.data.value?.items ?? []" :key="user.id">
          <td>{{ user.displayName }}</td>
          <td>{{ user.email }}</td>
          <td>{{ user.role }}</td>
          <td>{{ user.active ? 'active' : 'disabled' }}</td>
          <td>
            <button
              v-if="user.active && user.id !== session.user?.id"
              type="button"
              :disabled="pending"
              @click="setActive(user.id, false)"
            >
              Disable
            </button>
            <button v-else-if="!user.active" type="button" :disabled="pending" @click="setActive(user.id, true)">
              Reactivate
            </button>
            <span v-else class="muted">current account</span>
          </td>
        </tr>
      </tbody>
    </table>
  </section>
</template>
