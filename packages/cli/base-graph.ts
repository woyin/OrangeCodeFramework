import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveImpactRef } from '../core/src/impact.ts';
import { safeWorkspacePath } from '../core/src/paths.ts';
import type { Graph } from '../core/src/protocol.ts';
import { scanProject } from '../core/src/scan.ts';
import { readProjectConfig } from './config.ts';

const maximumBytes = 20 * 1024 * 1024;

function git(root: string, args: string[]): Buffer {
  return execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000, maxBuffer: maximumBytes,
  });
}

function materialize(root: string, commit: string, snapshot: string): boolean {
  const entries = git(root, ['ls-tree', '-rlz', commit, '--', '.']).toString('utf8').split('\0').filter(Boolean);
  let size = 0;
  for (const entry of entries) {
    const separator = entry.indexOf('\t');
    const header = entry.slice(0, separator).trim().split(/\s+/u);
    const [mode, type, id, length] = header;
    if (type !== 'blob' || mode === '120000') continue;
    if (!id || !length || !/^[a-f0-9]{40,64}$/u.test(id)) return false;
    size += Number(length);
    if (!Number.isSafeInteger(size) || size > maximumBytes) return false;
    const path = entry.slice(separator + 1);
    const destination = safeWorkspacePath(snapshot, path, 'new');
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, git(root, ['cat-file', 'blob', id]), { flag: 'wx' });
  }
  return true;
}

/** Indexes a bounded Git snapshot without checking out or executing project source. */
export function buildBaseGraph(root: string, ref: string): Graph | undefined {
  const commit = resolveImpactRef(root, ref);
  const base = mkdtempSync(join(root, '.ocf-impact-'));
  try {
    if (!materialize(root, commit, base)) return;
    const scanned = scanProject(base, readProjectConfig(base));
    return scanned.stale ? undefined : scanned.graph;
  } catch (error) {
    // A revision without a usable workspace requires conservative verification.
    if (error instanceof Error) return;
    throw error;
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}
