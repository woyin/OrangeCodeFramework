import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildBaseGraph } from '../base-graph.ts';

const cli = fileURLToPath(new URL('../ocf.mjs', import.meta.url));

function historicalProject(t) {
  const workspace = mkdtempSync(fileURLToPath(new URL('.ocf-history-', import.meta.url)));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  execFileSync(process.execPath, [cli, 'init', '--stack', 'view', '--dir', 'starter'], { cwd: workspace });
  const root = join(workspace, 'starter');
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args,
  ], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init');
  git('add', '.');
  git('commit', '-m', 'Initial starter');
  return { root, git };
}

function assertClean(root) {
  assert.equal(readdirSync(root).some((name) => name.startsWith('.ocf-impact-')), false);
}

test('historical scan omits symbolic links and Git links without traversing them', (t) => {
  const { root, git } = historicalProject(t);
  const initial = git('rev-parse', 'HEAD');
  const feature = 'frontend/src/features/articles/operations.ts';
  const symlink = 'frontend/src/snapshot-link.ts';
  const gitlink = 'frontend/src/submodule';
  symlinkSync('features/articles/operations.ts', join(root, symlink));
  git('add', symlink);
  git('update-index', '--add', '--cacheinfo', `160000,${initial},${gitlink}`);
  git('commit', '-m', 'Historical links');
  git('rm', '-f', symlink, gitlink);
  git('commit', '-m', 'Remove historical links');

  const graph = buildBaseGraph(root, 'HEAD^');
  assert.ok(graph?.nodes.some(({ source }) => source?.path === feature));
  assert.ok(graph.nodes.every(({ source }) => source?.path !== symlink && source?.path !== gitlink));
  assertClean(root);
});

test('historical scans stop at the snapshot byte limit and clean up', (t) => {
  const { root, git } = historicalProject(t);
  const path = join(root, 'payload.bin');
  writeFileSync(path, '');
  truncateSync(path, 21 * 1024 * 1024);
  git('add', 'payload.bin');
  git('commit', '-m', 'Snapshot larger than policy limit');
  git('rm', 'payload.bin');
  git('commit', '-m', 'Remove oversized data');

  assert.equal(buildBaseGraph(root, 'HEAD^'), undefined);
  assertClean(root);
});

test('historical scan rejects an unresolved revision before creating a snapshot', (t) => {
  const { root } = historicalProject(t);
  assert.throws(() => buildBaseGraph(root, 'missing-commit'), /revision|ref|Git/u);
  assertClean(root);
});

test('a context query with a historical revision signals staleness', (t) => {
  const { root } = historicalProject(t);
  const requestedRevision = `sha256:${'0'.repeat(64)}`;
  const query = spawnSync(process.execPath, [
    cli, 'context', 'view:articles', '--revision', requestedRevision, '--json',
  ], { cwd: root, encoding: 'utf8' });
  assert.equal(query.status, 0, query.stderr);
  const packet = JSON.parse(query.stdout);
  assert.equal(packet.stale, true);
  assert.notEqual(packet.revision, requestedRevision);
  assert.equal(Buffer.byteLength(query.stdout), packet.bytes);
});

test('invalid historical ref syntax has a human-readable error without JSON mode', (t) => {
  const { root } = historicalProject(t);
  const query = spawnSync(process.execPath, [
    cli, 'impact', '--base=--all', '--head=HEAD',
  ], { cwd: root, encoding: 'utf8' });
  assert.equal(query.status, 2);
  assert.equal(query.stdout, '');
  assert.equal(query.stderr.trim(), 'Invalid Git ref');
});
