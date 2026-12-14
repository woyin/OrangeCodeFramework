#!/usr/bin/env node
// Freeze the CMS arm applications from one git commit into a deterministic snapshot
// package: one ustar archive per arm (plus the local modules the arm builds against)
// and a manifest that records every file hash and every package hash.
//
// The manifest also records dependency provenance: the sha256 and byte length of the root
// pnpm-lock.yaml, the package manager version pinned by the root package.json, and a digest
// of every frozen linked module's dependency declarations. node_modules itself is never
// frozen, so the record states plainly which half of a build the snapshot pins and which
// half the host supplies.
//
// Determinism rules: entries are sorted by path, tar metadata is fixed (mtime 0,
// uid/gid 0, empty uname/gname, mode from git), manifest keys are emitted in a fixed
// order, and neither the archives nor the manifest contain a timestamp, host name or
// absolute path. Regenerating from the same commit therefore yields identical bytes.
//
// Usage: node benchmarks/evaluator/freeze.mjs [--out <dir>] [--revision <rev>] [--force] [--json]
// Exit codes: 0 snapshot written, 1 unexpected failure, 2 usage error, 3 refusal.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REPOSITORY_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
export const SNAPSHOT_SCHEMA_VERSION = '1.0';
export const SNAPSHOT_KIND = 'ocf-cms-arm-snapshot';
export const MANIFEST_FILE_NAME = 'manifest.json';
export const TAR_BLOCK_BYTES = 512;
export const BINARY_SCAN_BYTES = 8192;

/** Dependency provenance: where the dependencies of a frozen tree came from. */
export const DEPENDENCY_PROVENANCE_VERSION = '1.0';
export const LOCKFILE_PATH = 'pnpm-lock.yaml';
export const ROOT_PACKAGE_PATH = 'package.json';
/** node_modules is never frozen; the host cache supplies the installed trees. */
export const NODE_MODULES_SOURCE = 'host';

/** The declaration sections that decide what an install resolves, in a fixed order. */
export const DEPENDENCY_SECTIONS = Object.freeze([
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
]);

/** Arms this toolchain freezes. The address key is the listen variable the app honors. */
export const ARMS = Object.freeze({
  B: Object.freeze({ label: 'B', root: 'benchmarks/apps/arm-b', addressKeys: Object.freeze(['ADDR', 'OCF_ADDR']) }),
  E: Object.freeze({ label: 'E', root: 'benchmarks/apps/arm-e', addressKeys: Object.freeze(['ADDR', 'OCF_ADDR']) }),
});

/**
 * Local modules an arm compiles against. arm-e replaces
 * example.com/orangecode/orangeserve with ../../../../go/orangeserve, so that module
 * has to be frozen and extracted at the same repository-relative path.
 *
 * The frontend of arm-e depends on "@orangecode/orangeview" through
 * file:../../../../packages/orangeview, and that workspace package depends on
 * "@orangecode/core" through workspace:* (its vite plugin imports @orangecode/core/generate
 * and @orangecode/core/manifests). Both workspace packages are therefore frozen too, and are
 * extracted at their repository-relative paths so the file: specifier keeps resolving.
 *
 * kind decides how the module identity is read: "go" from go.mod, "node" from the "name"
 * field of package.json, "files" for a plain data tree such as contracts/. Build outputs,
 * node_modules and caches never enter these archives.
 */
export const LINKED_MODULES = Object.freeze([
  Object.freeze({ id: 'orangeserve', kind: 'go', root: 'go/orangeserve', archiveName: 'linked-orangeserve.tar' }),
  Object.freeze({ id: 'orangeview', kind: 'node', root: 'packages/orangeview', archiveName: 'linked-orangeview.tar' }),
  Object.freeze({ id: 'core', kind: 'node', root: 'packages/core', archiveName: 'linked-core.tar' }),
  // packages/core/src/manifests.ts loads its validator from contracts/feature.schema.json
  // relative to its own module URL, so the shared contracts have to travel with it.
  Object.freeze({ id: 'contracts', kind: 'files', root: 'contracts', archiveName: 'linked-contracts.tar' }),
]);

/** Build artifacts and tool caches never belong to a source snapshot. */
export const EXCLUDED_DIRECTORY_NAMES = Object.freeze([
  'node_modules', '.ocf', 'dist', 'build', 'coverage', 'vendor', '.git', '.cache', '.turbo', 'tmp',
]);

/** Suffixes of binary artifacts that must not enter a source snapshot. */
export const EXCLUDED_FILE_SUFFIXES = Object.freeze([
  '.exe', '.dll', '.dylib', '.so', '.a', '.o', '.obj', '.bin', '.class', '.jar', '.war', '.wasm',
  '.zip', '.gz', '.tgz', '.tar', '.7z', '.png', '.jpg', '.jpeg', '.gif', '.ico', '.webp',
  '.woff', '.woff2', '.ttf', '.otf', '.pdf', '.mp4', '.mov', '.sqlite', '.db',
]);

export class RefusalError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'RefusalError';
    this.details = details;
  }
}

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

export const USAGE = [
  'Usage: node benchmarks/evaluator/freeze.mjs [--out <dir>] [--revision <rev>] [--force] [--json]',
  '',
  'Freezes the source of arms B and E plus the local modules they build against.',
  '',
  'Options',
  '  --out <dir>        snapshot directory (default benchmarks/snapshots/cms-<commit12>)',
  '  --revision <rev>   git revision to freeze (default HEAD)',
  '  --force            replace an existing snapshot directory',
  '  --json             print the freeze summary as JSON',
  '',
  'Exit codes',
  '  0  snapshot written',
  '  1  unexpected failure',
  '  2  usage error',
  '  3  refusal: the requested tree cannot be frozen safely',
].join('\n');

// ------------------------------------------------------------------ hashing ----

export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function comparePaths(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/** Digest over a sorted "sha256  path" listing; independent of file order in the array. */
export function contentDigest(files) {
  const lines = [...files]
    .sort((left, right) => comparePaths(left.path, right.path))
    .map((file) => file.sha256 + '  ' + file.path + '\n');
  return sha256(Buffer.from(lines.join(''), 'utf8'));
}

export function manifestDigest(manifest) {
  const { manifestSha256: _ignored, ...rest } = manifest;
  return sha256(Buffer.from(JSON.stringify(rest), 'utf8'));
}

// ---------------------------------------------------- dependency provenance ----

const PACKAGE_MANAGER_PATTERN = /^([a-z][a-z0-9._-]*)@(\S+)$/;

/** Sorted [name, specifier] pairs of one declaration section; a non-object declares nothing. */
function declarationPairs(section, dependencies) {
  const entries = dependencies && typeof dependencies === 'object' && !Array.isArray(dependencies)
    ? dependencies
    : {};
  return Object.keys(entries).sort(comparePaths).map((name) => [name, String(entries[name])]);
}

/**
 * Digest over the dependency declarations of one package.json. Only the four declaration
 * sections enter it, each in a fixed order with sorted names, so reordering keys or
 * reformatting a package.json never reads as drift while any changed specifier does.
 */
export function dependencyDeclarationSummary(packageJson) {
  const lines = [];
  const sections = {};
  const workspaceDependencies = [];
  let total = 0;
  for (const section of DEPENDENCY_SECTIONS) {
    const pairs = declarationPairs(section, packageJson?.[section]);
    sections[section] = pairs.length;
    total += pairs.length;
    lines.push(section + '=' + pairs.length);
    for (const [name, spec] of pairs) {
      if (spec.startsWith('workspace:')) workspaceDependencies.push(name);
      lines.push(section + ' ' + name + ' ' + spec);
    }
  }
  return {
    sha256: sha256(Buffer.from(lines.join('\n') + '\n', 'utf8')),
    total,
    sections,
    workspaceDependencies: [...new Set(workspaceDependencies)].sort(comparePaths),
  };
}

/** Reads the package manager a package.json pins, i.e. the tool that produced the lockfile. */
export function describePackageManager(packageJson) {
  const field = typeof packageJson?.packageManager === 'string' ? packageJson.packageManager.trim() : '';
  const match = PACKAGE_MANAGER_PATTERN.exec(field);
  if (!match) {
    throw new RefusalError(
      'the root package.json declares no usable packageManager field: '
        + JSON.stringify(packageJson?.packageManager ?? null),
    );
  }
  return { field, name: match[1], version: match[2] };
}

function toBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  return Buffer.from(String(value ?? ''), 'utf8');
}

/**
 * Records where the dependencies of a frozen tree come from. Every input is the committed
 * byte content, never the working tree, so the record describes exactly what was frozen.
 */
export function createDependencyProvenance({ lockfileBytes, rootPackageJsonBytes, declarations = [] }) {
  const lockfile = toBuffer(lockfileBytes);
  if (lockfile.length === 0) throw new RefusalError('the root lockfile is empty: ' + LOCKFILE_PATH);
  const rootBytes = toBuffer(rootPackageJsonBytes);
  let rootPackageJson;
  try {
    rootPackageJson = JSON.parse(rootBytes.toString('utf8'));
  } catch (error) {
    throw new RefusalError('the root package.json is not readable JSON: ' + error.message);
  }
  const records = declarations.map((entry) => {
    const bytes = toBuffer(entry.packageJsonBytes);
    let parsed;
    try {
      parsed = JSON.parse(bytes.toString('utf8'));
    } catch (error) {
      throw new RefusalError('the package.json of ' + entry.root + ' is not readable JSON: ' + error.message);
    }
    return {
      module: entry.module,
      root: entry.root,
      packageJson: {
        path: entry.root + '/package.json',
        sha256: sha256(bytes),
        bytes: bytes.length,
      },
      declarations: dependencyDeclarationSummary(parsed),
    };
  });
  // Sorting keeps the sealed bytes independent of the order the caller supplies.
  records.sort((left, right) => comparePaths(left.root, right.root) || comparePaths(left.module, right.module));
  return {
    schemaVersion: DEPENDENCY_PROVENANCE_VERSION,
    nodeModulesSource: NODE_MODULES_SOURCE,
    lockfile: { path: LOCKFILE_PATH, sha256: sha256(lockfile), bytes: lockfile.length },
    packageManager: describePackageManager(rootPackageJson),
    packageManagerSource: { path: ROOT_PACKAGE_PATH, sha256: sha256(rootBytes), bytes: rootBytes.length },
    declarations: records,
  };
}

function verifyProvenancePath(path, label) {
  if (typeof path !== 'string' || path.length === 0 || path.startsWith('/') || path.includes('\\')) {
    throw new RefusalError('dependencyProvenance ' + label + ' path is missing or absolute');
  }
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new RefusalError('dependencyProvenance ' + label + ' path is unsafe: ' + path);
    }
  }
  return path;
}

function verifyFileDigest(record, label) {
  if (!record || typeof record !== 'object') throw new RefusalError(label + ' is missing');
  verifyProvenancePath(record.path, label);
  if (!DIGEST_PATTERN.test(record.sha256 ?? '')) throw new RefusalError(label + ' sha256 is missing');
  if (!Number.isSafeInteger(record.bytes) || record.bytes <= 0) throw new RefusalError(label + ' byte length is missing');
  return record;
}

/**
 * Fails closed on a dependency provenance record that is incomplete or names a module the
 * manifest does not freeze. A manifest without the field stays valid: snapshots frozen
 * before provenance existed are read as "not recorded", never as verified.
 */
export function verifyDependencyProvenanceRecord(provenance, manifest) {
  if (!provenance || typeof provenance !== 'object' || Array.isArray(provenance)) {
    throw new RefusalError('manifest dependencyProvenance is not an object');
  }
  if (provenance.schemaVersion !== DEPENDENCY_PROVENANCE_VERSION) {
    throw new RefusalError('unsupported dependencyProvenance schemaVersion: ' + provenance.schemaVersion);
  }
  if (provenance.nodeModulesSource !== NODE_MODULES_SOURCE) {
    throw new RefusalError(
      'dependencyProvenance must record that node_modules stays on the host, not '
        + JSON.stringify(provenance.nodeModulesSource ?? null),
    );
  }
  verifyFileDigest(provenance.lockfile, 'dependencyProvenance lockfile');
  verifyFileDigest(provenance.packageManagerSource, 'dependencyProvenance packageManagerSource');
  const manager = provenance.packageManager;
  if (!manager || typeof manager !== 'object' || Array.isArray(manager)) {
    throw new RefusalError('dependencyProvenance has no packageManager record');
  }
  for (const key of ['field', 'name', 'version']) {
    if (typeof manager[key] !== 'string' || manager[key] === '') {
      throw new RefusalError('dependencyProvenance packageManager ' + key + ' is missing');
    }
  }
  if (!Array.isArray(provenance.declarations)) {
    throw new RefusalError('dependencyProvenance has no declarations list');
  }
  const frozenRoots = new Map((manifest?.linkedModules ?? []).map((module) => [module.root, module.module]));
  const seen = new Set();
  for (const entry of provenance.declarations) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new RefusalError('dependencyProvenance contains a declaration record that is not an object');
    }
    if (typeof entry.module !== 'string' || entry.module === '') {
      throw new RefusalError('dependencyProvenance declaration has no module identity');
    }
    if (typeof entry.root !== 'string' || entry.root === '') {
      throw new RefusalError('dependencyProvenance declaration has no root');
    }
    verifyProvenancePath(entry.root, 'declaration');
    if (frozenRoots.get(entry.root) !== entry.module) {
      throw new RefusalError(
        'dependencyProvenance declares ' + entry.module + ' at ' + entry.root
          + ' but the manifest freezes ' + (frozenRoots.get(entry.root) ?? 'nothing') + ' there',
      );
    }
    if (seen.has(entry.root)) throw new RefusalError('dependencyProvenance declares ' + entry.root + ' twice');
    seen.add(entry.root);
    const packageJson = entry.packageJson;
    if (!packageJson || typeof packageJson !== 'object' || Array.isArray(packageJson)) {
      throw new RefusalError('dependencyProvenance declaration for ' + entry.root + ' has no package.json record');
    }
    verifyFileDigest(packageJson, 'dependencyProvenance package.json');
    if (packageJson.path !== entry.root + '/package.json') {
      throw new RefusalError('dependencyProvenance package.json path does not sit in its module: ' + packageJson.path);
    }
    const declarations = entry.declarations;
    if (!declarations || typeof declarations !== 'object' || Array.isArray(declarations)) {
      throw new RefusalError('dependencyProvenance declaration for ' + entry.root + ' has no dependency summary');
    }
    if (!DIGEST_PATTERN.test(declarations.sha256 ?? '')) {
      throw new RefusalError('dependencyProvenance declaration for ' + entry.root + ' has no sha256');
    }
    if (!Number.isSafeInteger(declarations.total) || declarations.total < 0) {
      throw new RefusalError('dependencyProvenance declaration for ' + entry.root + ' has no total count');
    }
    const sections = declarations.sections;
    if (!sections || typeof sections !== 'object' || Array.isArray(sections)) {
      throw new RefusalError('dependencyProvenance declaration for ' + entry.root + ' has no section counts');
    }
    let sum = 0;
    for (const section of DEPENDENCY_SECTIONS) {
      if (!Number.isSafeInteger(sections[section]) || sections[section] < 0) {
        throw new RefusalError('dependencyProvenance declaration for ' + entry.root + ' has no ' + section + ' count');
      }
      sum += sections[section];
    }
    if (sum !== declarations.total) {
      throw new RefusalError('dependencyProvenance declaration counts of ' + entry.root + ' do not add up');
    }
    if (!Array.isArray(declarations.workspaceDependencies)
      || declarations.workspaceDependencies.some((name) => typeof name !== 'string' || name === '')) {
      throw new RefusalError('dependencyProvenance declaration for ' + entry.root + ' has no workspaceDependencies list');
    }
  }
  return provenance;
}

// -------------------------------------------------------------- exclusions ----

export function isBinaryContent(data) {
  const window = data.subarray(0, Math.min(data.length, BINARY_SCAN_BYTES));
  return window.includes(0);
}

export function exclusionReason(path, data) {
  const segments = path.split('/');
  for (const segment of segments.slice(0, -1)) {
    if (EXCLUDED_DIRECTORY_NAMES.includes(segment)) return 'directory:' + segment;
  }
  const name = segments[segments.length - 1] ?? '';
  if (EXCLUDED_DIRECTORY_NAMES.includes(name)) return 'directory:' + name;
  const lower = name.toLowerCase();
  const suffix = EXCLUDED_FILE_SUFFIXES.find((candidate) => lower.endsWith(candidate));
  if (suffix) return 'binary-suffix:' + suffix;
  if (isBinaryContent(data)) return 'binary-content';
  return null;
}

// --------------------------------------------------------------- tar format ----

export function splitTarPath(path) {
  if (/[^\x20-\x7e]/.test(path)) throw new RefusalError('non-ASCII path is not supported by this archive format: ' + path);
  if (path.length <= 100) return { name: path, prefix: '' };
  for (let index = path.length - 1; index > 0; index -= 1) {
    if (path[index] !== '/') continue;
    const prefix = path.slice(0, index);
    const name = path.slice(index + 1);
    if (name.length <= 100 && prefix.length <= 155) return { name, prefix };
  }
  throw new RefusalError('path is too long for the archive format: ' + path);
}

export function assertSafeTarPath(path) {
  if (typeof path !== 'string' || path.length === 0) throw new RefusalError('archive entry has an empty path');
  if (path.startsWith('/') || path.includes('\\') || /^[a-zA-Z]:/.test(path)) {
    throw new RefusalError('archive entry path is absolute: ' + path);
  }
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new RefusalError('archive entry path is unsafe: ' + path);
    }
  }
  return path;
}

function writeOctal(buffer, offset, width, value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new RefusalError('invalid archive numeric value: ' + value);
  const text = value.toString(8).padStart(width - 1, '0');
  if (text.length > width - 1) throw new RefusalError('archive numeric field overflow: ' + value);
  buffer.write(text, offset, width - 1, 'latin1');
  buffer.write('\0', offset + width - 1, 1, 'latin1');
}

function readOctal(buffer) {
  const text = buffer.toString('latin1').replace(/\0/g, '').trim();
  if (text === '') return 0;
  const value = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(value) || value < 0) throw new RefusalError('invalid archive numeric field: ' + text);
  return value;
}

/** Checksum covers the header with the checksum field itself read as spaces. */
export function tarChecksum(header) {
  let sum = 0;
  for (let index = 0; index < TAR_BLOCK_BYTES; index += 1) {
    sum += index >= 148 && index < 156 ? 0x20 : header[index];
  }
  return sum;
}

function tarHeader(entry, mtime) {
  const { name, prefix } = splitTarPath(entry.path);
  const header = Buffer.alloc(TAR_BLOCK_BYTES, 0);
  header.write(name, 0, 100, 'latin1');
  writeOctal(header, 100, 8, entry.mode ?? 0o644);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, entry.data.length);
  writeOctal(header, 136, 12, mtime);
  header.write('        ', 148, 8, 'latin1');
  header.write('0', 156, 1, 'latin1');
  header.write('ustar', 257, 5, 'latin1');
  header.write('00', 263, 2, 'latin1');
  if (prefix) header.write(prefix, 345, 155, 'latin1');
  header.write(tarChecksum(header).toString(8).padStart(6, '0'), 148, 6, 'latin1');
  header.write('\0', 154, 1, 'latin1');
  header.write(' ', 155, 1, 'latin1');
  return header;
}

/** Writes a deterministic ustar archive: sorted entries, fixed metadata, zero end blocks. */
export function createTar(entries, { mtime = 0 } = {}) {
  const ordered = [...entries].sort((left, right) => comparePaths(left.path, right.path));
  const blocks = [];
  for (const entry of ordered) {
    assertSafeTarPath(entry.path);
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    blocks.push(tarHeader({ path: entry.path, mode: entry.mode, data }, mtime), data);
    const padding = (TAR_BLOCK_BYTES - (data.length % TAR_BLOCK_BYTES)) % TAR_BLOCK_BYTES;
    if (padding > 0) blocks.push(Buffer.alloc(padding));
  }
  blocks.push(Buffer.alloc(TAR_BLOCK_BYTES * 2));
  return Buffer.concat(blocks);
}

function isZeroBlock(block) {
  for (const byte of block) if (byte !== 0) return false;
  return true;
}

function parsePaxRecords(body) {
  const records = {};
  let offset = 0;
  while (offset < body.length) {
    const space = body.indexOf(0x20, offset);
    if (space === -1) break;
    const length = Number.parseInt(body.subarray(offset, space).toString('latin1'), 10);
    if (!Number.isSafeInteger(length) || length <= 0 || offset + length > body.length) {
      throw new RefusalError('invalid pax extended header record');
    }
    const text = body.subarray(space + 1, offset + length - 1).toString('utf8');
    offset += length;
    const equals = text.indexOf('=');
    if (equals === -1) continue;
    if (text.slice(0, equals) === 'path') records.path = text.slice(equals + 1);
  }
  return records;
}

function headerPath(header) {
  const name = header.subarray(0, 100).toString('latin1').replace(/\0+$/, '');
  const prefixField = header.subarray(345, 500).toString('latin1').replace(/\0+$/, '');
  return prefixField ? prefixField + '/' + name : name;
}

/** Reads an archive produced by createTar; refuses links, foreign paths and bad checksums. */
export function readTar(buffer) {
  const entries = [];
  let pending = {};
  let offset = 0;
  while (offset + TAR_BLOCK_BYTES <= buffer.length) {
    const header = buffer.subarray(offset, offset + TAR_BLOCK_BYTES);
    if (isZeroBlock(header)) break;
    const stored = readOctal(header.subarray(148, 156));
    if (stored !== tarChecksum(header)) throw new RefusalError('archive header checksum mismatch at offset ' + offset);
    const type = String.fromCharCode(header[156]);
    const size = readOctal(header.subarray(124, 136));
    const body = buffer.subarray(offset + TAR_BLOCK_BYTES, offset + TAR_BLOCK_BYTES + size);
    if (body.length !== size) throw new RefusalError('archive entry is truncated at offset ' + offset);
    offset += TAR_BLOCK_BYTES + Math.ceil(size / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES;
    if (type === 'x' || type === 'X') {
      pending = { ...pending, ...parsePaxRecords(body) };
      continue;
    }
    if (type === 'g') continue;
    if (type === 'L' || type === 'K') {
      const value = body.toString('utf8').replace(/\0+$/, '');
      pending = type === 'L' ? { ...pending, path: value } : { ...pending, linkname: value };
      continue;
    }
    if (type === '1' || type === '2') throw new RefusalError('archive links are not supported: ' + headerPath(header));
    if (type !== '0' && type !== '\u0000' && type !== '7') {
      throw new RefusalError('unsupported archive entry type ' + JSON.stringify(type) + ': ' + headerPath(header));
    }
    const path = assertSafeTarPath(pending.path ?? headerPath(header));
    const mode = readOctal(header.subarray(100, 108)) || 0o644;
    entries.push({ path, mode, data: Buffer.from(body) });
    pending = {};
  }
  return entries;
}

/** Extracts every archive entry below root and refuses anything that escapes it. */
export async function extractTar(buffer, root) {
  const entries = readTar(buffer);
  const resolvedRoot = resolve(root);
  for (const entry of entries) {
    const target = resolve(resolvedRoot, entry.path);
    const leftover = relative(resolvedRoot, target);
    if (leftover === '' || leftover === '..' || leftover.startsWith('..' + sep) || isAbsolute(leftover)) {
      throw new RefusalError('archive entry escapes the extraction root: ' + entry.path);
    }
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, entry.data, { mode: entry.mode & 0o777 });
  }
  return entries;
}

// ------------------------------------------------------- tree verification ----

/** Lists every regular file below root, sorted, refusing symbolic links. */
export async function listFiles(root, prefix = '') {
  let entries;
  try {
    entries = await readdir(join(root, prefix), { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const names = [];
  for (const entry of [...entries].sort((left, right) => comparePaths(left.name, right.name))) {
    const path = prefix ? prefix + '/' + entry.name : entry.name;
    if (entry.isSymbolicLink()) throw new RefusalError('symbolic link inside the extracted tree: ' + path);
    if (entry.isDirectory()) names.push(...(await listFiles(root, path)));
    else if (entry.isFile()) names.push(path);
  }
  return names;
}

/** Verifies an extracted tree against the manifest: exact file set, hashes and lengths. */
export async function verifyExtractedTree(root, files) {
  const expected = new Map(files.map((file) => [file.path, file]));
  const actual = await listFiles(root);
  const present = new Set(actual);
  const problems = [];
  for (const path of actual) {
    if (!expected.has(path)) problems.push('unexpected file: ' + path);
  }
  let verified = 0;
  let bytes = 0;
  for (const [path, file] of expected) {
    if (!present.has(path)) {
      problems.push('missing file: ' + path);
      continue;
    }
    const data = await readFile(join(root, path));
    if (sha256(data) !== file.sha256) {
      problems.push('sha256 mismatch: ' + path);
      continue;
    }
    if (Number.isSafeInteger(file.bytes) && data.length !== file.bytes) {
      problems.push('byte length mismatch: ' + path);
      continue;
    }
    verified += 1;
    bytes += data.length;
  }
  if (problems.length > 0) {
    throw new RefusalError('extracted tree does not match the manifest: ' + problems.slice(0, 8).join('; '), { problems });
  }
  return { files: verified, bytes };
}

// ------------------------------------------------------------- manifest API ----

const COMMIT_PATTERN = /^[0-9a-f]{40}$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;

export function serializeManifest(manifest) {
  return JSON.stringify(manifest, null, 2) + '\n';
}

/**
 * Builds the sealed manifest. dependencyProvenance is optional so a manifest can still be
 * sealed without it (older snapshots and synthetic fixtures); when it is supplied it is
 * validated here, so a seal can never carry a half-recorded provenance.
 */
export function createManifest({ sourceCommit, sourceRef, packages, dependencyProvenance }) {
  if (!COMMIT_PATTERN.test(sourceCommit ?? '')) throw new RefusalError('sourceCommit is not a full git commit id');
  const manifest = {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    kind: SNAPSHOT_KIND,
    generator: 'benchmarks/evaluator/freeze.mjs',
    sourceCommit,
    sourceRef,
    exclusions: {
      directories: [...EXCLUDED_DIRECTORY_NAMES],
      binarySuffixes: [...EXCLUDED_FILE_SUFFIXES],
      binaryScanBytes: BINARY_SCAN_BYTES,
    },
    arms: [],
    linkedModules: [],
  };
  for (const pkg of packages) {
    // Sorting here keeps the sealed bytes independent of the order a caller supplies.
    const files = [...pkg.files].sort((left, right) => comparePaths(left.path, right.path));
    const excluded = [...pkg.excluded].sort((left, right) => comparePaths(left.path, right.path));
    const record = {
      ...(pkg.kind === 'arm' ? { arm: pkg.label } : { module: pkg.module }),
      root: pkg.root,
      archive: { path: pkg.archiveName, sha256: pkg.archiveSha256, bytes: pkg.archiveBytes },
      content: { sha256: pkg.contentSha256, files: files.length, bytes: pkg.totalBytes },
      files,
      excluded,
    };
    (pkg.kind === 'arm' ? manifest.arms : manifest.linkedModules).push(record);
  }
  manifest.arms.sort((left, right) => comparePaths(left.arm, right.arm));
  manifest.linkedModules.sort((left, right) => comparePaths(left.module, right.module));
  if (dependencyProvenance !== undefined) {
    // Sealed ahead of the provenance so its cross-checks can see the frozen module list.
    verifyDependencyProvenanceRecord(dependencyProvenance, manifest);
    manifest.dependencyProvenance = dependencyProvenance;
  }
  manifest.manifestSha256 = manifestDigest(manifest);
  return manifest;
}

function verifyFileRecord(file, root, label) {
  if (!file || typeof file.path !== 'string' || file.path.length === 0) {
    throw new RefusalError(label + ' file entry has no path');
  }
  if (!DIGEST_PATTERN.test(file.sha256 ?? '')) {
    throw new RefusalError(label + ' file entry has no sha256: ' + file.path);
  }
  if (file.path !== root && !file.path.startsWith(root + '/')) {
    throw new RefusalError(label + ' file entry is outside its root: ' + file.path);
  }
  for (const segment of file.path.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new RefusalError(label + ' file entry has an unsafe path: ' + file.path);
    }
  }
  if (!Number.isSafeInteger(file.bytes) || file.bytes < 0) {
    throw new RefusalError(label + ' file entry has no byte length: ' + file.path);
  }
}

export function verifyPackageRecord(record, label) {
  if (!record || typeof record !== 'object') throw new RefusalError(label + ' package record is missing');
  if (typeof record.root !== 'string' || record.root.length === 0 || record.root.startsWith('/')) {
    throw new RefusalError(label + ' package root is missing or absolute');
  }
  if (record.root.split('/').includes('..')) throw new RefusalError(label + ' package root is unsafe: ' + record.root);
  const archive = record.archive;
  if (!archive || typeof archive.path !== 'string' || archive.path.includes('/') || archive.path === '.' || archive.path === '..') {
    throw new RefusalError(label + ' archive name is missing or unsafe');
  }
  if (!DIGEST_PATTERN.test(archive.sha256 ?? '')) throw new RefusalError(label + ' archive sha256 is missing');
  if (!Number.isSafeInteger(archive.bytes) || archive.bytes <= 0) throw new RefusalError(label + ' archive byte length is missing');
  if (!record.content || !DIGEST_PATTERN.test(record.content.sha256 ?? '')) {
    throw new RefusalError(label + ' content sha256 is missing');
  }
  if (!Array.isArray(record.files) || record.files.length === 0) throw new RefusalError(label + ' file list is empty');
  for (const file of record.files) verifyFileRecord(file, record.root, label);
  if (record.content.files !== record.files.length) throw new RefusalError(label + ' content file count does not match its file list');
  if (contentDigest(record.files) !== record.content.sha256) {
    throw new RefusalError(label + ' content sha256 does not match its file list');
  }
  return record;
}

/** Fails closed on a manifest that is missing hashes or was modified after sealing. */
export function verifyManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') throw new RefusalError('manifest is not an object');
  if (manifest.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) {
    throw new RefusalError('unsupported manifest schemaVersion: ' + manifest.schemaVersion);
  }
  if (manifest.kind !== SNAPSHOT_KIND) throw new RefusalError('unexpected manifest kind: ' + manifest.kind);
  if (!COMMIT_PATTERN.test(manifest.sourceCommit ?? '')) {
    throw new RefusalError('manifest sourceCommit is missing or not a full git commit id');
  }
  if (!DIGEST_PATTERN.test(manifest.manifestSha256 ?? '')) throw new RefusalError('manifest self hash is missing');
  if (manifestDigest(manifest) !== manifest.manifestSha256) {
    throw new RefusalError('manifest self hash does not match: the manifest was modified after sealing');
  }
  if (!Array.isArray(manifest.arms) || manifest.arms.length === 0) throw new RefusalError('manifest has no arms');
  for (const arm of manifest.arms) verifyPackageRecord(arm, 'arm ' + (arm?.arm ?? '?'));
  if (!Array.isArray(manifest.linkedModules)) throw new RefusalError('manifest has no linkedModules list');
  for (const module of manifest.linkedModules) verifyPackageRecord(module, 'module ' + (module?.module ?? '?'));
  // A manifest without dependencyProvenance stays valid evidence, but it can only ever be
  // read as "not recorded": the acceptance runner never turns the absence into a pass.
  if (manifest.dependencyProvenance !== undefined) {
    verifyDependencyProvenanceRecord(manifest.dependencyProvenance, manifest);
  }
  return manifest;
}

export function selectArm(manifest, label) {
  const wanted = String(label ?? '').trim().toUpperCase().replace(/^ARM-/, '');
  const arm = (manifest.arms ?? []).find((candidate) => candidate.arm === wanted);
  if (!arm) {
    throw new UsageError('manifest has no arm ' + JSON.stringify(label) + ' (available: ' + (manifest.arms ?? []).map((candidate) => candidate.arm).join(', ') + ')');
  }
  return arm;
}

// ---------------------------------------------------------------- process io ----

export function runProcess(command, args, { input, cwd, env, timeoutMs } = {}) {
  return new Promise((settle, reject) => {
    const startedAt = Date.now();
    const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout = [];
    const stderr = [];
    let timedOut = false;
    const timer = timeoutMs
      ? setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, timeoutMs)
      : undefined;
    if (timer) timer.unref();
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    child.on('error', (error) => {
      if (timer) clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      settle({
        code,
        signal,
        timedOut,
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr).toString('utf8'),
        durationMs: Date.now() - startedAt,
      });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? undefined);
  });
}

// --------------------------------------------------------------------- git ----

async function resolveCommit(revision) {
  const result = await runProcess('git', ['rev-parse', '--verify', revision + '^{commit}'], { cwd: REPOSITORY_ROOT });
  if (result.code !== 0) {
    throw new RefusalError('cannot resolve git revision ' + revision + ': ' + result.stderr.trim());
  }
  const commit = result.stdout.toString('utf8').trim();
  if (!COMMIT_PATTERN.test(commit)) throw new RefusalError('git returned an unexpected commit id: ' + commit);
  return commit;
}

/** Reads the exact blob bytes committed for roots, without touching the working tree. */
async function readCommittedBlobs(commit, roots) {
  const listing = await runProcess('git', ['ls-tree', '-r', '-z', '--full-tree', commit, '--', ...roots], {
    cwd: REPOSITORY_ROOT,
  });
  if (listing.code !== 0) {
    throw new RefusalError('git ls-tree failed: ' + listing.stderr.trim());
  }
  const records = listing.stdout.toString('utf8').split('\0').filter(Boolean);
  const objects = [];
  for (const record of records) {
    const separator = record.indexOf('\t');
    if (separator === -1) throw new RefusalError('unexpected git ls-tree record: ' + record);
    const [mode, type, object] = record.slice(0, separator).split(' ');
    const path = record.slice(separator + 1);
    if (type === 'commit') throw new RefusalError('submodule entries are not supported: ' + path);
    if (type !== 'blob') continue;
    if (mode === '120000') throw new RefusalError('symbolic links are not supported in a frozen tree: ' + path);
    if (mode !== '100644' && mode !== '100755') throw new RefusalError('unsupported git mode ' + mode + ' for ' + path);
    objects.push({ path, mode, object });
  }
  if (objects.length === 0) throw new RefusalError('the committed tree has no files under ' + roots.join(', '));
  const batch = await runProcess('git', ['cat-file', '--batch'], {
    cwd: REPOSITORY_ROOT,
    input: objects.map(({ object }) => object).join('\n') + '\n',
  });
  if (batch.code !== 0) throw new RefusalError('git cat-file failed: ' + batch.stderr.trim());
  const buffer = batch.stdout;
  const blobs = new Map();
  let cursor = 0;
  for (const entry of objects) {
    const headerEnd = buffer.indexOf(0x0a, cursor);
    if (headerEnd === -1) throw new RefusalError('truncated git cat-file output');
    const header = buffer.subarray(cursor, headerEnd).toString('utf8').split(' ');
    cursor = headerEnd + 1;
    if (header.length !== 3) throw new RefusalError('unexpected git cat-file header: ' + header.join(' '));
    const [, type, sizeText] = header;
    const size = Number.parseInt(sizeText, 10);
    if (type !== 'blob' || !Number.isSafeInteger(size) || size < 0) {
      throw new RefusalError('git object for ' + entry.path + ' is not a blob');
    }
    const data = buffer.subarray(cursor, cursor + size);
    if (data.length !== size) throw new RefusalError('truncated git object for ' + entry.path);
    cursor += size + 1;
    blobs.set(entry.path, { mode: entry.mode, data });
  }
  return blobs;
}

/** Reads the package name of a frozen workspace package; the identity recorded in the manifest. */
function packageNameFrom(blobs, root) {
  const blob = blobs.get(root + '/package.json');
  if (!blob) throw new RefusalError('linked node module has no package.json: ' + root);
  let parsed;
  try {
    parsed = JSON.parse(blob.data.toString('utf8'));
  } catch (error) {
    throw new RefusalError('linked node module has an unreadable package.json: ' + root + ' (' + error.message + ')');
  }
  const name = parsed?.name;
  if (typeof name !== 'string' || name === '' || /\s/.test(name)) {
    throw new RefusalError('linked node module has no usable package name: ' + root);
  }
  return name;
}

/** Detects the module kind from the frozen tree; an explicit plan kind must match it. */
function linkedModuleKind(blobs, plan) {
  const isGo = blobs.has(plan.root + '/go.mod');
  const isNode = blobs.has(plan.root + '/package.json');
  if (isGo && isNode) {
    throw new RefusalError('linked module has both go.mod and package.json: ' + plan.root);
  }
  const detected = isGo ? 'go' : isNode ? 'node' : 'files';
  if (plan.moduleKind !== undefined && plan.moduleKind !== detected) {
    throw new RefusalError('linked module ' + plan.root + ' is declared as ' + plan.moduleKind + ' but the tree is ' + detected);
  }
  return detected;
}

/** The identity recorded in the manifest: the Go module path or the npm package name. */
function moduleIdentityFrom(blobs, plan) {
  const kind = linkedModuleKind(blobs, plan);
  if (kind === 'node') return packageNameFrom(blobs, plan.root);
  // A plain data tree has no declared identity of its own, so its path is its identity.
  if (kind === 'files') return plan.root;
  const blob = blobs.get(plan.root + '/go.mod');
  const match = /^module\s+(\S+)\s*$/m.exec(blob.data.toString('utf8'));
  if (!match) throw new RefusalError('cannot read the module path of ' + plan.root);
  return match[1];
}

function buildPackage(plan, blobs) {
  const entries = [];
  const files = [];
  const excluded = [];
  const sorted = [...blobs.entries()].sort((left, right) => comparePaths(left[0], right[0]));
  for (const [path, blob] of sorted) {
    if (path !== plan.root && !path.startsWith(plan.root + '/')) continue;
    const reason = exclusionReason(path, blob.data);
    if (reason) {
      excluded.push({ path, reason });
      continue;
    }
    files.push({ path, bytes: blob.data.length, mode: blob.mode, sha256: sha256(blob.data) });
    entries.push({ path, mode: blob.mode === '100755' ? 0o755 : 0o644, data: blob.data });
  }
  if (files.length === 0) throw new RefusalError('no freezable files under ' + plan.root);
  const archiveBuffer = createTar(entries);
  const moduleKind = plan.kind === 'linked' ? linkedModuleKind(blobs, plan) : undefined;
  return {
    kind: plan.kind,
    label: plan.label,
    moduleKind,
    module: plan.kind === 'linked' ? moduleIdentityFrom(blobs, plan) : undefined,
    root: plan.root,
    archiveName: plan.archiveName,
    files,
    excluded,
    totalBytes: files.reduce((sum, file) => sum + file.bytes, 0),
    archiveBuffer,
    archiveSha256: sha256(archiveBuffer),
    archiveBytes: archiveBuffer.length,
    contentSha256: contentDigest(files),
  };
}

// ------------------------------------------------------------------- freeze ----

export function snapshotPlans() {
  return [
    ...Object.values(ARMS).map((arm) => ({
      kind: 'arm',
      label: arm.label,
      root: arm.root,
      archiveName: 'arm-' + arm.label.toLowerCase() + '.tar',
    })),
    ...LINKED_MODULES.map((module) => ({
      kind: 'linked',
      module: module.id,
      moduleKind: module.kind,
      root: module.root,
      archiveName: module.archiveName,
    })),
  ];
}

async function assertWritableTarget(target, force) {
  let existing;
  try {
    existing = await stat(target);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (!existing.isDirectory()) throw new UsageError('snapshot output exists and is not a directory: ' + target);
  if (!force) throw new UsageError('snapshot output already exists: ' + target + ' (pass --force to replace it)');
}

/**
 * Reads the dependency provenance of one commit: the root lockfile, the package.json that
 * pins the package manager, and the dependency declarations of every frozen node module.
 */
async function readDependencyProvenance(commit, packages, blobs) {
  const rootBlobs = await readCommittedBlobs(commit, [LOCKFILE_PATH, ROOT_PACKAGE_PATH]);
  const lockfile = rootBlobs.get(LOCKFILE_PATH);
  if (!lockfile) throw new RefusalError('the frozen commit has no ' + LOCKFILE_PATH + ' to record as dependency provenance');
  const rootPackage = rootBlobs.get(ROOT_PACKAGE_PATH);
  if (!rootPackage) throw new RefusalError('the frozen commit has no ' + ROOT_PACKAGE_PATH + ' to record as dependency provenance');
  const declarations = [];
  for (const pkg of packages) {
    if (pkg.kind !== 'linked' || pkg.moduleKind !== 'node') continue;
    const blob = blobs.get(pkg.root + '/package.json');
    if (!blob) throw new RefusalError('linked node module has no frozen package.json: ' + pkg.root);
    declarations.push({ module: pkg.module, root: pkg.root, packageJsonBytes: blob.data });
  }
  return createDependencyProvenance({
    lockfileBytes: lockfile.data,
    rootPackageJsonBytes: rootPackage.data,
    declarations,
  });
}

export async function freezeSnapshot({ revision = 'HEAD', outDir, force = false } = {}) {
  const commit = await resolveCommit(revision);
  const plans = snapshotPlans();
  const blobs = await readCommittedBlobs(commit, [...new Set(plans.map((plan) => plan.root))]);
  const packages = plans.map((plan) => buildPackage(plan, blobs));
  const dependencyProvenance = await readDependencyProvenance(commit, packages, blobs);
  const manifest = createManifest({ sourceCommit: commit, sourceRef: revision, packages, dependencyProvenance });
  const target = resolve(outDir ?? join(REPOSITORY_ROOT, 'benchmarks', 'snapshots', 'cms-' + commit.slice(0, 12)));
  await assertWritableTarget(target, force);
  await mkdir(target, { recursive: true });
  for (const pkg of packages) await writeFile(join(target, pkg.archiveName), pkg.archiveBuffer);
  const manifestText = serializeManifest(manifest);
  await writeFile(join(target, MANIFEST_FILE_NAME), manifestText);
  return {
    outDir: target,
    manifest,
    manifestText,
    packages,
    summary: {
      status: 'frozen',
      outDir: target,
      sourceCommit: commit,
      sourceRef: revision,
      manifestSha256: manifest.manifestSha256,
      manifestBytes: Buffer.byteLength(manifestText, 'utf8'),
      dependencyProvenance: {
        lockfile: manifest.dependencyProvenance?.lockfile ?? null,
        packageManager: manifest.dependencyProvenance?.packageManager ?? null,
        declarations: (manifest.dependencyProvenance?.declarations ?? []).map((entry) => ({
          module: entry.module,
          root: entry.root,
          sha256: entry.declarations.sha256,
          total: entry.declarations.total,
        })),
      },
      arms: manifest.arms.map((arm) => ({
        arm: arm.arm,
        files: arm.files.length,
        excluded: arm.excluded.length,
        archive: arm.archive.path,
        archiveSha256: arm.archive.sha256,
        contentSha256: arm.content.sha256,
      })),
      linkedModules: manifest.linkedModules.map((module) => ({
        module: module.module,
        root: module.root,
        files: module.files.length,
        archive: module.archive.path,
        archiveSha256: module.archive.sha256,
      })),
    },
  };
}

// ---------------------------------------------------------------------- cli ----

function splitFlag(argument) {
  const equals = argument.indexOf('=');
  return equals === -1 ? [argument, undefined] : [argument.slice(0, equals), argument.slice(equals + 1)];
}

export function parseArgs(argv) {
  const options = { revision: 'HEAD', out: undefined, force: false, json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const [flag, inline] = splitFlag(argument);
    if (flag === '--out' || flag === '--revision') {
      const value = inline ?? argv[(index += 1)];
      if (value === undefined || value === '') throw new UsageError(flag + ' requires a value');
      if (flag === '--out') options.out = value;
      else options.revision = value;
      continue;
    }
    if (flag === '--force' || flag === '--json' || flag === '--help' || flag === '-h') {
      if (inline !== undefined) throw new UsageError(flag + ' does not take a value');
      if (flag === '--help' || flag === '-h') options.help = true;
      else if (flag === '--force') options.force = true;
      else options.json = true;
      continue;
    }
    throw new UsageError('unknown option: ' + argument);
  }
  return options;
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(error.message + '\n\n' + USAGE);
    return 2;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  try {
    const { summary } = await freezeSnapshot({ revision: options.revision, outDir: options.out, force: options.force });
    if (options.json) console.log(JSON.stringify(summary, null, 2));
    else {
      console.log('frozen ' + summary.sourceCommit + ' into ' + summary.outDir);
      console.log('manifest sha256 ' + summary.manifestSha256);
      for (const arm of summary.arms) console.log('  arm ' + arm.arm + ': ' + arm.files + ' files, archive ' + arm.archiveSha256);
    }
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(error.message + '\n\n' + USAGE);
      return 2;
    }
    if (error instanceof RefusalError) {
      console.error('refused: ' + error.message);
      return 3;
    }
    console.error(error.stack ?? error.message);
    return 1;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = await main();
}
