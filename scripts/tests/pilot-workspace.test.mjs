import assert from 'node:assert/strict';
import { linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { runLivePilot } from '../pilot-live.mjs';
import { createWorkspaceRun } from '../pilot-workspace.mjs';

const evidence = fileURLToPath(new URL('../../.ocf/', import.meta.url));
const source = 'backend/cmd/server/main.go';

function fixture(t, send) {
  const root = mkdtempSync(join(evidence, 'pilot-workspace-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outDir = join(root, 'run');
  const workDir = join(outDir, 'workspace');
  const provider = {
    providerId: 'offline-fixture', provider: 'offline', model: 'scripted',
    maxInputTokens: 90_000, maxOutputTokens: 1000, promptOverheadTokens: 100,
    run: createWorkspaceRun({ send }),
  };
  return { root, outDir, workDir, run: () => runLivePilot('pilot-B-T06-1', { provider, outDir }) };
}

const receipt = (reply) => ({ inputTokens: 50, outputTokens: 20, text: JSON.stringify(reply) });

test('lists, reads and edits prepared source through separate rounds and reports completion', async (t) => {
  let original;
  const calls = [];
  const marker = 'package main\n\n// Offline workspace fixture.';
  const fixtureRun = fixture(t, ({ content, round, signal, maxOutputTokens }) => {
    calls.push(round);
    assert.ok(signal instanceof AbortSignal);
    assert.equal(maxOutputTokens, 1000);
    const request = JSON.parse(content);
    switch (round) {
      case 1:
        assert.match(request.task, /T06/);
        original = readFileSync(join(fixtureRun.workDir, source), 'utf8');
        return receipt({ action: 'list', path: 'backend/cmd/server' });
      case 2:
        assert.deepEqual(request.result, { files: [source], directories: [] });
        return receipt({ action: 'read', path: source });
      case 3:
        assert.deepEqual(request.result, { path: source, text: original });
        return receipt({ action: 'edit', path: source, oldText: 'package main', newText: marker });
      case 4:
        assert.deepEqual(request.result, { path: source, edited: true });
        return receipt({ action: 'complete', text: 'Edited prepared source.' });
      default:
        assert.fail('Unexpected request');
    }
  });
  const { summary, summaryPath, evalPath } = await fixtureRun.run();
  assert.deepEqual(calls, [1, 2, 3, 4]);
  assert.equal(summary.status, 'completed');
  assert.equal(summary.text, 'Edited prepared source.');
  assert.equal(summary.rounds, 4);
  assert.equal(summary.toolCalls, 3);
  assert.equal(summary.inputTokens, 200);
  assert.deepEqual(JSON.parse(readFileSync(summaryPath, 'utf8')), summary);
  assert.equal(JSON.parse(readFileSync(evalPath, 'utf8')).checks[0].status, 'not_run');
  assert.equal(readFileSync(join(fixtureRun.workDir, source), 'utf8'), original.replace('package main', marker));
});

for (const [label, action, path, setup] of [
  ['parent traversal', 'read', '../../outside.ts'],
  ['absolute path', 'edit', '/outside.ts'],
  ['mixed separators', 'read', '..\\outside.ts'],
  ['sensitive file', 'read', 'secrets.ts', ({ workDir }) => writeFileSync(join(workDir, 'secrets.ts'), 'private')],
  ['generated directory', 'list', 'generated'],
  ['dependency directory', 'list', 'backend/vendor-local'],
  ['generated marker', 'read', 'generated-output.ts', ({ workDir }) => {
    writeFileSync(join(workDir, 'generated-output.ts'), '// Code generated. DO NOT EDIT.\n');
  }],
  ['symbolic file link', 'read', 'link.ts', ({ workDir, root }) => {
    symlinkSync(join(root, 'outside.ts'), join(workDir, 'link.ts'));
  }],
  ['symbolic directory link', 'read', 'link/outside.ts', ({ workDir, root }) => {
    symlinkSync(root, join(workDir, 'link'), 'dir');
  }],
  ['hard link', 'edit', 'link.ts', ({ workDir, root }) => {
    linkSync(join(root, 'outside.ts'), join(workDir, 'link.ts'));
  }],
  ['non-source', 'read', 'frontend/package.json'],
  ['binary disguised as source', 'read', 'binary.ts', ({ workDir }) => {
    writeFileSync(join(workDir, 'binary.ts'), Buffer.from([0x61, 0xff]));
  }],
  ['private key disguised as source', 'read', 'unexpected.ts', ({ workDir }) => {
    writeFileSync(join(workDir, 'unexpected.ts'), '-----BEGIN PRIVATE KEY-----\n');
  }],
  ['command', 'exec', 'node -v'],
  ['ambiguous anchor', 'edit', source],
]) {
  test(`refuses ${label} and records failure without a follow-up send`, async (t) => {
    let sends = 0;
    const f = fixture(t, () => {
      assert.equal(++sends, 1);
      setup?.(f);
      return receipt({ action, path, ...(action === 'edit' ? { oldText: ' ', newText: 'changed' } : {}) });
    });
    const outside = join(f.root, 'outside.ts');
    writeFileSync(outside, 'keep this unchanged');
    await assert.rejects(f.run(), (error) => {
      assert.match(error.message, /Workspace (?:operation refused|reply rejected)/);
      const summary = JSON.parse(readFileSync(error.summaryPath, 'utf8'));
      assert.equal(summary.status, 'infrastructure_error');
      assert.equal(summary.text, null);
      return true;
    });
    assert.equal(sends, 1);
    assert.equal(readFileSync(outside, 'utf8'), 'keep this unchanged');
  });
}

test('rejects malformed replies and propagates transport failures', async (t) => {
  for (const send of [
    () => ({ ...receipt(null), text: 'Done' }),
    () => receipt({ action: 'complete', text: 'done', command: 'node -v' }),
    () => { throw new Error('offline transport failed'); },
  ]) {
    await assert.rejects(fixture(t, send).run(), /Workspace reply rejected|offline transport failed/);
  }
});

test('a tool budget refusal stops the driver before another transport call', async () => {
  const exhausted = new Error('tool budget exhausted');
  let sends = 0;
  let tools = 0;
  const send = () => {
    sends++;
    return receipt({ action: 'list', path: '.' });
  };
  const run = createWorkspaceRun({ send });
  const session = {
    request: (content, transport) => {
      assert.equal(transport, send);
      return transport({ content });
    },
    tool: () => {
      tools++;
      throw exhausted;
    },
  };
  await assert.rejects(run(session, { prompt: 'fixture', workDir: '/unused' }), (error) => error === exhausted);
  assert.equal(sends, 1);
  assert.equal(tools, 1);
});

