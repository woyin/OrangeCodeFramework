import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { workspace } from './workspace.mjs';
import Ajv2020 from 'ajv/dist/2020.js';

const cli = fileURLToPath(new URL('../ocf.mjs', import.meta.url));
const run = (cwd, ...args) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' });
const schema = (name) => JSON.parse(readFileSync(new URL(`../../../contracts/${name}.schema.json`, import.meta.url), 'utf8'));

test('verify does not claim success or run dependent tools when architecture fails', (t) => {
  const root = workspace(t, 'verify-test-');
  assert.equal(run(root, 'init', '--stack', 'view', '--dir', 'app').status, 0);
  const app = join(root, 'app');
  writeFileSync(join(app, 'frontend/src/features/articles/feature.json'), '{}');

  const verification = run(app, 'verify', '--full', '--json');
  assert.equal(verification.status, 1, verification.stderr || verification.stdout);
  const report = JSON.parse(verification.stdout);
  const ajv = new Ajv2020();
  ajv.addSchema(schema('diagnostic'), 'diagnostic.schema.json');
  const validate = ajv.compile(schema('verification'));
  assert.equal(validate(report), true, JSON.stringify(validate.errors));
  assert.equal(report.status, 'fail');
  assert.equal(report.checks[0].status, 'fail');
  assert.ok(report.checks.slice(1).every(({ status, reason }) => status === 'not-run' && reason));
  const evidence = JSON.parse(readFileSync(join(app, report.checks[0].reportPath), 'utf8'));
  assert.equal(evidence.id, 'project.architecture');
});

test('verify requires exactly one scope', () => {
  for (const args of [[], ['--full', '--changed'], ['--feature=']]) {
    const result = run(process.cwd(), 'verify', ...args, '--json');
    assert.equal(result.status, 2);
    assert.equal(JSON.parse(result.stdout).status, 'error');
  }
});
