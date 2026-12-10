import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  checkContracts,
  checkExperimentReferences,
  checkOpenApi,
  parseJson,
} from '../check-contracts.mjs';

const root = new URL('../../', import.meta.url);
const read = async (path) => JSON.parse(await readFile(new URL(path, root), 'utf8'));
const execFileAsync = promisify(execFile);

test('checked-in drafts validate and generate types', async () => {
  const result = await checkContracts(root);
  assert.equal(result.schemaCount, 3);
  assert.equal(result.taskCount, 20);
  assert.equal(result.operationCount, 22);
  assert.match(result.types, /export interface operations/);
  assert.match(result.types, /createArticle:/);
  assert.equal((await checkContracts(root)).types, result.types);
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
  await Promise.all([
    mkdir(new URL('scripts/', tempRoot)),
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
