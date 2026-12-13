<script setup lang="ts">
import { RouterLink } from 'vue-router';
</script>

<template>
  <section aria-labelledby="not-found-heading">
    <h1 id="not-found-heading">Page not found</h1>
    <p class="muted">The page you asked for does not exist or is no longer public.</p>
    <RouterLink :to="{ name: 'public-articles' }">Back to the public articles</RouterLink>
  </section>
</template>
