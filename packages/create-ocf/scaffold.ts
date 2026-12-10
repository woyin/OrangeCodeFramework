import { cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, rmdirSync, writeFileSync, type Stats } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export type Stack = 'view' | 'serve' | 'full';

export function isStack(stack: unknown): stack is Stack {
  return stack === 'view' || stack === 'serve' || stack === 'full';
}

export class ScaffoldInputError extends Error {}

const templateRoot = fileURLToPath(new URL('templates/', import.meta.url));
const derived = new Set(['.git', '.ocf', 'coverage', 'dist', 'node_modules']);

function statIfPresent(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

function ensureSafeDestination(root: string, destination: string): boolean {
  const destinationPath = relative(root, destination);
  if (!destinationPath || destinationPath === '..' || destinationPath.startsWith(`..${sep}`) || isAbsolute(destinationPath)) {
    throw new ScaffoldInputError('Destination must be below the current directory');
  }

  let current = root;
  for (const component of destinationPath.split(sep)) {
    current = join(current, component);
    const entry = statIfPresent(current);
    if (entry && (!entry.isDirectory() || entry.isSymbolicLink())) {
      throw new ScaffoldInputError(`Destination contains a non-directory or symlink: ${component}`);
    }
  }

  const exists = statIfPresent(destination) !== undefined;
  if (exists && readdirSync(destination).length > 0) {
    throw new ScaffoldInputError('Destination directory is not empty');
  }
  return exists;
}

function copyTemplate(source: string, destination: string): void {
  cpSync(join(templateRoot, source), destination, {
    recursive: true,
    force: false,
    errorOnExist: true,
    filter(path) {
      if (derived.has(basename(path))) return false;
      const entry = lstatSync(path);
      if (!entry.isDirectory() && !entry.isFile()) {
        throw new Error('Template must contain only regular files and directories');
      }
      return true;
    },
  });
}

function populate(staging: string, stack: Stack): void {
  const config: { schemaVersion: string; stack: Stack; openapi: string; frontend?: string; backend?: string } = {
    schemaVersion: '1.0',
    stack,
    openapi: 'api/openapi.json',
  };
  copyTemplate('common', staging);
  if (stack !== 'serve') {
    copyTemplate('view', join(staging, 'frontend'));
    config.frontend = 'frontend';
  }
  if (stack === 'full') {
    writeFileSync(join(staging, 'frontend/.env'), 'VITE_OCF_API=1\n', { flag: 'wx' });
  }
  if (stack !== 'view') {
    copyTemplate('serve', join(staging, 'backend'));
    config.backend = 'backend';
  }
  writeFileSync(join(staging, 'ocf.config.json'), `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx' });
}

function publish(staging: string, destination: string, exists: boolean): void {
  // POSIX rename replaces an empty directory atomically. Windows requires removal first.
  if (process.platform !== 'win32' || !exists) {
    renameSync(staging, destination);
    return;
  }
  const mode = lstatSync(destination).mode;
  rmdirSync(destination);
  try {
    renameSync(staging, destination);
  } catch (error) {
    if (!statIfPresent(destination)) mkdirSync(destination, { mode });
    throw error;
  }
}

/**
 * Creates a project below root from the bundled starter files. Existing source is preserved.
 * @param {string} root current workspace directory
 * @param {string} requested destination supplied by the caller
 * @param {Stack} stack starter selection
 */
export function createProject(root: string, requested: string, stack: Stack): string {
  if (requested.split(/[\\/]/u).includes('..')) {
    throw new ScaffoldInputError('Destination must not contain parent segments');
  }
  const destination = resolve(root, requested);
  ensureSafeDestination(root, destination);
  const parent = dirname(destination);
  mkdirSync(parent, { recursive: true });
  const staging = mkdtempSync(join(parent, '.ocf-init-'));
  try {
    populate(staging, stack);
    try {
      publish(staging, destination, ensureSafeDestination(root, destination));
    } catch (error) {
      // Another initializer may have completed after the last destination check.
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'ENOTDIR') ensureSafeDestination(root, destination);
      throw error;
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return relative(root, destination);
}
