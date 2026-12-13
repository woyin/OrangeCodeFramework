<script setup lang="ts">
import { operationQueryOptions } from "@orangecode/orangeview";
import { useQuery } from "@tanstack/vue-query";
import { ref } from "vue";
import { RouterLink } from "vue-router";
import { useSessionStore } from "../../platform/session";
import type { ArticleStatus } from "../../platform/schema";
import { listCategories } from "../categories/operations";
import { listArticles } from "./operations";

const session = useSessionStore();
const page = ref(1);
const pageSize = 10;
const statusFilter = ref<"" | ArticleStatus>("");
const search = ref("");
const categoryId = ref("");

const categories = useQuery(() =>
  operationQueryOptions(listCategories, { page: 1, pageSize: 100 }, ["categories.list"]),
);

const articles = useQuery(() =>
  operationQueryOptions(
    listArticles,
    {
      page: page.value,
      pageSize,
      ...(statusFilter.value ? { status: statusFilter.value } : {}),
      ...(search.value ? { q: search.value } : {}),
      ...(categoryId.value ? { categoryId: categoryId.value } : {}),
    },
    ["articles.list", page.value, statusFilter.value, search.value, categoryId.value],
  ),
);

function statusCount(status: ArticleStatus) {
  return useQuery(() =>
    operationQueryOptions(listArticles, { page: 1, pageSize: 1, status }, ["articles.count", status]),
  );
}

const draftCount = statusCount("draft");
const reviewCount = statusCount("in_review");
const publishedCount = statusCount("published");
const archivedCount = statusCount("archived");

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
  <section aria-labelledby="console-title">
    <h1 id="console-title">Article console</h1>
    <p>
      Signed in as <strong>{{ session.user?.displayName }}</strong> ({{ session.role }}).
    </p>
    <ul class="counts" aria-label="Article counts by state">
      <li>Draft: {{ draftCount.data.value?.total ?? 0 }}</li>
      <li>In review: {{ reviewCount.data.value?.total ?? 0 }}</li>
      <li>Published: {{ publishedCount.data.value?.total ?? 0 }}</li>
      <li>Archived: {{ archivedCount.data.value?.total ?? 0 }}</li>
    </ul>

    <p><RouterLink :to="{ name: 'articles.create' }">Create an article</RouterLink></p>

    <form class="filters" @submit.prevent="applyFilters">
      <label for="console-search">Search</label>
      <input id="console-search" v-model="search" type="search" name="q" autocomplete="off">
      <label for="console-status">State</label>
      <select id="console-status" v-model="statusFilter" name="status">
        <option value="">Any state</option>
        <option value="draft">draft</option>
        <option value="in_review">in review</option>
        <option value="published">published</option>
        <option value="archived">archived</option>
      </select>
      <label for="console-category">Category</label>
      <select id="console-category" v-model="categoryId" name="categoryId">
        <option value="">All categories</option>
        <option v-for="category in categories.data.value?.items ?? []" :key="category.id" :value="category.id">
          {{ category.name }}
        </option>
      </select>
      <button type="submit">Apply</button>
    </form>

    <p v-if="articles.isPending.value" role="status">Loading articles…</p>
    <div v-else-if="articles.isError.value" role="alert">
      <p>The article list could not load.</p>
      <button type="button" @click="articles.refetch()">Try again</button>
    </div>
    <p v-else-if="(articles.data.value?.items.length ?? 0) === 0" role="status">No article matches the filter.</p>
    <template v-else>
      <table>
        <caption>Articles you may work on</caption>
        <thead>
          <tr><th scope="col">Title</th><th scope="col">State</th><th scope="col">Version</th><th scope="col">Updated</th><th scope="col">Action</th></tr>
        </thead>
        <tbody>
          <tr v-for="article in articles.data.value?.items ?? []" :key="article.id">
            <td>{{ article.title }}</td>
            <td>{{ article.status }}</td>
            <td>{{ article.version }}</td>
            <td><time :datetime="article.updatedAt">{{ new Date(article.updatedAt).toLocaleString() }}</time></td>
            <td>
              <RouterLink v-if="article.status === 'draft'" :to="{ name: 'articles.edit', params: { id: article.id } }">
                Edit draft
              </RouterLink>
              <RouterLink v-else :to="{ name: 'articles.edit', params: { id: article.id } }">Review</RouterLink>
            </td>
          </tr>
        </tbody>
      </table>
      <nav class="pager" aria-label="Pagination">
        <button type="button" :disabled="page === 1" @click="previousPage">Previous</button>
        <span>Page {{ articles.data.value?.page }} · {{ articles.data.value?.total }} articles</span>
        <button type="button" :disabled="(articles.data.value?.total ?? 0) <= page * pageSize" @click="nextPage">Next</button>
      </nav>
    </template>
  </section>
</template>
