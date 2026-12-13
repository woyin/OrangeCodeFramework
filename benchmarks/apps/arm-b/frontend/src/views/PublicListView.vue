<script setup lang="ts">
import { computed, ref } from 'vue';
import { useQuery } from '@tanstack/vue-query';

import { messageOf } from '../api/errors';
import { publicApi } from '../api/endpoints';

const PAGE_SIZE = 10;

const search = ref('');
const categoryInput = ref('');
const categoryId = ref('');
const page = ref(1);

const categoriesQuery = useQuery({
  queryKey: ['public-categories'],
  queryFn: () => publicApi.categories(),
});

const articlesQuery = useQuery({
  queryKey: computed(() => ['public-articles', search.value, categoryId.value, page.value]),
  queryFn: () =>
    publicApi.articles({
      q: search.value || undefined,
      categoryId: categoryId.value || undefined,
      page: page.value,
      pageSize: PAGE_SIZE,
    }),
});

const total = computed(() => articlesQuery.data.value?.total ?? 0);
const pageCount = computed(() => Math.max(1, Math.ceil(total.value / PAGE_SIZE)));
const items = computed(() => articlesQuery.data.value?.items ?? []);

function applyFilters(): void {
  categoryId.value = categoryInput.value;
  page.value = 1;
}

function resetFilters(): void {
  search.value = '';
  categoryInput.value = '';
  categoryId.value = '';
  page.value = 1;
}

function goTo(next: number): void {
  page.value = Math.min(Math.max(1, next), pageCount.value);
}

function categoryName(id: string): string {
  return categoriesQuery.data.value?.items.find((category) => category.id === id)?.name ?? '—';
}
</script>

<template>
  <section aria-labelledby="public-heading">
    <h1 id="public-heading">Published articles</h1>
    <p class="muted">Only published articles are listed. Drafts and archived work stay private.</p>

    <form class="toolbar" role="search" @submit.prevent="applyFilters">
      <div class="field">
        <label for="search">Search title or body</label>
        <input id="search" v-model="search" type="search" maxlength="200" />
      </div>
      <div class="field">
        <label for="category">Category</label>
        <select id="category" v-model="categoryInput">
          <option value="">All categories</option>
          <option v-for="category in categoriesQuery.data.value?.items ?? []" :key="category.id" :value="category.id">
            {{ category.name }}
          </option>
        </select>
      </div>
      <button type="submit">Apply filters</button>
      <button type="button" @click="resetFilters">Reset</button>
    </form>

    <p v-if="articlesQuery.isPending.value" role="status">Loading articles…</p>
    <p v-else-if="articlesQuery.isError.value" class="alert" role="alert">
      {{ messageOf(articlesQuery.error.value) }}
      <button type="button" @click="articlesQuery.refetch()">Retry</button>
    </p>
    <p v-else-if="items.length === 0" role="status">No published article matches these filters.</p>

    <ul v-else class="article-list">
      <li v-for="article in items" :key="article.id">
        <h2>
          <RouterLink :to="{ name: 'public-article', params: { slug: article.slug } }">{{ article.title }}</RouterLink>
        </h2>
        <p class="muted">
          {{ categoryName(article.categoryId) }} · published {{ new Date(article.publishedAt).toLocaleString() }}
        </p>
        <p class="prose">{{ article.body.slice(0, 200) }}</p>
        <p v-if="article.tags.length > 0" class="muted">Tags: {{ article.tags.join(', ') }}</p>
      </li>
    </ul>

    <div class="pager">
      <button type="button" :disabled="page <= 1" @click="goTo(page - 1)">Previous</button>
      <span>Page {{ page }} of {{ pageCount }} · {{ total }} published</span>
      <button type="button" :disabled="page >= pageCount" @click="goTo(page + 1)">Next</button>
    </div>
  </section>
</template>
