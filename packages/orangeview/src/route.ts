import type { Component } from 'vue';

/** Lazy route component loader, for example `() => import('./ArticleList.vue')`. */
export type RouteLoader = () => Promise<unknown>;

/** Component accepted by a route: an eager Vue component or a lazy loader. */
export type RouteComponent = Component | RouteLoader;

/** Frozen route declaration that a name list, a router or static analysis can read. */
export interface RouteDefinition {
  readonly id: string;
  readonly path: string;
  readonly component: RouteComponent;
  readonly permission?: string;
}

/** Author input for {@link defineRoute}. */
export interface RouteDefinitionInput {
  id: string;
  path: string;
  component: RouteComponent;
  permission?: string;
}

const permissionIdentifier = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/u;

/**
 * Declares one application route as immutable data.
 * The identifier and the path are validated here; the component is loaded by the caller's router.
 */
export function defineRoute(definition: RouteDefinitionInput): RouteDefinition {
  const { id, path, component, permission } = definition;
  if (typeof id !== 'string' || id.trim().length === 0) throw new TypeError('Invalid route ID');
  if (typeof path !== 'string' || !path.startsWith('/')) throw new TypeError('Invalid route path');
  if (typeof component !== 'function' && (typeof component !== 'object' || component === null)) {
    throw new TypeError('Route component is required');
  }
  if (permission !== undefined && (typeof permission !== 'string' || !permissionIdentifier.test(permission))) {
    throw new TypeError('Invalid route permission');
  }
  return Object.freeze(permission === undefined ? { id, path, component } : { id, path, component, permission });
}
