<script setup lang="ts">
import { operationQueryOptions } from "@orangecode/orangeview";
import { useQuery } from "@tanstack/vue-query";
import { ref } from "vue";
import { RouterLink } from "vue-router";
import { listPublicArticles, listPublicCategories } from "./operations";

const page = ref(1);
const search = ref("");
const categoryId = ref("");
const pageSize = 5;

const categories = useQuery(() =>
  operationQueryOptions(listPublicCategories, { page: 1, pageSize: 100 }, ["public.categories.list"]),
);

const articles = useQuery(() =>
  operationQueryOptions(
    listPublicArticles,
    {
      page: page.value,
      pageSize,
      ...(search.value ? { q: search.value } : {}),
      ...(categoryId.value ? { categoryId: categoryId.value } : {}),
    },
    ["public.articles.list", page.value, search.value, categoryId.value],
  ),
);

function applyFilters() {
  page.value = 1;
}

function nextPage() {
  page.value += 1;
}

function previousPage() {
  if (page.value > 1) page.value -= 1;
}
</script>

<template>
  <section aria-labelledby="catalog-title">
    <h1 id="catalog-title">Article catalog</h1>
    <form class="filters" @submit.prevent="applyFilters">
      <label for="catalog-search">Search</label>
      <input id="catalog-search" v-model="search" type="search" name="q" autocomplete="off">
      <label for="catalog-category">Category</label>
      <select id="catalog-category" v-model="categoryId" name="categoryId">
        <option value="">All categories</option>
        <option v-for="category in categories.data.value?.items ?? []" :key="category.id" :value="category.id">
          {{ category.name }}
        </option>
      </select>
      <button type="submit">Apply</button>
    </form>

    <p v-if="articles.isPending.value" role="status">Loading articles…</p>
    <div v-else-if="articles.isError.value" role="alert">
      <p>The catalog could not load.</p>
      <button type="button" @click="articles.refetch()">Try again</button>
    </div>
    <p v-else-if="(articles.data.value?.items.length ?? 0) === 0" role="status">No published article matches the filter.</p>
    <template v-else>
      <ul class="articles">
        <li v-for="article in articles.data.value?.items ?? []" :key="article.id">
          <article>
            <h2>
              <RouterLink :to="{ name: 'public.article', params: { slug: article.slug } }">
                {{ article.title }}
              </RouterLink>
            </h2>
            <p>{{ article.body.slice(0, 180) }}</p>
            <p class="meta">
              <time :datetime="article.publishedAt">{{ new Date(article.publishedAt).toLocaleDateString() }}</time>
              <span v-for="tag in article.tags" :key="tag" class="tag">{{ tag }}</span>
            </p>
          </article>
        </li>
      </ul>
      <nav class="pager" aria-label="Pagination">
        <button type="button" :disabled="page === 1" @click="previousPage">Previous</button>
        <span>Page {{ articles.data.value?.page }} of {{ Math.max(1, Math.ceil((articles.data.value?.total ?? 0) / pageSize)) }}</span>
        <button type="button" :disabled="(articles.data.value?.total ?? 0) <= page * pageSize" @click="nextPage">Next</button>
      </nav>
    </template>
  </section>
</template>
