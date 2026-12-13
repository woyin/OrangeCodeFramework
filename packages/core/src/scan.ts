import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeView } from './analyze-view.ts';
import { linkGraph } from './link-graph.ts';
import { discoverManifests, type DiscoveredFeature } from './manifests.ts';
import { parseStrictJson, safeWorkspacePath } from './paths.ts';
import type { Analysis, Diagnostic, Graph, ProjectConfig } from './protocol.ts';

const ignored = new Set(['.git', '.ocf', 'node_modules', 'dist', 'coverage', 'test-results']);
const methods = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);
const ignoredSecret = /^(?:\.env(?:\.|$)|credentials(?:\.|$)|secrets?(?:\.|$))|\.(?:pem|key|p12)$/iu;
const binary = fileURLToPath(new URL(
  `../../../.ocf/bin/orangecode-go-analyzer${process.platform === 'win32' ? '.exe' : ''}`,
  import.meta.url,
));

function graphDiagnostic(code: string, message: string, path: string): Diagnostic {
  return { schemaVersion: '1.1', code: `OCF-GRAPH-${code}`, message, severity: 'error', category: 'graph', evidence: [], location: { path } };
}

function emptyAnalysis(diagnostics: Diagnostic[] = []): Analysis {
  return { nodes: [], edges: [], diagnostics };
}

function readGo(root: string, backend: string): Analysis {
  const result = spawnSync(binary, [], {
    cwd: root, encoding: 'utf8', input: JSON.stringify({ root, backend }),
    timeout: 45_000, maxBuffer: 16_777_216, windowsHide: true,
  });
  if (result.status !== 0) {
    const detail = (result.error as NodeJS.ErrnoException | undefined)?.code ?? result.status;
    return emptyAnalysis([graphDiagnostic('GO-ANALYZER', `Go analyzer failed (${detail}). Build the local analyzer before scanning.`, backend)]);
  }
  try {
    const analysis = parseStrictJson(result.stdout) as Analysis;
    if (![analysis.nodes, analysis.edges, analysis.diagnostics].every(Array.isArray)) {
      throw new TypeError('Invalid analyzer envelope');
    }
    return analysis;
  } catch {
    return emptyAnalysis([graphDiagnostic('GO-PROTOCOL', 'Go analyzer returned an invalid analysis envelope', backend)]);
  }
}

function* projectFiles(root: string, directory = ''): Generator<string> {
  const entries = readdirSync(join(root, directory), { withFileTypes: true });
  entries.sort((left, right) => left.name < right.name ? -1 : Number(left.name > right.name));
  for (const entry of entries) {
    if (ignored.has(entry.name) || ignoredSecret.test(entry.name)) continue;
    const relative = posix.join(directory, entry.name);
    if (entry.isDirectory()) yield* projectFiles(root, relative);
    if (entry.isFile()) yield relative;
  }
}

function revisionOf(root: string): string {
  const hash = createHash('sha256');
  const implementation = [
    new URL('../package.json', import.meta.url),
    new URL('../../../contracts/feature.schema.json', import.meta.url),
    new URL('../../../contracts/ir.schema.json', import.meta.url),
    new URL('../../../pnpm-lock.yaml', import.meta.url),
    new URL('../../../go/analyzer/go.mod', import.meta.url),
  ];
  const include = (data: Buffer | string) => {
    const bytes = Buffer.from(data);
    hash.update(`${bytes.length}:`).update(bytes);
  };
  include(process.version);
  for (const url of implementation) include(readFileSync(url));
  for (const input of projectFiles(root)) {
    include(input);
    include(readFileSync(join(root, input)));
  }
  return `sha256:${hash.digest('hex')}`;
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Expected an OpenAPI object');
  }
  return value as Record<string, unknown>;
}

function contractOperations(root: string, path: string, diagnostics: Diagnostic[]): string[] {
  const ids = new Set<string>();
  try {
    const pathItems = object(object(parseStrictJson(readFileSync(safeWorkspacePath(root, path), 'utf8'))).paths);
    for (const item of Object.values(pathItems)) {
      for (const [method, operation] of Object.entries(object(item))) {
        if (!methods.has(method)) continue;
        const id = object(operation).operationId;
        if (typeof id !== 'string' || !id || ids.has(id)) {
          throw new Error('OpenAPI operations require unique operationId values');
        }
        ids.add(id);
      }
    }
    return [...ids].sort();
  } catch (error) {
    const message = error instanceof SyntaxError ? 'Malformed OpenAPI JSON' : (error as Error).message;
    diagnostics.push(graphDiagnostic('OPENAPI', message, path));
    return [];
  }
}

/** Scans project files without executing application modules. */
export function scanProject(
  root: string, config: ProjectConfig,
): { graph: Graph; features: DiscoveredFeature[]; stale: boolean } {
  const revision = revisionOf(root);
  const discovered = discoverManifests(root, config);
  const view = config.frontend ? analyzeView(root, config.frontend) : emptyAnalysis();
  const serve = config.backend ? readGo(root, config.backend) : emptyAnalysis();
  const diagnostics = [...discovered.diagnostics, ...view.diagnostics, ...serve.diagnostics];
  const operations = contractOperations(root, config.openapi, diagnostics);
  const stale = revisionOf(root) !== revision;
  if (stale) {
    diagnostics.push({
      ...graphDiagnostic('STALE', 'Project inputs changed while scanning', config.openapi),
      severity: 'warning',
    });
  }
  const graph = linkGraph(revision, discovered.features, {
    diagnostics, nodes: [...view.nodes, ...serve.nodes], edges: [...view.edges, ...serve.edges],
  }, config.openapi, operations);
  return { graph, features: discovered.features, stale };
}
