<script setup lang="ts">
import { useQuery } from '@tanstack/vue-query';

import { messageOf } from '../api/errors';
import { articleApi } from '../api/endpoints';
import { useSessionStore } from '../stores/session';
import type { ArticleStatus } from '../api/schemas';

const session = useSessionStore();
const statuses: ArticleStatus[] = ['draft', 'in_review', 'published', 'archived'];

const countsQuery = useQuery({
  queryKey: ['article-counts'],
  queryFn: async (): Promise<Record<ArticleStatus, number>> => {
    const entries = await Promise.all(
      statuses.map(async (status) => {
        const page = await articleApi.list({ status, page: 1, pageSize: 1 });
        return [status, page.total] as const;
      }),
    );
    return Object.fromEntries(entries) as Record<ArticleStatus, number>;
  },
});
</script>

<template>
  <section aria-labelledby="dashboard-heading">
    <h1 id="dashboard-heading">Editorial console</h1>
    <p v-if="session.user" class="muted">
      Signed in as {{ session.user.displayName }} ({{ session.user.role }}). Authors see only their own articles.
    </p>

    <p v-if="countsQuery.isPending.value" role="status">Loading article counts…</p>
    <p v-else-if="countsQuery.isError.value" class="alert" role="alert">{{ messageOf(countsQuery.error.value) }}</p>
    <table v-else-if="countsQuery.data.value">
      <caption class="muted">Articles you can access, by status</caption>
      <thead>
        <tr>
          <th scope="col">Status</th>
          <th scope="col">Articles</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="status in statuses" :key="status">
          <th scope="row">{{ status }}</th>
          <td>{{ countsQuery.data.value[status] }}</td>
        </tr>
      </tbody>
    </table>

    <div class="toolbar">
      <RouterLink :to="{ name: 'admin-articles' }">Open the article list</RouterLink>
      <RouterLink :to="{ name: 'admin-article-new' }">Create an article</RouterLink>
    </div>
  </section>
</template>
