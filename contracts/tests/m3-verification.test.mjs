import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';

test('verification records native evidence and distinguishes blocked checks', async () => {
  const schema = async (name) => JSON.parse(
    await readFile(new URL(`../${name}.schema.json`, import.meta.url), 'utf8'),
  );
  const ajv = new Ajv2020();
  ajv.addSchema(await schema('diagnostic'), 'diagnostic.schema.json');
  const validate = ajv.compile(await schema('verification'));
  const report = {
    schemaVersion: '1.0',
    revision: `sha256:${'0'.repeat(64)}`,
    status: 'error',
    checks: [
      { id: 'backend.test', status: 'pass', durationMs: 250, command: ['go', 'test', './...'], exitCode: 0 },
      { id: 'backend.database', status: 'not-run', durationMs: 0, command: ['go', 'test', './integration'],
        reason: 'PostgreSQL unavailable' },
    ],
    diagnostics: [],
    fallbackReason: 'Graph contains unknown dependencies',
  };
  assert.equal(validate(report), true, JSON.stringify(validate.errors));
  assert.equal(validate({ ...report, status: 'pass' }), false);
  const checks = [{ ...report.checks[0], exitCode: 1 }];
  assert.equal(validate({ ...report, checks }), false);
});
