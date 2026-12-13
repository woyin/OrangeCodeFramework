import { createApp, effectScope } from 'vue';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  defineOperation, operationQueryOptions, useMutationOperation, useQueryOperation,
} from '../src/index.ts';

function harness(client = new QueryClient()) {
  const app = createApp({});
  app.use(VueQueryPlugin, { queryClient: client });
  const scope = effectScope();
  return {
    client,
    run<T>(setup: () => T): T {
      const value = app.runWithContext(() => scope.run(setup));
      if (value === undefined) throw new TypeError('The composable returned no value');
      return value;
    },
    close() {
      scope.stop();
      client.clear();
    },
  };
}

function reader(execute: (input: string) => string) {
  return defineOperation({ id: 'articles.find', input: z.string(), output: z.string(), execute });
}

describe('useQueryOperation', () => {
  it('reads through the shared cache with the operation key and cancellation signal', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: 2, retryDelay: 0 } } });
    const signals: AbortSignal[] = [];
    const app = harness(client);
    try {
      const find = defineOperation({
        id: 'articles.find',
        input: z.string(),
        output: z.string(),
        execute: (input, { signal }) => {
          signals.push(signal);
          return input.toUpperCase();
        },
      });
      const query = app.run(() => useQueryOperation(find, 'one'));
      await vi.waitFor(() => expect(query.data.value).toBe('ONE'));
      expect(client.getQueryData(['articles.find', 'one'])).toBe('ONE');
      expect(signals).toHaveLength(1);
      expect(signals[0]).toBeInstanceOf(AbortSignal);
    } finally {
      app.close();
    }
  });

  it('accepts a custom key, an explicit retry count and a reactive switch', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
    let attempts = 0;
    const app = harness(client);
    try {
      const find = reader(() => {
        attempts += 1;
        if (attempts < 2) throw new Error('unavailable');
        return 'ready';
      });
      const query = app.run(() => useQueryOperation(find, 'one', {
        queryKey: ['custom', 'one'], retry: 1, staleTime: 5_000, enabled: () => true,
      }));
      await vi.waitFor(() => expect(query.data.value).toBe('ready'));
      expect(attempts).toBe(2);
      expect(client.getQueryData(['custom', 'one'])).toBe('ready');
    } finally {
      app.close();
    }
  });

  it('does not read at all while the caller disables the query', async () => {
    const execute = vi.fn(() => 'ready');
    const app = harness();
    try {
      const query = app.run(() => useQueryOperation(reader(execute), 'one', { enabled: false }));
      expect(query.isPending.value).toBe(true);
      expect(execute).not.toHaveBeenCalled();
    } finally {
      app.close();
    }
  });

  it('keeps retries off by default even when the application enables them', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: 1, retryDelay: 0 } } });
    const execute = vi.fn(() => {
      throw new Error('unavailable');
    });
    const app = harness(client);
    try {
      const query = app.run(() => useQueryOperation(reader(execute), 'one'));
      await vi.waitFor(() => expect(query.isError.value).toBe(true));
      expect(execute).toHaveBeenCalledTimes(1);
      expect(query.error.value).toMatchObject({ category: 'unknown', code: 'OPERATION_FAILED' });
    } finally {
      app.close();
    }
  });
});

describe('useMutationOperation', () => {
  it('keeps writes single-flight by default', async () => {
    const work = Promise.withResolvers<string>();
    const started = Promise.withResolvers<void>();
    let calls = 0;
    const app = harness();
    try {
      const create = defineOperation({
        id: 'articles.create',
        input: z.string(),
        output: z.string(),
        execute: (input) => {
          calls += 1;
          if (calls > 1) return input;
          started.resolve();
          return work.promise;
        },
      });
      const mutation = app.run(() => useMutationOperation(create));
      const first = mutation.mutateAsync('one');
      await started.promise;
      await expect(mutation.mutateAsync('two')).rejects.toMatchObject({
        category: 'domain', code: 'OPERATION_IN_PROGRESS',
      });
      work.resolve('created one');
      await expect(first).resolves.toBe('created one');
      await expect(mutation.mutateAsync('three')).resolves.toBe('three');
      expect(calls).toBe(2);
    } finally {
      app.close();
    }
  });

  it('allows overlapping writes when the caller opts in', async () => {
    const pending: Array<PromiseWithResolvers<string>> = [];
    const app = harness();
    try {
      const create = defineOperation({
        id: 'articles.create',
        input: z.string(),
        output: z.string(),
        execute: () => {
          const entry = Promise.withResolvers<string>();
          pending.push(entry);
          return entry.promise;
        },
      });
      const mutation = app.run(() => useMutationOperation(create, { allowConcurrent: true }));
      const first = mutation.mutateAsync('one');
      const second = mutation.mutateAsync('two');
      await vi.waitFor(() => expect(pending).toHaveLength(2));
      pending[0]?.resolve('created one');
      pending[1]?.resolve('created two');
      await expect(first).resolves.toBe('created one');
      await expect(second).resolves.toBe('created two');
    } finally {
      app.close();
    }
  });

  it('invalidates declared operations and reports success once', async () => {
    const client = new QueryClient();
    const app = harness(client);
    try {
      const list = defineOperation({ id: 'articles.list', input: z.undefined(), output: z.string(), execute: () => 'list' });
      const create = defineOperation({
        id: 'articles.create',
        invalidates: ['view:articles.list', 'serve:articles.list'],
        input: z.string(),
        output: z.string(),
        execute: (input) => input,
      });
      await client.fetchQuery(operationQueryOptions(list, undefined, ['articles.list', undefined]));
      await client.fetchQuery(operationQueryOptions(list, undefined, ['other', 'key']));
      const onSuccess = vi.fn();
      const mutation = app.run(() => useMutationOperation(create, { onSuccess }));
      await expect(mutation.mutateAsync('created')).resolves.toBe('created');
      await vi.waitFor(() => expect(onSuccess).toHaveBeenCalledWith('created', 'created'));
      expect(client.getQueryState(['articles.list', undefined])?.isInvalidated).toBe(true);
      expect(client.getQueryState(['other', 'key'])?.isInvalidated).toBe(false);
    } finally {
      app.close();
    }
  });

  it('reports failures without retrying and releases the write lock', async () => {
    const client = new QueryClient({ defaultOptions: { mutations: { retry: 1, retryDelay: 0 } } });
    let attempts = 0;
    const app = harness(client);
    try {
      const create = defineOperation({
        id: 'articles.create',
        input: z.string(),
        output: z.string(),
        execute: () => {
          attempts += 1;
          throw new Error('private upstream value');
        },
      });
      const onError = vi.fn();
      const mutation = app.run(() => useMutationOperation(create, { onError }));
      await expect(mutation.mutateAsync('one')).rejects.toMatchObject({ code: 'OPERATION_FAILED' });
      expect(attempts).toBe(1);
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'OPERATION_FAILED' }), 'one');
      await expect(mutation.mutateAsync('two')).rejects.toMatchObject({ code: 'OPERATION_FAILED' });
      expect(attempts).toBe(2);
    } finally {
      app.close();
    }
  });

  it('requires an installed query client context', () => {
    const scope = effectScope();
    expect(() => scope.run(() => useMutationOperation(reader(() => 'ready'))))
      .toThrow(/injection context|queryClient/u);
    scope.stop();
  });
});
