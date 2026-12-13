import { lstatSync, readFileSync } from 'node:fs';
import { basename, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { generateProject } from '@orangecode/core/generate';
import { discoverManifests } from '@orangecode/core/manifests';
import type { DiscoveredFeature, FeatureRoute } from '@orangecode/core/manifests';
import type { Plugin, ResolvedConfig } from 'vite';
import { discoverRoutes } from './route-source.ts';

export interface RegistryPluginOptions {
  /** Absolute or process-relative path to the application workspace containing the Vite root. */
  workspaceRoot: string;
}

function isChild(directory: string, path: string): boolean {
  const nested = relative(directory, path);
  return nested !== '' && nested !== '..' && !nested.startsWith(`..${sep}`) && !isAbsolute(nested);
}

function format({ code, message, location }: { code: string; message: string; location?: { path: string } }): string {
  return `${location ? `${location.path}: ` : ''}${code} ${message}`;
}

function safeFile(path: string): string | undefined {
  try {
    return lstatSync(path).isFile() ? path : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Turns a component specifier written in routes.ts into a reference relative to the feature manifest. */
function componentReference(directory: string, routesPath: string, specifier: string): string {
  const [file = '', symbol] = specifier.split('#');
  if (!file.startsWith('.')) {
    throw new TypeError(`${routesPath}: defineRoute component needs a relative import, not ${file}`);
  }
  const target = posix.normalize(posix.join(directory, file));
  const reference = posix.relative(directory, target);
  return symbol === undefined ? reference : `${reference}#${symbol}`;
}

/** Reads routes.ts only when the manifest leaves routes to auto-discovery. */
function discoveredRoutes(workspace: string, feature: DiscoveredFeature): FeatureRoute[] {
  if (feature.stack !== 'view' || (feature.manifest.routes ?? []).length > 0) return [];
  const directory = posix.dirname(feature.source.path);
  const routesPath = posix.join(directory, 'routes.ts');
  const file = safeFile(join(workspace, routesPath));
  if (!file) return [];
  return discoverRoutes(routesPath, readFileSync(file, 'utf8')).map((route) => ({
    id: route.id,
    path: route.path,
    component: componentReference(directory, routesPath, route.component),
    ...(route.permission === undefined ? {} : { permission: route.permission }),
  }));
}

function generateRegistry(workspaceRoot: string, frontend: string): void {
  const config = { frontend, openapi: 'api/openapi.json' };
  const manifest = discoverManifests(workspaceRoot, config);
  if (manifest.diagnostics.length) throw new Error(manifest.diagnostics.map(format).join('\n'));

  const features = manifest.features.map((feature) => {
    const routes = discoveredRoutes(workspaceRoot, feature);
    return routes.length === 0 ? feature : { ...feature, manifest: { ...feature.manifest, routes } };
  });
  const generated = generateProject(workspaceRoot, config, features, 'write');
  if (generated.diagnostics.length) throw new Error(generated.diagnostics.map(format).join('\n'));
}

/** Generates the application registry during Vite startup, build and manifest edits. */
export function orangeviewRegistry({ workspaceRoot }: RegistryPluginOptions): Plugin {
  const workspace = resolve(workspaceRoot);
  let config: ResolvedConfig;
  let frontend: string;

  return {
    name: 'orangeview:registry',
    configResolved(resolved) {
      config = resolved;
      if (!isChild(workspace, config.root)) {
        throw new RangeError('Vite root must be a frontend directory within the OrangeView workspace');
      }
      frontend = relative(workspace, config.root).split(sep).join('/');
    },
    buildStart() {
      if (config.command === 'build') generateRegistry(workspace, frontend);
    },
    configureServer(server) {
      generateRegistry(workspace, frontend);
      let invalid = false;
      server.watcher.on('all', (event, file) => {
        if (event !== 'add' && event !== 'change' && event !== 'unlink') return;
        const name = basename(file);
        if (name !== 'feature.json' && name !== 'routes.ts') return;
        if (!isChild(config.root, file)) return;
        try {
          generateRegistry(workspace, frontend);
          if (invalid) server.ws.send({ type: 'full-reload' });
          invalid = false;
        } catch (error) {
          invalid = true;
          const message = (error as Error).message;
          server.ws.send({ type: 'error', err: { message, stack: '' } });
        }
      });
    },
  };
}
