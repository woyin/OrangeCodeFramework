<script setup lang="ts">
import { useOperation } from "@orangecode/orangeview";
import { onMounted } from "vue";
import { listArticles } from "./operations";

const { state, execute } = useOperation(listArticles, { kind: "read" });

async function load() {
  try {
    await execute(undefined);
  } catch {
    // The operation state is the component's single source of error feedback.
  }
}

onMounted(load);
</script>

<template>
  <main>
    <h1>Articles</h1>
    <p v-if="state.status === 'pending'" role="status">Loading articles…</p>
    <template v-else-if="state.status === 'error'">
      <p role="alert">Articles could not load.</p>
      <button type="button" @click="load">Retry</button>
    </template>
    <ul v-else-if="state.status === 'success' && state.data.items.length">
      <li v-for="article in state.data.items" :key="article.id">{{ article.title }}</li>
    </ul>
    <p v-else-if="state.status === 'success'">No articles yet.</p>
  </main>
</template>
