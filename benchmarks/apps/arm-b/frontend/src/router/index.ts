import { createRouter, createWebHistory } from 'vue-router';

import { useSessionStore } from '../stores/session';

const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', redirect: { name: 'public-articles' } },
    { path: '/articles', name: 'public-articles', component: () => import('../views/PublicListView.vue') },
    { path: '/articles/:slug', name: 'public-article', component: () => import('../views/PublicDetailView.vue') },
    { path: '/login', name: 'login', component: () => import('../views/LoginView.vue') },
    {
      path: '/admin',
      name: 'dashboard',
      component: () => import('../views/DashboardView.vue'),
      meta: { requiresAuth: true },
    },
    {
      path: '/admin/articles',
      name: 'admin-articles',
      component: () => import('../views/AdminArticlesView.vue'),
      meta: { requiresAuth: true },
    },
    {
      path: '/admin/articles/new',
      name: 'admin-article-new',
      component: () => import('../views/AdminArticleEditorView.vue'),
      meta: { requiresAuth: true },
    },
    {
      path: '/admin/articles/:id/edit',
      name: 'admin-article-edit',
      component: () => import('../views/AdminArticleEditorView.vue'),
      meta: { requiresAuth: true },
    },
    {
      path: '/admin/categories',
      name: 'admin-categories',
      component: () => import('../views/AdminCategoriesView.vue'),
      meta: { requiresAuth: true },
    },
    {
      path: '/admin/users',
      name: 'admin-users',
      component: () => import('../views/AdminUsersView.vue'),
      meta: { requiresAuth: true, requiresAdmin: true },
    },
    {
      path: '/admin/audit',
      name: 'admin-audit',
      component: () => import('../views/AdminAuditView.vue'),
      meta: { requiresAuth: true, requiresAdmin: true },
    },
    { path: '/:pathMatch(.*)*', name: 'not-found', component: () => import('../views/NotFoundView.vue') },
  ],
});

router.beforeEach(async (to) => {
  const session = useSessionStore();
  if (!session.loaded) {
    await session.load();
  }
  if (to.meta.requiresAuth && !session.user) {
    return { name: 'login', query: { redirect: to.fullPath } };
  }
  if (to.meta.requiresAdmin && !session.isAdmin) {
    return { name: 'dashboard' };
  }
  if (to.name === 'login' && session.user) {
    return { name: 'dashboard' };
  }
  return true;
});

export { router };
