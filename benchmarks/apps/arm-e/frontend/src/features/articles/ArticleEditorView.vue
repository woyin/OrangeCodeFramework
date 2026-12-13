<script setup lang="ts">
import { OperationError, operationQueryOptions, useMutationOperation } from "@orangecode/orangeview";
import { useQuery } from "@tanstack/vue-query";
import { computed, ref, watch } from "vue";
import { onBeforeRouteLeave, useRoute, useRouter } from "vue-router";
import { messageFor } from "../../platform/errors";
import { articleInputSchema } from "../../platform/schema";
import type { Article, ArticleInput, ArticleStatus } from "../../platform/schema";
import { useSessionStore } from "../../platform/session";
import { listCategories } from "../categories/operations";
import { createArticle, deleteArticle, getArticle, transitionArticle, updateArticle } from "./operations";

const route = useRoute();
const router = useRouter();
const session = useSessionStore();

const id = computed(() => (typeof route.params.id === "string" ? route.params.id : ""));
const creating = computed(() => id.value === "");

const form = ref<ArticleInput>({ title: "", slug: "", body: "", categoryId: "", tags: [] });
const tagText = ref("");
function snapshot() {
  return JSON.stringify([form.value, tagText.value]);
}
const baseline = ref(snapshot());
const version = ref(1);
const status = ref<ArticleStatus>("draft");
const message = ref("");
const fieldError = ref("");
const needsReload = ref(false);
const editable = computed(() => creating.value || status.value === "draft");

const categories = useQuery(() =>
  operationQueryOptions(listCategories, { page: 1, pageSize: 100 }, ["categories.list"]),
);

const loaded = useQuery(() => ({
  ...operationQueryOptions(getArticle, { id: id.value }, ["articles.get", id.value]),
  enabled: !creating.value,
}));

function apply(article: Article) {
  form.value = {
    title: article.title,
    slug: article.slug,
    body: article.body,
    categoryId: article.categoryId,
    tags: [...article.tags],
  };
  tagText.value = article.tags.join(", ");
  version.value = article.version;
  status.value = article.status;
  baseline.value = snapshot();
  message.value = "";
  fieldError.value = "";
  needsReload.value = false;
}

watch(
  () => loaded.data.value,
  (article) => {
    if (article) apply(article);
  },
  { immediate: true },
);

const dirty = computed(() => snapshot() !== baseline.value);

onBeforeRouteLeave(() => {
  if (!dirty.value) return true;
  return window.confirm("Discard the unsaved changes?");
});

const create = useMutationOperation(createArticle);
const update = useMutationOperation(updateArticle);
const transition = useMutationOperation(transitionArticle);
const remove = useMutationOperation(deleteArticle);

function parseForm(): ArticleInput | undefined {
  const tags = tagText.value.split(",").map((tag) => tag.trim()).filter((tag) => tag !== "");
  const parsed = articleInputSchema.safeParse({ ...form.value, tags });
  if (!parsed.success) {
    fieldError.value = parsed.error.issues[0]?.message ?? "The form is not valid.";
    return undefined;
  }
  fieldError.value = "";
  return parsed.data;
}

async function save() {
  message.value = "";
  const input = parseForm();
  if (!input) return;
  try {
    if (creating.value) {
      const submitted = snapshot();
      const created = await create.mutateAsync(input);
      baseline.value = submitted;
      await router.replace({ name: "articles.edit", params: { id: created.id } });
      return;
    }
    apply(await update.mutateAsync({ id: id.value, ifMatch: version.value, body: input }));
  } catch (failure) {
    // A stale version is never hidden: the operator must reload and retry.
    needsReload.value = failure instanceof OperationError && failure.code === "VERSION_CONFLICT";
    message.value = messageFor(failure);
  }
}

async function runAction(action: "submit" | "approve" | "reject" | "archive") {
  message.value = "";
  if (action === "archive" && !window.confirm("Archive this article? Archived is terminal.")) return;
  try {
    apply(await transition.mutateAsync({ id: id.value, ifMatch: version.value, action }));
  } catch (failure) {
    needsReload.value = failure instanceof OperationError && failure.code === "VERSION_CONFLICT";
    message.value = messageFor(failure);
  }
}

async function removeArticle() {
  message.value = "";
  if (!window.confirm("Delete this draft article?")) return;
  try {
    await remove.mutateAsync({ id: id.value, ifMatch: version.value });
    await router.push({ name: "articles.console" });
  } catch (failure) {
    needsReload.value = failure instanceof OperationError && failure.code === "VERSION_CONFLICT";
    message.value = messageFor(failure);
  }
}

async function reload() {
  message.value = "";
  needsReload.value = false;
  await loaded.refetch();
}
</script>

<template>
  <section aria-labelledby="editor-title">
    <h1 id="editor-title">{{ creating ? "New article" : "Article" }}</h1>
    <p v-if="!creating">
      State <strong>{{ status }}</strong> · version <strong>{{ version }}</strong>
    </p>

    <p v-if="message" role="alert">{{ message }}</p>
    <template v-if="needsReload">
      <p role="alert">The article changed after it was loaded. Reload before saving again.</p>
      <button type="button" @click="reload">Reload the current version</button>
    </template>

    <form novalidate @submit.prevent="save">
      <fieldset :disabled="!editable">
        <legend>Content</legend>
        <p>
          <label for="article-title">Title</label>
          <input id="article-title" v-model="form.title" type="text" name="title" maxlength="160" required>
        </p>
        <p>
          <label for="article-slug">Slug</label>
          <input id="article-slug" v-model="form.slug" type="text" name="slug" maxlength="120" required>
        </p>
        <p>
          <label for="article-category">Category</label>
          <select id="article-category" v-model="form.categoryId" name="categoryId" required>
            <option value="" disabled>Choose a category</option>
            <option v-for="category in categories.data.value?.items ?? []" :key="category.id" :value="category.id">
              {{ category.name }}
            </option>
          </select>
        </p>
        <p>
          <label for="article-tags">Tags</label>
          <input id="article-tags" v-model="tagText" type="text" name="tags" aria-describedby="article-tags-hint">
          <span id="article-tags-hint">Comma separated, lowercase, at most ten tags.</span>
        </p>
        <p>
          <label for="article-body">Body</label>
          <textarea id="article-body" v-model="form.body" name="body" rows="12" required />
        </p>
      </fieldset>
      <p v-if="fieldError" role="alert">{{ fieldError }}</p>
      <button v-if="editable" type="submit" :disabled="create.isPending.value || update.isPending.value">
        {{ creating ? "Create draft" : "Save draft" }}
      </button>
    </form>

    <template v-if="!creating">
      <h2>Workflow</h2>
      <p>
        <button v-if="status === 'draft'" type="button" :disabled="transition.isPending.value" @click="runAction('submit')">
          Submit for review
        </button>
        <template v-if="session.canModerate">
          <button v-if="status === 'in_review'" type="button" :disabled="transition.isPending.value" @click="runAction('approve')">Publish</button>
          <button v-if="status === 'in_review'" type="button" :disabled="transition.isPending.value" @click="runAction('reject')">Reject to draft</button>
          <button v-if="status === 'published'" type="button" :disabled="transition.isPending.value" @click="runAction('archive')">Archive</button>
        </template>
      </p>
      <p>
        <button v-if="status === 'draft'" type="button" :disabled="remove.isPending.value" @click="removeArticle">
          Delete draft
        </button>
      </p>
    </template>
  </section>
</template>
