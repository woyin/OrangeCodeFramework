import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vue from '@vitejs/plugin-vue';
import { build, createServer } from 'vite';
import { expect, it, vi } from 'vitest';
import { orangeviewRegistry } from '../src/vite.ts';

function starter() {
  const temporary = fileURLToPath(new URL('../../../.ocf/', import.meta.url));
  mkdirSync(temporary, { recursive: true });
  const workspaceRoot = mkdtempSync(join(temporary, 'm3-vite-'));
  const root = join(workspaceRoot, 'frontend');
  const featureDir = join(root, 'src/features/sample');
  const manifestPath = join(featureDir, 'feature.json');
  const routesPath = join(featureDir, 'routes.ts');
  const registry = join(root, '.ocf/generated/registry.ts');
  mkdirSync(featureDir, { recursive: true });
  mkdirSync(join(root, 'node_modules'));
  const vue = dirname(createRequire(import.meta.url).resolve('vue/package.json'));
  symlinkSync(vue, join(root, 'node_modules/vue'), 'junction');
  writeFileSync(join(root, 'index.html'), '<!doctype html><script type="module" src="/src/main.ts"></script>');
  writeFileSync(join(root, 'src/main.ts'), [
    'import { routes } from "../.ocf/generated/registry.ts";',
    'Reflect.set(window, "route", routes[0]);',
  ].join('\n'));
  writeFileSync(join(featureDir, 'Sample.vue'), '<template><p>Native Vue route</p></template>');
  const manifest = (routePath?: string) => ({
    schemaVersion: '1.1', id: 'sample', stack: 'view', name: 'Sample', description: 'Route test',
    entrypoint: 'Sample.vue', dependencies: [], operations: [], rules: [], acceptance: [],
    ...(routePath === undefined ? {} : { routes: [{ id: 'sample.index', path: routePath, component: 'Sample.vue' }] }),
  });
  const update = (routePath?: string) => writeFileSync(manifestPath, JSON.stringify(manifest(routePath)));
  const routes = (path: string, extra = '') => writeFileSync(routesPath, [
    'import { defineRoute } from "@orangecode/orangeview";',
    'export const articleListRoute = defineRoute({',
    '  id: "sample.list",',
    `  path: "${path}",`,
    '  permission: "sample.read",',
    '  component: () => import("./Sample.vue"),',
    '});',
    extra,
  ].join('\n'));
  update('/sample');
  return {
    workspaceRoot, root, registry, manifestPath, update, routes,
    cleanup: () => rmSync(workspaceRoot, { recursive: true, force: true }),
  };
}

function plugins(app: ReturnType<typeof starter>) {
  return [vue(), orangeviewRegistry({ workspaceRoot: app.workspaceRoot })];
}

it('builds a native Vue application with the generated lazy registry and rejects invalid input', async () => {
  const app = starter();
  try {
    const options = {
      root: app.root, configFile: false as const, logLevel: 'silent' as const, plugins: plugins(app),
    };
    await build(options);
    const generated = readFileSync(app.registry, 'utf8');
    expect(generated).toContain('path: "/sample"');
    expect(generated).toContain('import("../../src/features/sample/Sample.vue")');
    const output = join(app.root, 'dist/assets');
    expect(readdirSync(output).some((filename) => filename.startsWith('Sample-') && filename.endsWith('.js'))).toBe(true);
    await build(options);
    expect(readFileSync(app.registry, 'utf8')).toBe(generated);

    app.update('sample');
    await expect(build(options)).rejects.toThrow(/OCF-SCHEMA-MANIFEST/);
    expect(readFileSync(app.registry, 'utf8')).toBe(generated);
  } finally {
    app.cleanup();
  }
});

it('discovers exported defineRoute calls when the manifest omits routes', async () => {
  const app = starter();
  try {
    mkdirSync(join(app.root, 'src/features/sample/views'), { recursive: true });
    writeFileSync(join(app.root, 'src/features/sample/views/ArticleList.vue'), '<template><p>Discovered</p></template>');
    app.update();
    writeFileSync(join(app.root, 'src/features/sample/routes.ts'), [
      'import { defineRoute } from "@orangecode/orangeview";',
      'const privateRoute = defineRoute({',
      '  id: "sample.private", path: "/private", component: () => import("./views/ArticleList.vue"),',
      '});',
      'export const articleListRoute = defineRoute({',
      '  id: "sample.list", path: "/sample/articles", permission: "sample.read",',
      '  component: () => import("./views/ArticleList.vue"),',
      '});',
    ].join('\n'));
    await build({ root: app.root, configFile: false as const, logLevel: 'silent' as const, plugins: plugins(app) });
    const generated = readFileSync(app.registry, 'utf8');
    expect(generated).toContain('name: "sample.list"');
    expect(generated).toContain('path: "/sample/articles"');
    expect(generated).toContain('import("../../src/features/sample/views/ArticleList.vue")');
    expect(generated).toContain('"permission":"sample.read"');
    expect(generated).not.toContain('/private');
  } finally {
    app.cleanup();
  }
});

it('rejects discovered route components that are not relative lazy imports', async () => {
  const app = starter();
  try {
    app.update();
    writeFileSync(join(app.root, 'src/features/sample/routes.ts'), [
      'import { defineRoute } from "@orangecode/orangeview";',
      'export const aliasedRoute = defineRoute({',
      '  id: "sample.alias", path: "/alias", component: () => import("@/features/sample/Sample.vue"),',
      '});',
    ].join('\n'));
    await expect(build({
      root: app.root, configFile: false as const, logLevel: 'silent' as const, plugins: plugins(app),
    })).rejects.toThrow(/needs a relative import/u);
  } finally {
    app.cleanup();
  }
});

it('refreshes the registry on native Vite watcher change, deletion and addition events', async () => {
  const app = starter();
  try {
    const server = await createServer({
      root: app.root, configFile: false, logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0, watch: { usePolling: true, interval: 30 } },
      optimizeDeps: { noDiscovery: true, include: [] },
      plugins: plugins(app),
    });
    try {
      await server.listen();
      expect(readFileSync(app.registry, 'utf8')).toContain('/sample');
      await vi.waitFor(() => expect(server.watcher.getWatched()[dirname(app.manifestPath)]).toContain('feature.json'));
      const routeModule = '/.ocf/generated/registry.ts';
      expect((await server.transformRequest(routeModule))?.code).toContain('/sample');
      app.update('/updated');
      await vi.waitFor(async () => {
        expect((await server.transformRequest(routeModule))?.code).toContain('/updated');
      }, { timeout: 2500 });
      const send = vi.spyOn(server.ws, 'send');
      writeFileSync(app.manifestPath, '{ malformed');
      await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })), { timeout: 2500 });
      expect(readFileSync(app.registry, 'utf8')).toContain('/updated');
      app.update('/updated');
      await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ type: 'full-reload' }), { timeout: 2500 });
      rmSync(app.manifestPath);
      await vi.waitFor(() => expect(readFileSync(app.registry, 'utf8')).not.toContain('/updated'), { timeout: 2500 });
      app.update('/restored');
      await vi.waitFor(() => expect(readFileSync(app.registry, 'utf8')).toContain('/restored'), { timeout: 2500 });
    } finally {
      await server.close();
    }
  } finally {
    app.cleanup();
  }
});

it('refreshes discovered routes when routes.ts changes during development', async () => {
  const app = starter();
  try {
    app.update();
    app.routes('/discovered');
    const server = await createServer({
      root: app.root, configFile: false, logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0, watch: { usePolling: true, interval: 30 } },
      optimizeDeps: { noDiscovery: true, include: [] },
      plugins: plugins(app),
    });
    try {
      await server.listen();
      expect(readFileSync(app.registry, 'utf8')).toContain('/discovered');
      const featureDir = dirname(join(app.root, 'src/features/sample/routes.ts'));
      await vi.waitFor(() => expect(server.watcher.getWatched()[featureDir]).toContain('routes.ts'));
      app.routes('/rewritten');
      await vi.waitFor(() => expect(readFileSync(app.registry, 'utf8')).toContain('/rewritten'), { timeout: 2500 });
    } finally {
      await server.close();
    }
  } finally {
    app.cleanup();
  }
});

it('requires the Vite root to be within the declared workspace', async () => {
  const app = starter();
  try {
    await expect(build({
      root: app.root, configFile: false, logLevel: 'silent',
      plugins: [orangeviewRegistry({ workspaceRoot: app.root })],
    })).rejects.toThrow(/Vite root must be a frontend directory/);
  } finally {
    app.cleanup();
  }
});
