<script setup lang="ts">
import { operationQueryOptions, useMutationOperation } from "@orangecode/orangeview";
import { useQuery } from "@tanstack/vue-query";
import { ref } from "vue";
import { messageFor } from "../../platform/errors";
import { useSessionStore } from "../../platform/session";
import { createCategory, deleteCategory, listCategories, updateCategory } from "./operations";

const session = useSessionStore();
const message = ref("");
const name = ref("");
const slug = ref("");
const editingId = ref("");
const editingName = ref("");
const editingSlug = ref("");

const categories = useQuery(() =>
  operationQueryOptions(listCategories, { page: 1, pageSize: 100 }, ["categories.list"]),
);

const create = useMutationOperation(createCategory);
const update = useMutationOperation(updateCategory);
const remove = useMutationOperation(deleteCategory);

async function submitCreate() {
  message.value = "";
  try {
    await create.mutateAsync({ name: name.value.trim(), slug: slug.value.trim() });
    name.value = "";
    slug.value = "";
    await categories.refetch();
  } catch (failure) {
    message.value = messageFor(failure);
  }
}

function startEdit(id: string, currentName: string, currentSlug: string) {
  editingId.value = id;
  editingName.value = currentName;
  editingSlug.value = currentSlug;
}

async function submitEdit() {
  message.value = "";
  try {
    await update.mutateAsync({ id: editingId.value, name: editingName.value.trim(), slug: editingSlug.value.trim() });
    editingId.value = "";
    await categories.refetch();
  } catch (failure) {
    message.value = messageFor(failure);
  }
}

async function submitDelete(id: string) {
  message.value = "";
  if (!window.confirm("Delete this category?")) return;
  try {
    await remove.mutateAsync({ id });
    await categories.refetch();
  } catch (failure) {
    message.value = messageFor(failure);
  }
}
</script>

<template>
  <section aria-labelledby="categories-title">
    <h1 id="categories-title">Categories</h1>
    <p v-if="message" role="alert">{{ message }}</p>

    <form v-if="session.canModerate" class="inline" @submit.prevent="submitCreate">
      <fieldset>
        <legend>New category</legend>
        <label for="category-name">Name</label>
        <input id="category-name" v-model="name" type="text" name="name" maxlength="100" required>
        <label for="category-slug">Slug</label>
        <input id="category-slug" v-model="slug" type="text" name="slug" maxlength="120" required>
        <button type="submit" :disabled="create.isPending.value">Create</button>
      </fieldset>
    </form>

    <p v-if="categories.isPending.value" role="status">Loading categories…</p>
    <p v-else-if="categories.isError.value" role="alert">The category list could not load.</p>
    <p v-else-if="(categories.data.value?.items.length ?? 0) === 0" role="status">No category exists yet.</p>
    <ul v-else>
      <li v-for="category in categories.data.value?.items ?? []" :key="category.id">
        <template v-if="editingId === category.id">
          <label :for="`edit-name-${category.id}`">Name</label>
          <input :id="`edit-name-${category.id}`" v-model="editingName" type="text" maxlength="100">
          <label :for="`edit-slug-${category.id}`">Slug</label>
          <input :id="`edit-slug-${category.id}`" v-model="editingSlug" type="text" maxlength="120">
          <button type="button" :disabled="update.isPending.value" @click="submitEdit">Save</button>
          <button type="button" @click="editingId = ''">Cancel</button>
        </template>
        <template v-else>
          <span>{{ category.name }} ({{ category.slug }})</span>
          <template v-if="session.canModerate">
            <button type="button" @click="startEdit(category.id, category.name, category.slug)">Rename</button>
            <button type="button" :disabled="remove.isPending.value" @click="submitDelete(category.id)">Delete</button>
          </template>
        </template>
      </li>
    </ul>
  </section>
</template>
