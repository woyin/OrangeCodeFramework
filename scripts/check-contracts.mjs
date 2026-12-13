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

function withoutKey(value, key) {
  const copy = structuredClone(value);
  delete copy[key];
  return copy;
}

/** A diagnostic that satisfies the v1.1 shape, including the required location for architecture diagnostics. */
export function diagnosticExample() {
  return {
    schemaVersion: '1.1',
    code: 'OCF-ARCH-UNDECLARED-DEPENDENCY',
    severity: 'error',
    message: 'view:articles references view:comments without declaring it',
    category: 'architecture',
    location: { path: 'frontend/src/features/articles/operations.ts', line: 12, column: 3 },
    evidence: ['view:articles', 'view:comments'],
    rule: 'OCF-ARCH-UNDECLARED-DEPENDENCY',
    suggestedFix: { description: 'Declare view:comments in dependencies', certainty: 'confirmed', autoFixable: false },
  };
}

/** A benchmark run record that satisfies run.schema.json v1.1 for negative-fixture control. */
export function runRecordExample() {
  return {
    schemaVersion: '1.1',
    experimentId: 'pilot-2026-01',
    runId: 'pilot-E-T06-r1',
    arm: 'E',
    phase: 'pilot',
    taskId: 'T06',
    repetition: 1,
    seed: 42,
    model: 'pinned-model',
    harness: 'ocf-harness',
    frameworkCommit: '0000000000000000000000000000000000000000',
    starterCommit: '0000000000000000000000000000000000000000',
    evaluatorCommit: '0000000000000000000000000000000000000000',
    planHash: 'sha256:fixture',
    environmentId: 'local-macos-arm64',
    startAt: '2026-01-05T00:00:00Z',
    endAt: '2026-01-05T01:00:00Z',
    status: 'pass',
    fullSuccess: true,
    firstPassSuccess: true,
    acceptance: [{ id: 'CMS-01', status: 'pass', weight: 1, critical: true }],
    wallMs: 3600000,
    evaluatorMs: 1000,
    usage: {
      inputTokens: 1000, outputTokens: 500, cachedInputTokens: 0, reasoningTokens: null,
      totalTokens: 1500, billedCost: 0.5, currency: 'USD', provider: 'local',
      semantics: 'Schema control fixture only; no provider ran.', missingReason: null,
    },
    toolCalls: 42,
    repairIterations: 2,
    manifestFilesChanged: 1,
    manifestRepairIterations: 0,
    contextBytes: 32000,
    authoredFilesChanged: 5,
    generatedFilesChanged: 2,
    authoredLinesChanged: 120,
    humanInterventions: 0,
    criticalRegressions: 0,
    architectureViolations: 0,
    reports: ['reports/pilot-E-T06-r1.md'],
    missingReasons: [],
    notes: 'Offline control fixture for schema validation.',
  };
}

/** v1.1 negative fixtures; each one isolates exactly one contract rule. */
export function fixtureCases({ view, serve }) {
  const exclusiveEffects = structuredClone(view);
  exclusiveEffects.operations[0].effects = ['read', 'none'];
  const diagnostic = diagnosticExample();
  return [
    {
      name: 'routes on stack serve',
      schema: 'feature',
      value: { ...structuredClone(serve), routes: [{ id: 'articles.index', path: '/articles', component: 'index.ts' }] },
    },
    { name: 'view without entrypoint', schema: 'feature', value: withoutKey(view, 'entrypoint') },
    { name: 'mutually exclusive effects', schema: 'feature', value: exclusiveEffects },
    { name: 'malformed dependency', schema: 'feature', value: { ...structuredClone(view), dependencies: ['view:articles..'] } },
    { name: 'diagnostic without schemaVersion', schema: 'diagnostic', value: withoutKey(diagnostic, 'schemaVersion') },
    { name: 'architecture diagnostic without location', schema: 'diagnostic', value: withoutKey(diagnostic, 'location') },
    { name: 'run record with runtime phase', schema: 'run', value: { ...runRecordExample(), phase: 'runtime' } },
    { name: 'run record with unsupported arm', schema: 'run', value: { ...runRecordExample(), arm: 'E-no-policy-feedback' } },
  ];
}

/** Validates every positive fixture and proves each negative fixture is rejected. */
export function checkSchemaFixtures(ajv, schemas, examples) {
  const validators = {
    feature: ajv.compile(schemas.feature),
    diagnostic: ajv.compile(schemas.diagnostic),
    run: ajv.compile(schemas.run),
  };
  const positives = [
    ['view feature example', validators.feature, examples.view],
    ['serve feature example', validators.feature, examples.serve],
    ['diagnostic example', validators.diagnostic, diagnosticExample()],
    ['run record example', validators.run, runRecordExample()],
  ];
  for (const [name, validate, value] of positives) {
    if (!validate(value)) throw new Error('Fixture rejected: ' + name);
  }
  const cases = fixtureCases(examples);
  for (const { name, schema, value } of cases) {
    if (validators[schema](value)) throw new Error('Negative fixture accepted: ' + name);
  }
  return { positiveCount: positives.length, negativeCount: cases.length };
}

export async function checkContracts(root) {
  const files = [
    'contracts/feature.schema.json',
    'contracts/diagnostic.schema.json',
    'benchmark/run.schema.json',
    'contracts/feature.example.json',
    'contracts/feature.serve.example.json',
    'benchmark/plan.json',
    'benchmark/tasks.json',
    'benchmark/cms.openapi.json',
  ];
  const [feature, diagnostic, run, example, serveExample, plan, tasks, api] = await Promise.all(
    files.map(async (file) => parseJson(await readFile(new URL(file, root), 'utf8'))),
  );
  const cmsSpec = await readFile(new URL('benchmark/01-cms-spec.md', root), 'utf8');

  const ajv = addFormats(new Ajv2020({ allErrors: true }));
  for (const schema of [feature, diagnostic, run]) ajv.compile(schema);
  if (!ajv.validate(feature, example)) {
    throw new Error(`Feature example: ${ajv.errorsText()}`);
  }
  if (!ajv.validate(feature, serveExample)) {
    throw new Error(`Feature serve example: ${ajv.errorsText()}`);
  }
  const fixtures = checkSchemaFixtures(ajv, { feature, diagnostic, run }, { view: example, serve: serveExample });
  checkExperimentReferences(plan, tasks, cmsSpec);
  return { schemaCount: 3, exampleCount: 2, ...fixtures, taskCount: tasks.length, ...await checkOpenApi(api) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { schemaCount, exampleCount, positiveCount, negativeCount, taskCount, operationCount } = await checkContracts(new URL('../', import.meta.url));
    console.log(`Validated ${schemaCount} JSON schemas, ${exampleCount} feature examples, ${positiveCount} positive fixtures, ${negativeCount} negative fixtures, ${taskCount} tasks and generated types for ${operationCount} OpenAPI operations.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
