import { describe, expect, it } from 'vitest';
import { defineRoute } from '../src/index.ts';

const component = async () => ({ name: 'ArticleList' });

describe('route definitions', () => {
  it('freezes the declared route and keeps an optional permission', () => {
    const route = defineRoute({ id: 'articles.listPage', path: '/admin/articles', component, permission: 'articles.read' });
    expect(route).toEqual({ id: 'articles.listPage', path: '/admin/articles', component, permission: 'articles.read' });
    expect(Object.isFrozen(route)).toBe(true);
    expect(defineRoute({ id: 'articles.listPage', path: '/admin/articles', component })).not.toHaveProperty('permission');
    expect(defineRoute({ id: 'articles.index', path: '/', component: { name: 'Inline' } })).toMatchObject({ path: '/' });
    expect(defineRoute({ id: 'Articles.ListPage', path: '/admin/articles', component }).id).toBe('Articles.ListPage');
  });

  it('rejects an invalid declarative route without touching global state', () => {
    const cases: Array<[unknown, RegExp]> = [
      [{ path: '/articles', component }, /Invalid route ID/u],
      [{ id: '', path: '/articles', component }, /Invalid route ID/u],
      [{ id: '   ', path: '/articles', component }, /Invalid route ID/u],
      [{ id: null, path: '/articles', component }, /Invalid route ID/u],
      [{ id: 'articles.listPage', component }, /Invalid route path/u],
      [{ id: 'articles.listPage', path: 'articles' }, /Invalid route path/u],
      [{ id: 'articles.listPage', path: 42, component }, /Invalid route path/u],
      [{ id: 'articles.listPage', path: '/articles' }, /Route component is required/u],
      [{ id: 'articles.listPage', path: '/articles', component: null }, /Route component is required/u],
      [{ id: 'articles.listPage', path: '/articles', component: './ArticleList.vue' }, /Route component is required/u],
      [{ id: 'articles.listPage', path: '/articles', component, permission: 'Articles' }, /Invalid route permission/u],
      [{ id: 'articles.listPage', path: '/articles', component, permission: 7 }, /Invalid route permission/u],
    ];
    for (const [definition, message] of cases) {
      expect(() => defineRoute(definition as never)).toThrow(message);
    }
  });
});
