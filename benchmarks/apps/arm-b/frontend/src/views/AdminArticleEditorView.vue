<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import { z } from 'zod';

import { ApiError } from '../api/client';
import { codeOf, messageOf } from '../api/errors';
import { articleApi, categoryApi } from '../api/endpoints';
import { focusFirstInvalid, type FocusTarget } from '../focus';
import { useSessionStore } from '../stores/session';
import type { Article } from '../api/schemas';

const route = useRoute();
const router = useRouter();
const queryClient = useQueryClient();
const session = useSessionStore();

const articleId = computed(() => (typeof route.params.id === 'string' ? route.params.id : ''));
const isNew = computed(() => articleId.value === '');

const tagPattern = /^[a-z0-9][a-z0-9-]{0,39}$/;
const formSchema = z.object({
  title: z.string().min(1, 'Title is required.').max(160, 'Title must be at most 160 characters.'),
  slug: z
    .string()
    .min(1, 'Slug is required.')
    .max(120, 'Slug must be at most 120 characters.')
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Slug must be lowercase words joined by dashes.'),
  body: z.string().min(1, 'Body is required.').max(50000, 'Body must be at most 50000 characters.'),
  categoryId: z.string().min(1, 'Category is required.'),
  tags: z
    .array(z.string())
    .max(10, 'At most 10 tags are allowed.')
    .refine((tags) => tags.every((tag) => tagPattern.test(tag)), {
      message: 'Tags must be lowercase, unique and match ^[a-z0-9][a-z0-9-]{0,39}$.',
    })
    .refine((tags) => new Set(tags).size === tags.length, { message: 'Tags must be unique.' }),
});

const form = reactive({ title: '', slug: '', body: '', categoryId: '', tagsText: '' });
const version = ref<number | null>(null);
const status = ref<string>('draft');
const fieldErrors = ref<Record<string, string>>({});
const formError = ref<string | null>(null);
const conflict = ref<string | null>(null);
const pending = ref(false);
const dirty = ref(false);
const loadedSnapshot = ref('');

const titleInput = ref<HTMLInputElement | null>(null);
const slugInput = ref<HTMLInputElement | null>(null);
const categorySelect = ref<HTMLSelectElement | null>(null);
const tagsInput = ref<HTMLInputElement | null>(null);
const bodyInput = ref<HTMLTextAreaElement | null>(null);
const errorSurface = ref<HTMLElement | null>(null);

/** Document order decides which invalid control takes focus after a rejected submit. */
const FOCUS_TARGETS: FocusTarget[] = [
  { key: 'title', input: titleInput },
  { key: 'slug', input: slugInput },
  { key: 'categoryId', input: categorySelect },
  { key: 'tags', input: tagsInput },
  { key: 'body', input: bodyInput },
];

const categoriesQuery = useQuery({
  queryKey: ['console-categories'],
  queryFn: () => categoryApi.list(),
});

const articleQuery = useQuery({
  queryKey: computed(() => ['console-article', articleId.value]),
  queryFn: () => articleApi.get(articleId.value),
  enabled: computed(() => !isNew.value),
});

function snapshot(): string {
  return JSON.stringify({ ...form });
}

function applyArticle(article: Article): void {
  form.title = article.title;
  form.slug = article.slug;
  form.body = article.body;
  form.categoryId = article.categoryId;
  form.tagsText = article.tags.join(', ');
  version.value = article.version;
  status.value = article.status;
  loadedSnapshot.value = snapshot();
  dirty.value = false;
}

watch(
  () => articleQuery.data.value,
  (article) => {
    if (article) applyArticle(article);
  },
  { immediate: true },
);

watch(
  () => snapshot(),
  (current) => {
    dirty.value = loadedSnapshot.value !== '' && current !== loadedSnapshot.value;
  },
);

const editable = computed(() => isNew.value || status.value === 'draft');
const canReview = computed(() => session.canReview);

const availableActions = computed(() => {
  const actions: Array<'submit' | 'approve' | 'reject' | 'archive'> = [];
  if (status.value === 'draft') actions.push('submit');
  if (status.value === 'in_review' && canReview.value) actions.push('approve', 'reject');
  if (status.value === 'published' && canReview.value) actions.push('archive');
  return actions;
});

function payload(): { title: string; slug: string; body: string; categoryId: string; tags: string[] } | null {
  const tags = form.tagsText
    .split(',')
    .map((tag) => tag.trim())
    .filter((tag) => tag !== '');
  const parsed = formSchema.safeParse({
    title: form.title,
    slug: form.slug,
    body: form.body,
    categoryId: form.categoryId,
    tags,
  });
  if (!parsed.success) {
    fieldErrors.value = {};
    for (const issue of parsed.error.issues) {
      fieldErrors.value[String(issue.path[0])] = issue.message;
    }
    return null;
  }
  fieldErrors.value = {};
  return parsed.data;
}

async function save(): Promise<void> {
  formError.value = null;
  conflict.value = null;
  const body = payload();
  if (!body) {
    await focusFirstInvalid(FOCUS_TARGETS, Object.keys(fieldErrors.value), errorSurface);
    return;
  }
  pending.value = true;
  try {
    if (isNew.value) {
      const created = await articleApi.create(body);
      applyArticle(created);
      await queryClient.invalidateQueries({ queryKey: ['console-articles'] });
      await router.replace({ name: 'admin-article-edit', params: { id: created.id } });
      return;
    }
    if (version.value === null) return;
    const updated = await articleApi.update(articleId.value, body, version.value);
    applyArticle(updated);
    await queryClient.invalidateQueries({ queryKey: ['console-articles'] });
  } catch (error) {
    if (codeOf(error) === 'VERSION_CONFLICT') {
      conflict.value = 'Another editor saved this article first. Reload to see the latest version.';
    } else {
      formError.value = messageOf(error);
    }
  } finally {
    pending.value = false;
  }
}

async function reload(): Promise<void> {
  conflict.value = null;
  const fresh = await articleQuery.refetch();
  if (fresh.data) applyArticle(fresh.data);
}

async function transition(action: 'submit' | 'approve' | 'reject' | 'archive'): Promise<void> {
  if (version.value === null) return;
  formError.value = null;
  pending.value = true;
  try {
    const updated = await articleApi.transition(articleId.value, action, version.value);
    applyArticle(updated);
    await queryClient.invalidateQueries({ queryKey: ['console-articles'] });
  } catch (error) {
    formError.value = messageOf(error);
  } finally {
    pending.value = false;
  }
}

async function remove(): Promise<void> {
  if (version.value === null) return;
  if (!window.confirm('Delete this draft? The audit trail is preserved.')) return;
  pending.value = true;
  formError.value = null;
  try {
    await articleApi.remove(articleId.value, version.value);
    dirty.value = false;
    await queryClient.invalidateQueries({ queryKey: ['console-articles'] });
    await router.push({ name: 'admin-articles' });
  } catch (error) {
    formError.value =
      error instanceof ApiError && error.status === 409
        ? 'This article changed. Reload before deleting.'
        : messageOf(error);
  } finally {
    pending.value = false;
  }
}

onBeforeRouteLeave(() => {
  if (pending.value || !dirty.value) return true;
  return window.confirm('You have unsaved changes. Leave without saving?');
});
</script>

<template>
  <section aria-labelledby="editor-heading">
    <h1 id="editor-heading">{{ isNew ? 'New article' : 'Edit article' }}</h1>

    <p v-if="articleQuery.isPending.value && !isNew" role="status">Loading article…</p>
    <p v-else-if="articleQuery.isError.value" class="alert" role="alert">
      {{ messageOf(articleQuery.error.value) }}
      <button type="button" @click="reload()">Retry</button>
    </p>

    <p v-if="!isNew" class="muted">
      Status <span class="status">{{ status }}</span> · version {{ version ?? '—' }} · the editor sends
      <code>If-Match</code> with this version, so a stale save fails instead of overwriting.
    </p>

    <p v-if="conflict" class="alert" role="alert">
      {{ conflict }}
      <button type="button" @click="reload()">Reload the latest version</button>
    </p>
    <p v-if="formError" ref="errorSurface" class="alert" role="alert" tabindex="-1">{{ formError }}</p>

    <form class="stack" novalidate @submit.prevent="save">
      <div class="field">
        <label for="title">Title</label>
        <input id="title" ref="titleInput" v-model="form.title" type="text" maxlength="160" :disabled="!editable" />
        <p v-if="fieldErrors.title" class="alert">{{ fieldErrors.title }}</p>
      </div>
      <div class="field">
        <label for="slug">Slug</label>
        <input id="slug" ref="slugInput" v-model="form.slug" type="text" maxlength="120" :disabled="!editable" />
        <p v-if="fieldErrors.slug" class="alert">{{ fieldErrors.slug }}</p>
      </div>
      <div class="field">
        <label for="category">Category</label>
        <select id="category" ref="categorySelect" v-model="form.categoryId" :disabled="!editable">
          <option value="">Select a category</option>
          <option v-for="category in categoriesQuery.data.value?.items ?? []" :key="category.id" :value="category.id">
            {{ category.name }}
          </option>
        </select>
        <p v-if="fieldErrors.categoryId" class="alert">{{ fieldErrors.categoryId }}</p>
      </div>
      <div class="field">
        <label for="tags">Tags (comma separated, lowercase)</label>
        <input id="tags" ref="tagsInput" v-model="form.tagsText" type="text" :disabled="!editable" />
        <p v-if="fieldErrors.tags" class="alert">{{ fieldErrors.tags }}</p>
      </div>
      <div class="field">
        <label for="body">Body (plain text)</label>
        <textarea id="body" ref="bodyInput" v-model="form.body" :disabled="!editable"></textarea>
        <p v-if="fieldErrors.body" class="alert">{{ fieldErrors.body }}</p>
      </div>

      <div class="toolbar">
        <button v-if="editable" type="submit" :disabled="pending">
          {{ pending ? 'Saving…' : isNew ? 'Create draft' : 'Save changes' }}
        </button>
        <button
          v-for="action in availableActions"
          :key="action"
          type="button"
          :disabled="pending"
          @click="transition(action)"
        >
          {{ action }}
        </button>
        <button v-if="!isNew && status === 'draft'" type="button" :disabled="pending" @click="remove()">
          Delete draft
        </button>
        <RouterLink :to="{ name: 'admin-articles' }">Back to the list</RouterLink>
      </div>
      <p v-if="!editable" class="muted">
        Only drafts can be edited. Use the workflow buttons to move this article forward.
      </p>
    </form>
  </section>
</template>
