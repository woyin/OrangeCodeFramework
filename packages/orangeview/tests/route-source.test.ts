import { describe, expect, it } from 'vitest';
import { discoverRoutes } from '../src/route-source.ts';

const header = 'import { defineRoute } from "@orangecode/orangeview";';
const read = (...lines: string[]) => discoverRoutes('src/features/sample/routes.ts', lines.join('\n'));
const discover = (...lines: string[]) => read(header, ...lines);

describe('static route discovery', () => {
  it('reads exported definitions and their optional permission', () => {
    const routes = discover(
      'export const articleListRoute = defineRoute({',
      '  id: "sample.list", path: "/admin/articles", permission: "sample.read",',
      '  component: () => import("./views/ArticleList.vue"),',
      '});',
      'export const healthRoute = defineRoute({',
      '  id: "sample.health", path: "/health",',
      '  component: () => { return import("./views/Health.vue"); },',
      '});',
    );
    expect(routes).toEqual([
      {
        symbol: 'articleListRoute', id: 'sample.list', path: '/admin/articles',
        component: './views/ArticleList.vue', permission: 'sample.read', line: 2,
      },
      {
        symbol: 'healthRoute', id: 'sample.health', path: '/health',
        component: './views/Health.vue', line: 6,
      },
    ]);
  });

  it('follows an aliased or namespace framework import', () => {
    expect(read(
      'import { defineRoute as declareRoute } from "@orangecode/orangeview";',
      'export const a = declareRoute({ id: "a", path: "/a", component: () => import("./A.vue") });',
    )).toEqual([expect.objectContaining({ symbol: 'a', component: './A.vue' })]);
    expect(read(
      'import * as orangeview from "@orangecode/orangeview";',
      'export const a = orangeview.defineRoute({ id: "a", path: "/a", component: () => import("./A.vue") });',
    )).toEqual([expect.objectContaining({ symbol: 'a', id: 'a' })]);
  });

  it('ignores definitions that are not exported framework calls', () => {
    const ignored = [
      [header, 'export const a = makeRoute({ id: "a", path: "/a", component: () => import("./A.vue") });'],
      ['import "side-effect";', 'export const a = 1;'],
      ['import defineRoute from "@orangecode/orangeview";',
        'export const a = defineRoute({ id: "a", path: "/a", component: () => import("./A.vue") });'],
      ['import { defineRoute } from "./platform";',
        'export const a = defineRoute({ id: "a", path: "/a", component: () => import("./A.vue") });'],
      [header, 'const a = defineRoute({ id: "a", path: "/a", component: () => import("./A.vue") });'],
      [header, 'export let a;'],
      [header, 'export const { a } = source;'],
      [header, 'export const a = value.defineRoute({ id: "a", path: "/a", component: () => import("./A.vue") });'],
      ['import * as orangeview from "@orangecode/orangeview";', 'export const a = orangeview.other({ id: "a" });'],
      [header, 'export const a = wrap(defineRoute({ id: "a", path: "/a", component: () => import("./A.vue") }));'],
      ['export const a = defineRoute({ id: "a", path: "/a", component: () => import("./A.vue") });'],
    ];
    for (const lines of ignored) expect(read(...lines)).toEqual([]);
  });

  it('rejects definitions that cannot be read statically', () => {
    const rejected: Array<[string, RegExp]> = [
      ['export const a = defineRoute();', /needs an object literal/u],
      ['export const a = defineRoute(factory());', /needs an object literal/u],
      ['export const a = defineRoute({ path: "/a", component: () => import("./A.vue") });', /static string id/u],
      ['export const a = defineRoute({ id: routeId, path: "/a", component: () => import("./A.vue") });', /static string id/u],
      ['export const a = defineRoute({ id: "", path: "/a", component: () => import("./A.vue") });', /static string id/u],
      ['export const a = defineRoute({ id: "a", component: () => import("./A.vue") });', /static string path/u],
      ['export const a = defineRoute({ id: "a", path: "/a" });', /lazy import component/u],
      ['export const a = defineRoute({ id: "a", path: "/a", component: () => load("./A.vue") });', /lazy import component/u],
      ['export const a = defineRoute({ id: "a", path: "/a", component: load });', /lazy import component/u],
      ['export const a = defineRoute({ id: "a", path: "/a", component: async () => { await ready; return import("./A.vue"); } });', /lazy import component/u],
      ['export const a = defineRoute({ id: "a", path: "/a", component: () => import(name) });', /lazy import component/u],
      ['export const a = defineRoute({ id: "a", path: "/a", component: () => import() });', /lazy import component/u],
      ['export const a = defineRoute({ id: "a", path: "/a", component: () => import("./A.vue", { with: {} }) });', /lazy import component/u],
      ['export const a = defineRoute({ id: "a", path: "/a", component: () => import("./A.vue"), permission: perm });', /static string permission/u],
    ];
    for (const [line, message] of rejected) expect(() => discover(line)).toThrow(message);
    expect(() => discover(
      "export const a = defineRoute({ id: 'a', path: '/a', component: () => import('./A.vue') });",
    )).not.toThrow();
    expect(discover(
      'export const a = defineRoute({ id: "a", path: "/a", component: () => import("./A.vue") });',
      'export const b = defineRoute({ id: "b", path: "/b", component: () => import("./B.vue") });',
    )).toHaveLength(2);
  });
});
