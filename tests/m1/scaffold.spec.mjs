import { expect } from '@playwright/test';
import SwaggerParser from '@apidevtools/swagger-parser';
import Ajv2020 from 'ajv/dist/2020.js';
import { readFile } from 'node:fs/promises';
import { test } from './scaffold-runtime.mjs';

async function expectArticles(response, scaffold, expected) {
  expect(response.status()).toBe(200);
  expect(response.headers()['content-type']).toContain('application/json');
  const document = JSON.parse(await readFile(scaffold.contract, 'utf8'));
  const api = await SwaggerParser.dereference(document, { resolve: { external: false } });
  const schema = api.paths['/api/articles'].get.responses['200'].content['application/json'].schema;
  const validate = new Ajv2020().compile(schema);
  const body = await response.json();
  expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
  expect(body.items).toContainEqual(expected);
}

test('standalone Vue scaffold builds and displays fixture articles', async ({ page, runtime }) => {
  const scaffold = await runtime.scaffold('view');
  const view = await runtime.startView(scaffold);
  await page.goto(view);
  await expect(page.getByRole('heading', { name: 'Articles' })).toBeVisible();
  await expect(page.getByRole('listitem').filter({ hasText: 'Orange starter article' })).toBeVisible();
});

test('standalone Go scaffold builds and serves the shared article contract', async ({ request, runtime }) => {
  const scaffold = await runtime.scaffold('serve');
  const backend = await runtime.startBackend(scaffold);
  const response = await request.get(new URL('/api/articles', backend).href);
  const payload = await response.json();
  expect(payload.items).toEqual([
    { id: expect.any(String), title: 'Orange starter article' },
  ]);
  await expectArticles(response, scaffold, payload.items[0]);
});

test('browser renders PostgreSQL changes through the generated full stack', async ({ page, runtime }) => {
  const scaffold = await runtime.scaffold('full');
  const database = await runtime.startPostgres();
  const backend = await runtime.startBackend(scaffold, database.url);
  const view = await runtime.startView(scaffold, backend);

  const fetched = page.waitForResponse((response) => response.url() === new URL('/api/articles', view).href);
  await page.goto(view);
  await expect(page.getByRole('heading', { name: 'Articles' })).toBeVisible();
  await expectArticles(await fetched, scaffold, {
    id: 'db-introduction',
    title: 'Orange PostgreSQL article',
  });
  await expect(page.getByRole('listitem').filter({ hasText: 'Orange PostgreSQL article' })).toBeVisible();

  await database.execute("UPDATE articles SET title = 'Orange PostgreSQL updated article' WHERE id = 'db-introduction'");
  const reloaded = page.waitForResponse((response) => response.url() === new URL('/api/articles', view).href);
  await page.reload();
  await expectArticles(await reloaded, scaffold, {
    id: 'db-introduction',
    title: 'Orange PostgreSQL updated article',
  });
  await expect(page.getByRole('listitem').filter({ hasText: 'Orange PostgreSQL updated article' })).toBeVisible();
});
