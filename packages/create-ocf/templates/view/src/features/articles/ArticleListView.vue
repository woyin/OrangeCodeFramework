<script setup lang="ts">
import { onMounted, onUnmounted, shallowRef } from "vue";
import { listArticles } from "./operations";
import type { ArticleSource } from "./operations";

const props = defineProps<{ source: ArticleSource }>();

type Result = Awaited<ReturnType<typeof listArticles>>;
type State =
  { status: "pending" | "error" } | { status: "ready"; result: Result };

const state = shallowRef<State>({ status: "pending" });
const controller = new AbortController();
const { signal } = controller;

async function load() {
  state.value = { status: "pending" };
  try {
    const result = await listArticles(props.source, signal);
    if (!signal.aborted) state.value = { status: "ready", result };
  } catch {
    if (!signal.aborted) state.value = { status: "error" };
  }
}

onMounted(load);
onUnmounted(() => controller.abort());
</script>

<template>
  <main>
    <h1>Articles</h1>
    <p v-if="state.status === 'pending'" role="status">Loading articles…</p>
    <template v-if="state.status === 'error'">
      <p role="alert">Could not load articles.</p>
      <button type="button" @click="load">Retry</button>
    </template>
    <template v-if="state.status === 'ready'">
      <ul v-if="state.result.items.length">
        <li v-for="article in state.result.items" :key="article.id">
          {{ article.title }}
        </li>
      </ul>
      <p v-else role="status">No articles yet.</p>
    </template>
  </main>
</template>

<style scoped>
main {
  box-sizing: border-box;
  max-width: 46rem;
  margin-inline: auto;
  padding: 2rem 1.25rem;
  color: #17221c;
  font:
    1rem/1.5 system-ui,
    sans-serif;
}

h1 {
  margin-block: 0 1rem;
}

button {
  padding: 0.375rem 0.75rem;
  color: inherit;
  font: inherit;
}
</style>
