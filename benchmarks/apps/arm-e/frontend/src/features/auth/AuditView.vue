<script setup lang="ts">
import { operationQueryOptions } from "@orangecode/orangeview";
import { useQuery } from "@tanstack/vue-query";
import { ref } from "vue";
import { listAudit } from "./operations";

const page = ref(1);
const pageSize = 20;
const audit = useQuery(() => operationQueryOptions(listAudit, { page: page.value, pageSize }, ["auth.audit", page.value]));

function nextPage() {
  page.value += 1;
}

function previousPage() {
  if (page.value > 1) page.value -= 1;
}
</script>

<template>
  <section aria-labelledby="audit-title">
    <h1 id="audit-title">Audit trail</h1>
    <p v-if="audit.isPending.value" role="status">Loading the audit trail…</p>
    <p v-else-if="audit.isError.value" role="alert">The audit trail could not load.</p>
    <template v-else>
      <p v-if="(audit.data.value?.items.length ?? 0) === 0" role="status">No audit event is recorded yet.</p>
      <div v-else class="audit-table" role="region" aria-label="Recorded mutations" tabindex="0">
        <table>
          <caption>Recorded mutations, newest first</caption>
          <thead>
            <tr><th scope="col">Timestamp</th><th scope="col">Action</th><th scope="col">Target</th><th scope="col">Request</th></tr>
          </thead>
          <tbody>
            <tr v-for="event in audit.data.value?.items ?? []" :key="event.id">
              <td><time :datetime="event.timestamp">{{ new Date(event.timestamp).toLocaleString() }}</time></td>
              <td>{{ event.action }}</td>
              <td>{{ event.targetType }} {{ event.targetId }}</td>
              <td>{{ event.requestId }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <nav class="pager" aria-label="Pagination">
        <button type="button" :disabled="page === 1" @click="previousPage">Previous</button>
        <span>Page {{ audit.data.value?.page }} · {{ audit.data.value?.total }} events</span>
        <button type="button" :disabled="(audit.data.value?.total ?? 0) <= page * pageSize" @click="nextPage">Next</button>
      </nav>
    </template>
  </section>
</template>

<style scoped>
.audit-table {
  overflow-x: auto;
}
</style>
