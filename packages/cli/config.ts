import { lstatSync, readFileSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { isStack, type Stack } from '../create-ocf/scaffold.ts';
import type { ProjectConfig } from '../core/src/protocol.ts';

type ConfigStatus =
  | { status: 'not-found' }
  | { status: 'valid'; stack: Stack }
  | { status: 'invalid'; reason: string };

function parseStrictJson(text: string): unknown {
  let result: unknown;
  try {
    result = JSON.parse(text);
  } catch {
    throw new Error('Malformed JSON in ocf.config.json');
  }
  const objects: Set<string>[] = [];
  // JSON.parse verifies syntax first. Reading the original keys preserves duplicate-key evidence.
  for (const [token, encodedKey] of text.matchAll(/"((?:[^"\\]|\\[\s\S])*)"\s*:|"(?:[^"\\]|\\[\s\S])*"|[{}]/gu)) {
    if (token === '{') objects.push(new Set());
    if (token === '}') objects.pop();
    if (encodedKey !== undefined) {
      const key: string = JSON.parse(`"${encodedKey}"`);
      const keys = objects[objects.length - 1];
      if (keys.has(key)) throw new Error(`Duplicate configuration key: ${key}`);
      keys.add(key);
    }
  }
  return result;
}

function checkPath(root: string, pathname: unknown, directory: boolean): void {
  const safeSegment = /^[A-Za-z0-9_@.-]+$/u;
  if (typeof pathname !== 'string') throw new Error('Expected a workspace-relative configuration path');
  const segments = pathname.split('/');
  if (segments.some((segment) => !safeSegment.test(segment) || segment === '.' || segment === '..')) {
    throw new Error('Expected a workspace-relative configuration path');
  }

  let current = root;
  let entry: Stats | undefined;
  for (const segment of segments) {
    current = join(current, segment);
    try {
      entry = lstatSync(current);
    } catch (error) {
      throw new Error(`Cannot access configuration path: ${pathname} (${(error as NodeJS.ErrnoException).code})`, { cause: error });
    }
    if (entry.isSymbolicLink()) throw new Error(`Configuration path includes a symlink: ${pathname}`);
  }
  if (directory ? !entry?.isDirectory() : !entry?.isFile()) {
    throw new Error(`Configuration path has the wrong type: ${pathname}`);
  }
}

function validateConfig(value: unknown, root: string): ProjectConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a configuration object');
  const config = value as Record<string, unknown>;
  if (config.schemaVersion !== '1.0') throw new Error('Unsupported configuration schemaVersion');
  if (!isStack(config.stack)) throw new Error('Invalid configuration stack');

  const directories = [];
  if (config.stack !== 'serve') directories.push('frontend');
  if (config.stack !== 'view') directories.push('backend');
  const allowedKeys = new Set(['schemaVersion', 'stack', 'openapi', ...directories]);
  for (const key of Object.keys(config)) {
    if (!allowedKeys.has(key)) throw new Error(`Unknown configuration key: ${key}`);
  }
  checkPath(root, config.openapi, false);
  for (const directory of directories) checkPath(root, config[directory], true);
  return config as unknown as ProjectConfig;
}

export function checkConfig(root: string): ConfigStatus {
  const filename = join(root, 'ocf.config.json');
  try {
    if (!lstatSync(filename).isFile()) throw new Error('ocf.config.json must be a regular file');
  } catch (error) {
    const failure = error as NodeJS.ErrnoException;
    if (failure.code === 'ENOENT') return { status: 'not-found' };
    return { status: 'invalid', reason: failure.code ? `Cannot access ocf.config.json (${failure.code})` : failure.message };
  }
  try {
    return { status: 'valid', stack: readProjectConfig(root).stack };
  } catch (error) {
    return { status: 'invalid', reason: (error as Error).message };
  }
}

/** Loads the same configuration shape that doctor checks. */
export function readProjectConfig(root: string): ProjectConfig {
  const filename = join(root, 'ocf.config.json');
  if (!lstatSync(filename).isFile()) throw new Error('ocf.config.json must be a regular file');
  return validateConfig(parseStrictJson(readFileSync(filename, 'utf8')), root);
}
