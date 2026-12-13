<template>
  <section aria-labelledby="not-found-title">
    <h1 id="not-found-title">Page not found</h1>
    <p>The page you requested does not exist.</p>
    <RouterLink :to="{ name: 'public.articles' }">Back to the catalog</RouterLink>
  </section>
</template>
