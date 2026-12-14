<script setup lang="ts">
import { reactive, ref } from 'vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import { z } from 'zod';

import { codeOf, messageOf } from '../api/errors';
import { categoryApi } from '../api/endpoints';
import { focusFirstInvalid, type FocusTarget } from '../focus';
import { useSessionStore } from '../stores/session';

const session = useSessionStore();
const queryClient = useQueryClient();

const categorySchema = z.object({
  name: z.string().min(1, 'Name is required.').max(100, 'Name must be at most 100 characters.'),
  slug: z
    .string()
    .min(1, 'Slug is required.')
    .max(120, 'Slug must be at most 120 characters.')
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Slug must be lowercase words joined by dashes.'),
});

const createForm = reactive({ name: '', slug: '' });
const editingId = ref<string | null>(null);
const editForm = reactive({ name: '', slug: '' });
const formError = ref<string | null>(null);
const pending = ref(false);

const nameInput = ref<HTMLInputElement | null>(null);
const slugInput = ref<HTMLInputElement | null>(null);
const errorSurface = ref<HTMLElement | null>(null);

/** Document order decides which invalid control takes focus after a rejected submit. */
const FOCUS_TARGETS: FocusTarget[] = [
  { key: 'name', input: nameInput },
  { key: 'slug', input: slugInput },
];

const categoriesQuery = useQuery({
  queryKey: ['console-categories'],
  queryFn: () => categoryApi.list(),
});

async function refresh(): Promise<void> {
  await queryClient.invalidateQueries({ queryKey: ['console-categories'] });
  await queryClient.invalidateQueries({ queryKey: ['public-categories'] });
}

async function create(): Promise<void> {
  formError.value = null;
  const parsed = categorySchema.safeParse(createForm);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    formError.value = issue?.message ?? 'Check the form.';
    await focusFirstInvalid(
      FOCUS_TARGETS,
      issue === undefined ? [] : [String(issue.path[0])],
      errorSurface,
    );
    return;
  }
  pending.value = true;
  try {
    await categoryApi.create(parsed.data.name, parsed.data.slug);
    createForm.name = '';
    createForm.slug = '';
    await refresh();
  } catch (error) {
    formError.value = codeOf(error) === 'SLUG_CONFLICT' ? 'That slug already exists.' : messageOf(error);
  } finally {
    pending.value = false;
  }
}

function startEdit(id: string, name: string, slug: string): void {
  editingId.value = id;
  editForm.name = name;
  editForm.slug = slug;
  formError.value = null;
}

function cancelEdit(): void {
  editingId.value = null;
  formError.value = null;
}

async function saveEdit(): Promise<void> {
  if (editingId.value === null) return;
  formError.value = null;
  const parsed = categorySchema.safeParse(editForm);
  if (!parsed.success) {
    formError.value = parsed.error.issues[0]?.message ?? 'Check the form.';
    return;
  }
  pending.value = true;
  try {
    await categoryApi.update(editingId.value, parsed.data.name, parsed.data.slug);
    cancelEdit();
    await refresh();
  } catch (error) {
    formError.value = codeOf(error) === 'SLUG_CONFLICT' ? 'That slug already exists.' : messageOf(error);
  } finally {
    pending.value = false;
  }
}

async function remove(id: string): Promise<void> {
  if (!window.confirm('Delete this category?')) return;
  formError.value = null;
  pending.value = true;
  try {
    await categoryApi.remove(id);
    await refresh();
  } catch (error) {
    formError.value =
      codeOf(error) === 'CATEGORY_IN_USE'
        ? 'This category still has articles, so it cannot be deleted.'
        : messageOf(error);
  } finally {
    pending.value = false;
  }
}
</script>

<template>
  <section aria-labelledby="categories-heading">
    <h1 id="categories-heading">Categories</h1>
    <p class="muted">Editors and administrators manage categories. Categories in use cannot be deleted.</p>

    <p v-if="formError" ref="errorSurface" class="alert" role="alert" tabindex="-1">{{ formError }}</p>

    <form v-if="session.canReview" class="toolbar" @submit.prevent="create">
      <div class="field">
        <label for="new-name">Name</label>
        <input id="new-name" ref="nameInput" v-model="createForm.name" type="text" maxlength="100" />
      </div>
      <div class="field">
        <label for="new-slug">Slug</label>
        <input id="new-slug" ref="slugInput" v-model="createForm.slug" type="text" maxlength="120" />
      </div>
      <button type="submit" :disabled="pending">Create category</button>
    </form>

    <p v-if="categoriesQuery.isPending.value" role="status">Loading categories…</p>
    <p v-else-if="categoriesQuery.isError.value" class="alert" role="alert">
      {{ messageOf(categoriesQuery.error.value) }}
      <button type="button" @click="categoriesQuery.refetch()">Retry</button>
    </p>
    <p v-else-if="(categoriesQuery.data.value?.items.length ?? 0) === 0" role="status">No categories yet.</p>

    <table v-else>
      <thead>
        <tr>
          <th scope="col">Name</th>
          <th scope="col">Slug</th>
          <th scope="col">Actions</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="category in categoriesQuery.data.value?.items ?? []" :key="category.id">
          <template v-if="editingId === category.id">
            <td><input v-model="editForm.name" type="text" maxlength="100" aria-label="Category name" /></td>
            <td><input v-model="editForm.slug" type="text" maxlength="120" aria-label="Category slug" /></td>
            <td>
              <button type="button" :disabled="pending" @click="saveEdit">Save</button>
              <button type="button" :disabled="pending" @click="cancelEdit">Cancel</button>
            </td>
          </template>
          <template v-else>
            <td>{{ category.name }}</td>
            <td>{{ category.slug }}</td>
            <td>
              <template v-if="session.canReview">
                <button type="button" @click="startEdit(category.id, category.name, category.slug)">Edit</button>
                <button type="button" :disabled="pending" @click="remove(category.id)">Delete</button>
              </template>
              <span v-else class="muted">read only</span>
            </td>
          </template>
        </tr>
      </tbody>
    </table>
  </section>
</template>
