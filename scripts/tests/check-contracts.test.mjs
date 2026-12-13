import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import addFormats from 'ajv-formats';
import Ajv2020 from 'ajv/dist/2020.js';
import {
  checkContracts,
  checkExperimentReferences,
  checkOpenApi,
  checkSchemaFixtures,
  diagnosticExample,
  fixtureCases,
  parseJson,
  runRecordExample,
} from '../check-contracts.mjs';

const root = new URL('../../', import.meta.url);
const read = async (path) => JSON.parse(await readFile(new URL(path, root), 'utf8'));
const execFileAsync = promisify(execFile);

test('checked-in drafts validate and generate types', async () => {
  const result = await checkContracts(root);
  assert.equal(result.schemaCount, 3);
  assert.equal(result.exampleCount, 2);
  assert.equal(result.positiveCount, 4);
  assert.equal(result.negativeCount, 8);
  assert.equal(result.taskCount, 20);
  assert.equal(result.operationCount, 22);
  assert.match(result.types, /export interface operations/);
  assert.match(result.types, /createArticle:/);
  assert.equal((await checkContracts(root)).types, result.types);
});

function createAjv() {
  return addFormats(new Ajv2020({ allErrors: true }));
}

function validators(schemas) {
  const ajv = createAjv();
  return {
    feature: ajv.compile(schemas.feature),
    diagnostic: ajv.compile(schemas.diagnostic),
    run: ajv.compile(schemas.run),
  };
}

test('v1.1 negative fixtures each reject exactly one contract rule', async () => {
  const schemas = {
    feature: await read('contracts/feature.schema.json'),
    diagnostic: await read('contracts/diagnostic.schema.json'),
    run: await read('benchmark/run.schema.json'),
  };
  const examples = {
    view: await read('contracts/feature.example.json'),
    serve: await read('contracts/feature.serve.example.json'),
  };
  const validate = validators(schemas);

  assert.equal(validate.feature(examples.view), true);
  assert.equal(validate.feature(examples.serve), true);
  assert.equal(validate.diagnostic(diagnosticExample()), true);
  assert.equal(validate.run(runRecordExample()), true);

  const cases = fixtureCases(examples);
  assert.deepEqual(cases.map(({ name }) => name), [
    'routes on stack serve',
    'view without entrypoint',
    'mutually exclusive effects',
    'malformed dependency',
    'diagnostic without schemaVersion',
    'architecture diagnostic without location',
    'run record with runtime phase',
    'run record with unsupported arm',
  ]);
  for (const { name, schema, value } of cases) {
    assert.equal(validate[schema](value), false, name);
  }

  // Positive controls prove each fixture isolates the intended rule.
  assert.equal(validate.feature({ ...examples.view, routes: [] }), true);
  assert.equal(validate.feature({ ...examples.serve, routes: [] }), false);
  const serviceEffects = structuredClone(examples.view);
  serviceEffects.operations[0].effects = ['read', 'write'];
  assert.equal(validate.feature(serviceEffects), true);
  assert.equal(validate.diagnostic({ ...diagnosticExample(), category: 'graph' }), true);
  assert.equal(validate.run({ ...runRecordExample(), phase: 'maintenance' }), true);
  assert.equal(validate.run({ ...runRecordExample(), arm: 'E-no-context' }), true);
});

test('fixture checks fail loudly when a schema accepts a negative fixture', async () => {
  const schemas = {
    feature: await read('contracts/feature.schema.json'),
    diagnostic: await read('contracts/diagnostic.schema.json'),
    run: await read('benchmark/run.schema.json'),
  };
  const examples = {
    view: await read('contracts/feature.example.json'),
    serve: await read('contracts/feature.serve.example.json'),
  };
  assert.deepEqual(checkSchemaFixtures(createAjv(), schemas, examples), {
    positiveCount: 4,
    negativeCount: 8,
  });
  const permissive = { compile: () => () => true };
  assert.throws(() => checkSchemaFixtures(permissive, schemas, examples), /Negative fixture accepted: routes on stack serve/u);
});

test('CLI rejects a serve example that declares routes and names the fixture', async (t) => {
  const tempDirectory = await mkdtemp(fileURLToPath(new URL('.contract-serve-', import.meta.url)));
  t.after(() => rm(tempDirectory, { recursive: true }));
  const tempRoot = pathToFileURL(`${tempDirectory}/`);
  await mkdir(new URL('scripts/', tempRoot));
  await Promise.all([
    cp(new URL('contracts/', root), new URL('contracts/', tempRoot), { recursive: true }),
    cp(new URL('benchmark/', root), new URL('benchmark/', tempRoot), { recursive: true }),
    copyFile(new URL('scripts/check-contracts.mjs', root), new URL('scripts/check-contracts.mjs', tempRoot)),
  ]);
  const serve = await read('contracts/feature.serve.example.json');
  serve.routes = [{ id: 'articles.index', path: '/articles', component: 'index.ts' }];
  await writeFile(new URL('contracts/feature.serve.example.json', tempRoot), JSON.stringify(serve));
  await assert.rejects(checkContracts(tempRoot), /Feature serve example:/u);
  await assert.rejects(
    execFileAsync(process.execPath, [fileURLToPath(new URL('scripts/check-contracts.mjs', tempRoot))]),
    { code: 1, stdout: '', stderr: /Feature serve example:/u },
  );
});

test('duplicate JSON keys are rejected, including escaped keys', () => {
  assert.throws(() => parseJson('{"nested":[{"id":1,"\\u0069d":2}]}'), /duplicate.*id/i);
  assert.deepEqual(parseJson('{"first":{"id":1},"second":{"id":2,"text":"\\\"id\\\":3"}}'), {
    first: { id: 1 },
    second: { id: 2, text: '"id":3' },
  });
});

test('CLI reports validation evidence and returns exit 1 for an invalid feature example', async (t) => {
  const cli = new URL('scripts/check-contracts.mjs', root);
  const { stdout, stderr } = await execFileAsync(process.execPath, [fileURLToPath(cli)]);
  assert.match(stdout, /22 OpenAPI operations/);
  assert.equal(stderr, '');

  const tempDirectory = await mkdtemp(fileURLToPath(new URL('.contract-check-', import.meta.url)));
  t.after(() => rm(tempDirectory, { recursive: true }));
  const tempRoot = pathToFileURL(`${tempDirectory}/`);
  const tempCli = new URL('scripts/check-contracts.mjs', tempRoot);
  await mkdir(new URL('scripts/', tempRoot));
  await Promise.all([
    cp(new URL('contracts/', root), new URL('contracts/', tempRoot), { recursive: true }),
    cp(new URL('benchmark/', root), new URL('benchmark/', tempRoot), { recursive: true }),
  ]);
  const example = await read('contracts/feature.example.json');
  example.unrecognized = true;
  await Promise.all([
    copyFile(cli, tempCli),
    writeFile(new URL('contracts/feature.example.json', tempRoot), JSON.stringify(example)),
  ]);
  await assert.rejects(checkContracts(tempRoot), /Feature example: .*additional properties/);
  await assert.rejects(execFileAsync(process.execPath, [fileURLToPath(tempCli)]), {
    code: 1,
    stdout: '',
    stderr: /Feature example: .*additional properties/,
  });
});

test('experiment references must name registered tasks and acceptance IDs', async () => {
  const plan = await read('benchmark/plan.json');
  const tasks = await read('benchmark/tasks.json');
  const spec = await readFile(new URL('benchmark/01-cms-spec.md', root), 'utf8');
  assert.throws(() => checkExperimentReferences(plan, [...tasks, tasks[0]], spec), /duplicate.*T01/i);
  const altered = structuredClone(plan);
  altered.contextAblation.taskIds.push('T99');
  assert.throws(() => checkExperimentReferences(altered, tasks, spec), /contextAblation.*T99/);
  tasks[0].regressionIds.push('CMS-99');
  assert.throws(() => checkExperimentReferences(plan, tasks, spec), /T01.*CMS-99/);
});

test('OpenAPI validation rejects invalid shapes, references and operation IDs', async () => {
  const fixture = await read('benchmark/cms.openapi.json');
  const invalidShape = structuredClone(fixture);
  delete invalidShape.info.title;
  await assert.rejects(checkOpenApi(invalidShape), /title/);
  const invalidRef = structuredClone(fixture);
  invalidRef.components.schemas.Session.properties.user.$ref = '#/components/schemas/Typo';
  await assert.rejects(checkOpenApi(invalidRef), /Typo/);
  const externalRef = structuredClone(fixture);
  externalRef.components.schemas.Session.properties.user.$ref = './elsewhere.json';
  await assert.rejects(checkOpenApi(externalRef), /non-local.*elsewhere/);
  const duplicateOperation = structuredClone(fixture);
  duplicateOperation.paths['/health/ready'].get.operationId = 'liveness';
  await assert.rejects(checkOpenApi(duplicateOperation), /duplicate.*liveness/i);
});
