<script setup lang="ts">
import { operationQueryOptions } from "@orangecode/orangeview";
import { useQuery } from "@tanstack/vue-query";
import { computed } from "vue";
import { RouterLink } from "vue-router";
import { useSessionStore } from "../../platform/session";
import type { ArticleStatus } from "../../platform/schema";
import { listArticles } from "./operations";

const session = useSessionStore();

/** Every state the console can show; the list endpoint scopes rows to what the session may read. */
const STATUSES = ["draft", "in_review", "published", "archived"] as const satisfies readonly ArticleStatus[];

/**
 * The dashboard only needs each state's total, so it asks for a one-row page and
 * reads `total`. Scope cached totals to the current user and role while keeping
 * the operation id first so article mutations still invalidate the counters.
 */
function statusCount(status: ArticleStatus) {
  return useQuery(() => ({
    ...operationQueryOptions(
      listArticles,
      { page: 1, pageSize: 1, status },
      ["articles.list", "dashboard", session.user?.id, session.role, status],
    ),
    enabled: session.isAuthenticated,
  }));
}

const counts = {
  draft: statusCount("draft"),
  in_review: statusCount("in_review"),
  published: statusCount("published"),
  archived: statusCount("archived"),
};

const loading = computed(() => STATUSES.some((status) => counts[status].isPending.value));
const failed = computed(() => STATUSES.some((status) => counts[status].isError.value));

function retry() {
  for (const status of STATUSES) void counts[status].refetch();
}
</script>

<template>
  <section aria-labelledby="dashboard-title">
    <h1 id="dashboard-title">Dashboard</h1>
    <p>
      Signed in as <strong>{{ session.user?.displayName }}</strong> ({{ session.role }}).
      Authors see only their own articles.
    </p>

    <p v-if="loading" role="status">Loading article counts…</p>
    <div v-else-if="failed" role="alert">
      <p>Article counts could not load.</p>
      <button type="button" @click="retry">Try again</button>
    </div>
    <table v-else>
      <caption>Articles you can access, by state</caption>
      <thead>
        <tr><th scope="col">State</th><th scope="col">Articles</th></tr>
      </thead>
      <tbody>
        <tr v-for="status in STATUSES" :key="status">
          <th scope="row">{{ status }}</th>
          <td>{{ counts[status].data.value?.total ?? 0 }}</td>
        </tr>
      </tbody>
    </table>

    <nav aria-label="Console">
      <ul>
        <li><RouterLink :to="{ name: 'articles.console' }">All articles</RouterLink></li>
        <li><RouterLink :to="{ name: 'articles.create' }">Create an article</RouterLink></li>
        <li><RouterLink :to="{ name: 'categories.console' }">Categories</RouterLink></li>
        <li v-if="session.isAdmin"><RouterLink :to="{ name: 'auth.users' }">Users</RouterLink></li>
        <li v-if="session.isAdmin"><RouterLink :to="{ name: 'auth.audit' }">Audit</RouterLink></li>
      </ul>
    </nav>
  </section>
</template>
