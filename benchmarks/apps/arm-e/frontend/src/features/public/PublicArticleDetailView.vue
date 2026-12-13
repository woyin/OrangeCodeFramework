<script setup lang="ts">
import { OperationError, operationQueryOptions } from "@orangecode/orangeview";
import { useQuery } from "@tanstack/vue-query";
import { computed } from "vue";
import { RouterLink, useRoute } from "vue-router";
import { getPublicArticle } from "./operations";

const route = useRoute();
const slug = computed(() => String(route.params.slug ?? ""));

const article = useQuery(() =>
  operationQueryOptions(getPublicArticle, { slug: slug.value }, ["public.articles.get", slug.value]),
);

const missing = computed(
  () => article.error.value instanceof OperationError && article.error.value.code === "NOT_FOUND",
);
</script>

<template>
  <section aria-labelledby="article-title">
    <p v-if="article.isPending.value" role="status">Loading the article…</p>
    <div v-else-if="missing" role="alert">
      <h1 id="article-title">Article not found</h1>
      <p>The article is missing or is not published.</p>
    </div>
    <div v-else-if="article.isError.value" role="alert">
      <h1 id="article-title">The article could not load</h1>
      <button type="button" @click="article.refetch()">Try again</button>
    </div>
    <article v-else-if="article.data.value">
      <h1 id="article-title">{{ article.data.value.title }}</h1>
      <p class="meta">
        <time :datetime="article.data.value.publishedAt">
          {{ new Date(article.data.value.publishedAt).toLocaleString() }}
        </time>
        <span v-for="tag in article.data.value.tags" :key="tag" class="tag">{{ tag }}</span>
      </p>
      <p class="body">{{ article.data.value.body }}</p>
      <RouterLink :to="{ name: 'public.articles' }">Back to the catalog</RouterLink>
    </article>
  </section>
</template>
