<script setup lang="ts">
import { computed, ref } from 'vue';
import { useQuery } from '@tanstack/vue-query';

import { messageOf } from '../api/errors';
import { auditApi } from '../api/endpoints';

const page = ref(1);

const auditQuery = useQuery({
  queryKey: computed(() => ['audit', page.value]),
  queryFn: () => auditApi.list(page.value),
});

const items = computed(() => auditQuery.data.value?.items ?? []);
const total = computed(() => auditQuery.data.value?.total ?? 0);
const pageCount = computed(() => Math.max(1, Math.ceil(total.value / 20)));

function goTo(next: number): void {
  page.value = Math.min(Math.max(1, next), pageCount.value);
}
</script>

<template>
  <section aria-labelledby="audit-heading">
    <h1 id="audit-heading">Audit log</h1>
    <p class="muted">
      Append-only record of successful mutations. Deletions keep their audit trail. Ordering is timestamp descending,
      then id ascending.
    </p>

    <p v-if="auditQuery.isPending.value" role="status">Loading audit events…</p>
    <p v-else-if="auditQuery.isError.value" class="alert" role="alert">
      {{ messageOf(auditQuery.error.value) }}
      <button type="button" @click="auditQuery.refetch()">Retry</button>
    </p>
    <p v-else-if="items.length === 0" role="status">No audit events recorded yet.</p>

    <table v-else>
      <caption class="muted">{{ total }} events</caption>
      <thead>
        <tr>
          <th scope="col">Timestamp</th>
          <th scope="col">Action</th>
          <th scope="col">Target</th>
          <th scope="col">Actor</th>
          <th scope="col">Request</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="event in items" :key="event.id">
          <td>{{ new Date(event.timestamp).toLocaleString() }}</td>
          <td>{{ event.action }}</td>
          <td>{{ event.targetType }} {{ event.targetId.slice(0, 8) }}</td>
          <td>{{ event.actorId.slice(0, 8) }}</td>
          <td class="muted">{{ event.requestId.slice(0, 8) }}</td>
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
