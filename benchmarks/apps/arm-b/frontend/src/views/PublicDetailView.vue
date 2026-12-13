<script setup lang="ts">
import { computed } from 'vue';
import { useRoute } from 'vue-router';
import { useQuery } from '@tanstack/vue-query';

import { ApiError } from '../api/client';
import { messageOf } from '../api/errors';
import { publicApi } from '../api/endpoints';

const route = useRoute();
const slug = computed(() => String(route.params.slug ?? ''));

const articleQuery = useQuery({
  queryKey: computed(() => ['public-article', slug.value]),
  queryFn: () => publicApi.article(slug.value),
});

const notFound = computed(
  () => articleQuery.error.value instanceof ApiError && articleQuery.error.value.status === 404,
);
</script>

<template>
  <article v-if="articleQuery.isPending.value" aria-busy="true">
    <p role="status">Loading article…</p>
  </article>

  <section v-else-if="notFound" aria-labelledby="missing-heading">
    <h1 id="missing-heading">Article not available</h1>
    <p class="muted">This article is not published, so it is not part of the public catalogue.</p>
    <RouterLink :to="{ name: 'public-articles' }">Back to the catalogue</RouterLink>
  </section>

  <section v-else-if="articleQuery.isError.value" aria-labelledby="error-heading">
    <h1 id="error-heading">The article could not be loaded</h1>
    <p class="alert" role="alert">{{ messageOf(articleQuery.error.value) }}</p>
    <button type="button" @click="articleQuery.refetch()">Retry</button>
  </section>

  <article v-else-if="articleQuery.data.value">
    <h1>{{ articleQuery.data.value.title }}</h1>
    <p class="muted">
      Published {{ new Date(articleQuery.data.value.publishedAt).toLocaleString() }} · slug
      <code>{{ articleQuery.data.value.slug }}</code>
    </p>
    <p v-if="articleQuery.data.value.tags.length > 0" class="muted">
      Tags: {{ articleQuery.data.value.tags.join(', ') }}
    </p>
    <!-- The public API returns escaped text, so it is rendered as text, never as HTML. -->
    <div class="prose">{{ articleQuery.data.value.body }}</div>
  </article>
</template>
