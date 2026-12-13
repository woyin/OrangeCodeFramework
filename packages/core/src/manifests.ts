import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join, posix } from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { Diagnostic, FeatureSummary, ProjectConfig, Source } from './protocol.ts';
import { parseStrictJson, resolveFeatureReference, safeWorkspacePath } from './paths.ts';

export interface FeatureRoute {
  id: string;
  path: string;
  component: string;
  permission?: string;
}

export interface FeatureOperation {
  id: string;
  handler: string;
  httpOperationId?: string;
  permission?: string;
  effects: Array<'read' | 'write' | 'external' | 'none'>;
  invalidates?: string[];
}

/** Feature manifest properties checked against the shared JSON Schema. */
export interface FeatureManifest {
  schemaVersion: '1.1';
  id: string;
  stack: 'view' | 'serve';
  name: string;
  description: string;
  entrypoint?: string;
  publicSymbols?: string[];
  dependencies: string[];
  routes?: FeatureRoute[];
  operations?: FeatureOperation[];
  rules?: Array<{ id: string; description: string; enforcedBy: Array<'frontend' | 'backend' | 'database'> }>;
  acceptance?: Array<{ id: string; description: string; tests: string[] }>;
}

export interface DiscoveredFeature extends FeatureSummary {
  manifest: FeatureManifest;
}

interface ManifestDiscovery {
  features: DiscoveredFeature[];
  diagnostics: Diagnostic[];
}

type Stack = FeatureManifest['stack'];
type ManifestConfig = Pick<ProjectConfig, 'frontend' | 'backend' | 'openapi'>;

const ignoredDirectories = new Set(['.git', '.ocf', 'node_modules', 'dist', 'coverage']);
const schemaURL = new URL('../../../contracts/feature.schema.json', import.meta.url);

function manifestDiagnostic(code: string, message: string, location: Source, evidence: string[] = []): Diagnostic {
  return { schemaVersion: '1.1', code: `OCF-SCHEMA-${code}`, severity: 'error', message, category: 'schema', location, evidence };
}

function sortText(left: string, right: string): number {
  return left < right ? -1 : left === right ? 0 : 1;
}

function manifestPaths(root: string, directory: string): string[] {
  safeWorkspacePath(root, directory, 'directory');
  const directories = [directory];
  const manifests: string[] = [];
  for (let current = directories.pop(); current !== undefined; current = directories.pop()) {
    const absolute = join(root, current);
    if (!lstatSync(absolute).isDirectory()) continue;
    const entries = readdirSync(absolute, { withFileTypes: true });
    for (const entry of entries) {
      const relative = posix.join(current, entry.name);
      if (entry.name === 'feature.json') manifests.push(relative);
      if (entry.isDirectory() && !ignoredDirectories.has(entry.name)) directories.push(relative);
    }
  }
  return manifests.sort(sortText);
}

function validatePaths(root: string, feature: DiscoveredFeature, diagnostics: Diagnostic[]): void {
  const { manifest, source } = feature;
  const references = [
    ...(manifest.entrypoint ? [manifest.entrypoint] : []),
    ...(manifest.routes ?? []).map(({ component }) => component),
    ...(manifest.operations ?? []).map(({ handler }) => handler),
    ...(manifest.acceptance ?? []).flatMap(({ tests }) => tests),
  ];
  for (const reference of new Set(references)) {
    try {
      resolveFeatureReference(root, source, reference);
    } catch (error) {
      diagnostics.push(manifestDiagnostic('REFERENCE', (error as Error).message, source, [reference]));
    }
  }
}

function manifestValidator() {
  const ajv = new Ajv2020({ allErrors: true });
  const schema = JSON.parse(readFileSync(schemaURL, 'utf8'));
  return ajv.compile<FeatureManifest>(schema);
}

function loadFeature(
  root: string,
  source: Source,
  stack: Stack,
  validate: ReturnType<typeof manifestValidator>,
  diagnostics: Diagnostic[],
): DiscoveredFeature | undefined {
  let value: unknown;
  try {
    value = parseStrictJson(readFileSync(safeWorkspacePath(root, source.path), 'utf8'));
  } catch (error) {
    const failure = error as NodeJS.ErrnoException;
    const message = failure instanceof SyntaxError ? 'Malformed feature manifest JSON' : failure.code ?? failure.message;
    diagnostics.push(manifestDiagnostic('JSON', message, source));
    return;
  }
  if (!validate(value)) {
    const errors = (validate.errors ?? []).map(({ instancePath, message }) => `${instancePath || '/'} ${message}`);
    diagnostics.push(manifestDiagnostic('MANIFEST', 'Feature manifest does not match its schema', source, errors));
    return;
  }
  if (value.stack !== stack) {
    diagnostics.push(manifestDiagnostic('STACK', `Expected manifest stack ${stack}`, source, [value.stack]));
    return;
  }
  return { id: `${stack}:${value.id}`, stack, source, manifest: value };
}

interface Identity {
  key: string;
  kind: string;
  value: string;
}

function identities(feature: DiscoveredFeature): Identity[] {
  const { id, stack, manifest } = feature;
  const scoped = (scope: string, kind: string, value: string): Identity => ({
    key: JSON.stringify([scope, kind, value]), kind, value,
  });
  const routes = manifest.routes ?? [];
  return [
    scoped(stack, 'feature', id),
    ...routes.map(({ id }) => scoped(stack, 'route ID', id)),
    ...routes.map(({ path }) => scoped(stack, 'route path', path)),
    ...(manifest.operations ?? []).map(({ id }) => scoped(stack, 'operation', id)),
    ...(manifest.rules ?? []).map(({ id }) => scoped(feature.source.path, 'rule', id)),
    ...(manifest.acceptance ?? []).map(({ id }) => scoped(feature.source.path, 'acceptance', id)),
  ];
}

function reportDuplicates(features: DiscoveredFeature[], diagnostics: Diagnostic[]): void {
  const seen = new Map<string, Source>();
  for (const feature of features) {
    for (const { key, kind, value } of identities(feature)) {
      const previous = seen.get(key);
      if (previous) {
        diagnostics.push(manifestDiagnostic('DUPLICATE', `Duplicate ${kind}: ${value}`, feature.source, [previous.path]));
      } else {
        seen.set(key, feature.source);
      }
    }
  }
}

/** Discovers valid schema records and reports reference and uniqueness violations for the linker. */
export function discoverManifests(root: string, config: ManifestConfig): ManifestDiscovery {
  const validate = manifestValidator();
  const features: DiscoveredFeature[] = [];
  const diagnostics: Diagnostic[] = [];
  const stacks = [['serve', config.backend], ['view', config.frontend]] as const;
  for (const [stack, directory] of stacks) {
    if (directory === undefined) continue;
    for (const path of manifestPaths(root, directory)) {
      const feature = loadFeature(root, { path }, stack, validate, diagnostics);
      if (feature) {
        features.push(feature);
        validatePaths(root, feature, diagnostics);
      }
    }
  }
  features.sort((a, b) => sortText(a.id, b.id) || sortText(a.source.path, b.source.path));
  reportDuplicates(features, diagnostics);
  return { features, diagnostics };
}
