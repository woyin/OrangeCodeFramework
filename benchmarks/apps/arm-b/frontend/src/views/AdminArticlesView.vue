<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useQuery } from '@tanstack/vue-query';

import { messageOf } from '../api/errors';
import { articleApi, categoryApi } from '../api/endpoints';
import type { ArticleStatus } from '../api/schemas';

const PAGE_SIZE = 20;
const statuses: ArticleStatus[] = ['draft', 'in_review', 'published', 'archived'];

const status = ref<ArticleStatus | ''>('');
const search = ref('');
const categoryInput = ref('');
const categoryId = ref('');
const page = ref(1);

const categoriesQuery = useQuery({
  queryKey: ['console-categories'],
  queryFn: () => categoryApi.list(),
});

const articlesQuery = useQuery({
  queryKey: computed(() => ['console-articles', status.value, search.value, categoryId.value, page.value]),
  queryFn: () =>
    articleApi.list({
      status: status.value,
      q: search.value || undefined,
      categoryId: categoryId.value || undefined,
      page: page.value,
      pageSize: PAGE_SIZE,
    }),
});

watch([status, search, categoryId], () => {
  page.value = 1;
});

const items = computed(() => articlesQuery.data.value?.items ?? []);
const total = computed(() => articlesQuery.data.value?.total ?? 0);
const pageCount = computed(() => Math.max(1, Math.ceil(total.value / PAGE_SIZE)));

function applyFilters(): void {
  categoryId.value = categoryInput.value;
  page.value = 1;
}

function resetFilters(): void {
  status.value = '';
  search.value = '';
  categoryInput.value = '';
  categoryId.value = '';
  page.value = 1;
}

function categoryName(id: string): string {
  return categoriesQuery.data.value?.items.find((category) => category.id === id)?.name ?? '—';
}

function goTo(next: number): void {
  page.value = Math.min(Math.max(1, next), pageCount.value);
}
</script>

<template>
  <section aria-labelledby="articles-heading">
    <h1 id="articles-heading">Articles</h1>
    <p class="muted">Authors see only their own articles. Editors and administrators see every article.</p>

    <form class="toolbar" @submit.prevent="applyFilters">
      <div class="field">
        <label for="q">Search title or body</label>
        <input id="q" v-model="search" type="search" maxlength="200" />
      </div>
      <div class="field">
        <label for="status">Status</label>
        <select id="status" v-model="status">
          <option value="">All statuses</option>
          <option v-for="value in statuses" :key="value" :value="value">{{ value }}</option>
        </select>
      </div>
      <div class="field">
        <label for="console-category">Category</label>
        <select id="console-category" v-model="categoryInput">
          <option value="">All categories</option>
          <option v-for="category in categoriesQuery.data.value?.items ?? []" :key="category.id" :value="category.id">
            {{ category.name }}
          </option>
        </select>
      </div>
      <button type="submit">Apply filters</button>
      <button type="button" @click="resetFilters">Reset</button>
      <RouterLink :to="{ name: 'admin-article-new' }">New article</RouterLink>
    </form>

    <p v-if="articlesQuery.isPending.value" role="status">Loading articles…</p>
    <p v-else-if="articlesQuery.isError.value" class="alert" role="alert">
      {{ messageOf(articlesQuery.error.value) }}
      <button type="button" @click="articlesQuery.refetch()">Retry</button>
    </p>
    <p v-else-if="items.length === 0" role="status">No article matches these filters.</p>

    <table v-else>
      <caption class="muted">{{ total }} articles</caption>
      <thead>
        <tr>
          <th scope="col">Title</th>
          <th scope="col">Status</th>
          <th scope="col">Category</th>
          <th scope="col">Version</th>
          <th scope="col">Updated</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="article in items" :key="article.id">
          <td>
            <RouterLink :to="{ name: 'admin-article-edit', params: { id: article.id } }">
              {{ article.title }}
            </RouterLink>
            <div class="muted">{{ article.slug }}</div>
          </td>
          <td><span class="status">{{ article.status }}</span></td>
          <td>{{ categoryName(article.categoryId) }}</td>
          <td>{{ article.version }}</td>
          <td>{{ new Date(article.updatedAt).toLocaleString() }}</td>
        </tr>
      </tbody>
    </table>

    <div class="pager">
      <button type="button" :disabled="page <= 1" @click="goTo(page - 1)">Previous</button>
      <span>Page {{ page }} of {{ pageCount }}</span>
      <button type="button" :disabled="page >= pageCount" @click="goTo(page + 1)">Next</button>
    </div>
  </section>
</template>

<style scoped>
td a {
  display: block;
  overflow-wrap: anywhere;
}
</style>
