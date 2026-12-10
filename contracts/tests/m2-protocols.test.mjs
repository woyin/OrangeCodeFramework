import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';

const revision = `sha256:${'0'.repeat(64)}`;
const source = { path: 'frontend/src/features/articles/feature.json', line: 1 };
const schema = async (name) => JSON.parse(
  await readFile(new URL(`../${name}.schema.json`, import.meta.url), 'utf8'),
);

test('IR describes evidence, certainty and logical source locations', async () => {
  const ajv = new Ajv2020();
  ajv.addSchema(await schema('diagnostic'), 'diagnostic.schema.json');
  const validate = ajv.compile(await schema('ir'));
  const id = 'view:articles';
  const ir = {
    schemaVersion: '1.0', revision,
    features: [{ id, stack: 'view', source }],
    nodes: [
      { id, kind: 'feature', stack: 'view', label: 'Articles', source },
      { id: 'external:dynamic', kind: 'external', stack: 'shared', label: 'Dynamic import' },
    ],
    edges: [{
      from: id, to: 'external:dynamic', kind: 'imports', certainty: 'unknown',
      evidence: [{ source, reason: 'Dynamic import' }],
    }],
    diagnostics: [],
  };
  assert.equal(validate(ir), true, JSON.stringify(validate.errors));
  assert.equal(validate({ ...ir, revision: 'mtime:123' }), false);
  assert.equal(validate({
    ...ir,
    features: [{ id, stack: 'view', source: { path: '../outside' } }],
  }), false);
  assert.equal(validate({ ...ir, edges: [{ ...ir.edges[0], evidence: [] }] }), false);
  assert.equal(validate({
    ...ir,
    edges: [{ ...ir.edges[0], certainty: 'guess' }],
  }), false);
});

test('context packets declare truncation and unavailable token estimates', async () => {
  const validate = new Ajv2020().compile(await schema('context'));
  const packet = {
    schemaVersion: '1.0', revision, target: 'view:articles', stale: false,
    items: [{ kind: 'feature', id: 'view:articles', source, text: 'Articles' }],
    unknowns: [], omitted: [{ id: 'view:more', reason: 'budget' }], truncated: true,
    bytes: 384, estimatedTokens: null, tokenizer: null,
  };
  assert.equal(validate(packet), true, JSON.stringify(validate.errors));
  assert.equal(validate({ ...packet, bytes: -1 }), false);
  assert.equal(validate({ ...packet, estimatedTokens: 40 }), false);
  assert.equal(validate({ ...packet, truncated: false }), false);
});
