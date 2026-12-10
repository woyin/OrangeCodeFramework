import { lstatSync, type Stats } from 'node:fs';
import { join, posix } from 'node:path';
import type { Source } from './protocol.ts';

const safeSegment = /^[\p{L}\p{M}\p{N}_@. -]+$/u;
const symbolPattern = /^[\p{L}\p{M}\p{N}_$.*()]+$/u;

function pathSegments(pathname: string): string[] {
  const segments = pathname.split('/');
  if (segments.some((segment) =>
    !safeSegment.test(segment) || segment === '.' || segment === '..' || segment.trim() !== segment,
  )) {
    throw new Error('Expected a canonical workspace-relative path');
  }
  return segments;
}

function statPath(filename: string): Stats | undefined {
  try {
    return lstatSync(filename);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Resolves a workspace path without following symlinks. New paths may have absent parent directories. */
export function safeWorkspacePath(
  root: string,
  pathname: string,
  expected: 'file' | 'directory' | 'new' = 'file',
): string {
  const segments = pathSegments(pathname);
  let filename = root;
  for (const [index, segment] of segments.entries()) {
    filename = join(filename, segment);
    const stat = statPath(filename);
    const isParent = index < segments.length - 1;
    if (!stat) {
      if (expected === 'new') return join(root, ...segments);
      throw new Error(`Path does not exist: ${pathname}`);
    }
    if (stat.isSymbolicLink()) throw new Error(`Path includes a symlink: ${pathname}`);
    if (isParent || expected === 'directory') {
      if (!stat.isDirectory()) throw new Error(`Expected a directory: ${pathname}`);
    } else if (!stat.isFile()) {
      throw new Error(`Expected a regular file: ${pathname}`);
    }
  }
  return filename;
}

/** Resolves a manifest-local file or file#symbol reference without loading the source. */
export function resolveFeatureReference(root: string, source: Source, reference: string): Source {
  const [file = '', symbol, extra] = reference.split('#');
  if (extra !== undefined || (symbol !== undefined && !symbolPattern.test(symbol))) {
    throw new Error('Expected a static symbol after #');
  }
  pathSegments(file);
  const path = posix.join(posix.dirname(source.path), file);
  safeWorkspacePath(root, path);
  return symbol === undefined ? { path } : { path, symbol };
}

/** Parses JSON while retaining duplicate-key evidence discarded by JSON.parse. */
export function parseStrictJson(text: string): unknown {
  const result: unknown = JSON.parse(text);
  const objects: Set<string>[] = [];
  for (const [token, encodedKey] of text.matchAll(/"((?:[^"\\]|\\[\s\S])*)"\s*:|"(?:[^"\\]|\\[\s\S])*"|[{}]/gu)) {
    if (token === '{') objects.push(new Set());
    if (token === '}') objects.pop();
    if (encodedKey !== undefined) {
      const key: string = JSON.parse(`"${encodedKey}"`);
      // A key can appear only inside an object because JSON.parse already checked the syntax.
      const keys = objects[objects.length - 1]!;
      if (keys.has(key)) throw new Error(`Duplicate JSON key: ${key}`);
      keys.add(key);
    }
  }
  return result;
}
