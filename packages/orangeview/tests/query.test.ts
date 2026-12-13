import { QueryClient } from '@tanstack/vue-query';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineOperation, invalidateOperationQueries, operationQueryOptions } from '../src/index.ts';

it('uses the application QueryClient cache and invalidates only the supplied keys', async () => {
  const client = new QueryClient();
  const execute = vi.fn((input: string) => input.toUpperCase());
  const run = defineOperation({ id: 'articles.find', input: z.string(), output: z.string(), execute });
  const query = operationQueryOptions(run, 'one', ['articles', 'one']);
  const unrelated = operationQueryOptions(run, 'two', ['other', 'two']);
  await expect(client.fetchQuery(query)).resolves.toBe('ONE');
  await client.fetchQuery(unrelated);
  expect(client.getQueryData(query.queryKey)).toBe('ONE');
  await invalidateOperationQueries(client, [['articles']]);
  expect(client.getQueryState(query.queryKey)?.isInvalidated).toBe(true);
  expect(client.getQueryState(unrelated.queryKey)?.isInvalidated).toBe(false);
  expect(execute).toHaveBeenCalledTimes(2);
  client.clear();
});

it('forwards native query cancellation to the operation', async () => {
  const client = new QueryClient();
  const work = Promise.withResolvers<string>();
  const started = Promise.withResolvers<AbortSignal>();
  const operation = defineOperation({
    id: 'articles.find',
    input: z.string(),
    output: z.string(),
    execute: (_, { signal }) => { started.resolve(signal); return work.promise; },
  });
  const query = operationQueryOptions(operation, 'one', ['articles', 'one']);
  const run = client.fetchQuery(query);
  const cancelled = expect(run).rejects.toThrow();
  const signal = await started.promise;
  await client.cancelQueries({ queryKey: query.queryKey });
  expect(signal.aborted).toBe(true);
  work.resolve('ignored');
  await cancelled;
  expect(client.getQueryData(query.queryKey)).toBeUndefined();
  client.clear();
});

it('leaves query retries opt-in even when the application defaults enable them', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: 1, retryDelay: 0 } } });
  const execute = vi.fn(() => { throw new Error('unavailable'); });
  const run = defineOperation({ id: 'articles.find', input: z.string(), output: z.string(), execute });
  const query = operationQueryOptions(run, 'one', ['articles', 'one']);
  await expect(client.fetchQuery(query)).rejects.toMatchObject({ code: 'OPERATION_FAILED' });
  expect(execute).toHaveBeenCalledTimes(1);
  client.clear();
});
