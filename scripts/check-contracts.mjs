import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import SwaggerParser from '@apidevtools/swagger-parser';
import addFormats from 'ajv-formats';
import Ajv2020 from 'ajv/dist/2020.js';
import openapiTS, { astToString } from 'openapi-typescript';

const methods = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);

export function parseJson(source) {
  const parsed = JSON.parse(source);
  const objectKeys = [];
  // Tokenize the already-validated text because JSON.parse discards duplicate keys.
  for (const [token, key] of source.matchAll(/"((?:[^"\\]|\\[\s\S])*)"\s*:|"(?:[^"\\]|\\[\s\S])*"|[{}]/g)) {
    if (token === '{') {
      objectKeys.push(new Set());
    } else if (token === '}') {
      objectKeys.pop();
    } else if (key !== undefined) {
      const name = JSON.parse(`"${key}"`);
      const currentKeys = objectKeys.at(-1);
      if (currentKeys.has(name)) throw new Error(`Duplicate JSON key ${name}`);
      currentKeys.add(name);
    }
  }
  return parsed;
}

function uniqueIds(ids, context) {
  const unique = new Set();
  for (const id of ids) {
    if (typeof id !== 'string' || !id) throw new Error(`${context}: expected a non-empty ID`);
    if (unique.has(id)) throw new Error(`${context}: duplicate ID ${id}`);
    unique.add(id);
  }
  return unique;
}

function assertReferences(ids, registered, context) {
  for (const id of uniqueIds(ids, context)) {
    if (!registered.has(id)) throw new Error(`${context}: unknown ID ${id}`);
  }
}

export function checkExperimentReferences(plan, tasks, cmsSpec) {
  const taskIds = uniqueIds(tasks.map(({ id }) => id), 'Experiment tasks');
  const acceptanceIds = uniqueIds(
    Array.from(cmsSpec.matchAll(/^\| (CMS-\d+) \|/gm), ([, id]) => id),
    'CMS acceptance matrix',
  );
  for (const { id, regressionIds } of tasks) {
    assertReferences(regressionIds, acceptanceIds, `Task ${id} regressionIds`);
  }
  for (const phase of ['maintenance', 'factorial', 'contextAblation']) {
    assertReferences(plan[phase].taskIds, taskIds, `Plan ${phase}.taskIds`);
  }
  assertReferences(plan.sequential.order, taskIds, 'Plan sequential.order');
}

function assertLocalReferences(value) {
  if (value === null || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (key === '$ref' || key === '$dynamicRef') {
      if (typeof child !== 'string' || !child.startsWith('#/')) {
        throw new Error(`OpenAPI contains non-local JSON Pointer: ${child}`);
      }
    } else {
      assertLocalReferences(child);
    }
  }
}

export async function checkOpenApi(api) {
  assertLocalReferences(api);
  // Validation dereferences the supplied copy. Generation keeps the original component names.
  await SwaggerParser.validate(structuredClone(api), { resolve: { external: false } });
  const operationIds = Object.values(api.paths).flatMap((pathItem) =>
    Object.entries(pathItem)
      .filter(([method]) => methods.has(method))
      .map(([, operation]) => operation.operationId),
  );
  const operationCount = uniqueIds(operationIds, 'OpenAPI operations').size;
  const types = astToString(await openapiTS(api));
  return { operationCount, types };
}

export async function checkContracts(root) {
  const files = [
    'contracts/feature.schema.json',
    'contracts/diagnostic.schema.json',
    'benchmark/run.schema.json',
    'contracts/feature.example.json',
    'benchmark/plan.json',
    'benchmark/tasks.json',
    'benchmark/cms.openapi.json',
  ];
  const [feature, diagnostic, run, example, plan, tasks, api] = await Promise.all(
    files.map(async (file) => parseJson(await readFile(new URL(file, root), 'utf8'))),
  );
  const cmsSpec = await readFile(new URL('benchmark/01-cms-spec.md', root), 'utf8');

  const ajv = addFormats(new Ajv2020({ allErrors: true }));
  for (const schema of [feature, diagnostic, run]) ajv.compile(schema);
  if (!ajv.validate(feature, example)) {
    throw new Error(`Feature example: ${ajv.errorsText()}`);
  }
  checkExperimentReferences(plan, tasks, cmsSpec);
  return { schemaCount: 3, taskCount: tasks.length, ...await checkOpenApi(api) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { schemaCount, taskCount, operationCount } = await checkContracts(new URL('../', import.meta.url));
    console.log(`Validated ${schemaCount} JSON schemas, feature example, ${taskCount} tasks and generated types for ${operationCount} OpenAPI operations.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
