import { effectScope } from 'vue';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineOperation, OperationError, useOperation } from '../src/index.ts';

function operation(execute: (input: number, context: { signal: AbortSignal }) => number | Promise<number>) {
  return defineOperation({
    id: 'articles.list',
    input: z.string().transform(Number),
    output: z.number().nonnegative(),
    execute,
  });
}

describe('validated operations', () => {
  it('parses transformed input and output, and exposes immutable metadata', async () => {
    const transform = defineOperation({
      id: 'articles.read',
      input: z.string().transform(Number),
      output: z.number().transform(String),
      execute: (input) => input + 1,
    });
    await expect(transform('5')).resolves.toBe('6');
    expect(transform.metadata).toEqual({ id: 'articles.read' });
    expect(Object.isFrozen(transform.metadata)).toBe(true);
    expect(() => defineOperation({ ...transform, id: 'bad ID', input: z.string(), output: z.string(), execute: String })).toThrow();
  });

  it('rejects invalid input without executing and reports invalid output safely', async () => {
    const execute = vi.fn(() => -1);
    const run = defineOperation({ id: 'articles.read', input: z.string().min(2), output: z.number().nonnegative(), execute });
    await expect(run('x')).rejects.toMatchObject({ category: 'validation', code: 'INVALID_INPUT' });
    expect(execute).not.toHaveBeenCalled();
    await expect(run('xx')).rejects.toMatchObject({ category: 'validation', code: 'INVALID_OUTPUT' });
  });

  it('preserves safe failures and removes raw upstream exception details', async () => {
    const known = new OperationError('auth', 'AUTH_REQUIRED', 'request-1');
    await expect(operation(() => { throw known; })('1')).rejects.toBe(known);
    await expect(operation(() => { throw new Error('private upstream value'); })('1'))
      .rejects.toMatchObject({ category: 'unknown', code: 'OPERATION_FAILED', message: 'Operation failed' });
    expect(new OperationError('network', 'BAD CODE', 'bad request')).toMatchObject({ code: 'OPERATION_FAILED', requestId: undefined });
  });

  it('propagates abort before work and after a late execution result', async () => {
    const before = new AbortController();
    before.abort('private reason');
    const execute = vi.fn(() => 1);
    await expect(operation(execute)('1', { signal: before.signal })).rejects.toMatchObject({ category: 'cancel' });
    expect(execute).not.toHaveBeenCalled();
    const during = new AbortController();
    const work = Promise.withResolvers<number>();
    const started = Promise.withResolvers<void>();
    const pending = operation((_, ctx) => {
      expect(ctx.signal).toBe(during.signal);
      started.resolve();
      return work.promise;
    })('1', { signal: during.signal });
    await started.promise;
    during.abort();
    work.resolve(1);
    await expect(pending).rejects.toMatchObject({ category: 'cancel' });
  });
});

describe('operation state', () => {
  it('keeps the latest read when an earlier request settles last', async () => {
    const old = Promise.withResolvers<number>();
    const started = Promise.withResolvers<void>();
    const run = useOperation(operation((input) => {
      if (input === 1) {
        started.resolve();
        return old.promise;
      }
      return input;
    }), { kind: 'read' });
    expect(run.state.value.status).toBe('idle');
    const first = run.execute('1');
    const cancelled = expect(first).rejects.toMatchObject({ category: 'cancel' });
    await started.promise;
    expect(run.state.value.status).toBe('pending');
    await expect(run.execute('2')).resolves.toBe(2);
    old.resolve(1);
    await cancelled;
    expect(run.state.value).toEqual({ status: 'success', data: 2 });
    run.reset();
    expect(run.state.value.status).toBe('idle');
  });

  it('keeps a write locked until the underlying work settles after cancellation', async () => {
    const work = Promise.withResolvers<number>();
    const started = Promise.withResolvers<void>();
    const execute = vi.fn(() => {
      started.resolve();
      return work.promise;
    });
    const run = useOperation(operation(execute), { kind: 'write', abortOnDispose: true });
    const pending = run.execute('1');
    const cancelled = expect(pending).rejects.toMatchObject({ category: 'cancel' });
    await started.promise;
    run.cancel();
    expect(run.state.value.status).toBe('cancelled');
    await expect(run.execute('2')).rejects.toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
    expect(execute).toHaveBeenCalledTimes(1);
    work.resolve(1);
    await cancelled;
    await expect(run.execute('2')).resolves.toBe(1);
  });

  it('normalizes a failure in state and aborts eligible work when the Vue scope stops', async () => {
    const failed = useOperation(operation(() => { throw new Error('private'); }), { kind: 'read' });
    await expect(failed.execute('1')).rejects.toMatchObject({ code: 'OPERATION_FAILED' });
    expect(failed.state.value.status).toBe('error');
    const scope = effectScope();
    const work = Promise.withResolvers<number>();
    const started = Promise.withResolvers<AbortSignal>();
    const run = scope.run(() => useOperation(operation((_, { signal }) => {
      started.resolve(signal);
      return work.promise;
    }), { kind: 'read' }))!;
    const pending = run.execute('1');
    const cancelled = expect(pending).rejects.toMatchObject({ category: 'cancel' });
    const signal = await started.promise;
    scope.stop();
    expect(signal.aborted).toBe(true);
    work.resolve(1);
    await cancelled;
    expect(run.state.value.status).toBe('cancelled');
  });
});

it('treats an already-fulfilled callback as cancelled before publishing its result', async () => {
  const callback = Object.assign(async () => 1, { metadata: { id: 'articles.read' } });
  const run = useOperation(callback, { kind: 'read' });
  const pending = run.execute(undefined);
  run.reset();
  await expect(pending).rejects.toMatchObject({ category: 'cancel' });
  expect(run.state.value.status).toBe('idle');
});

it('preserves non-aborting writes on scope disposal', async () => {
  const scope = effectScope();
  const started = Promise.withResolvers<AbortSignal>();
  const work = Promise.withResolvers<number>();
  const run = scope.run(() => useOperation(operation((_, { signal }) => {
    started.resolve(signal);
    return work.promise;
  }), { kind: 'write', abortOnDispose: false }))!;
  const pending = run.execute('2');
  const signal = await started.promise;
  scope.stop();
  expect(signal.aborted).toBe(false);
  work.resolve(2);
  await expect(pending).resolves.toBe(2);
});

it('maps an upstream AbortError without publishing an error state', async () => {
  const run = useOperation(operation(() => { throw new DOMException('upstream cancelled', 'AbortError'); }), { kind: 'read' });
  await expect(run.execute('1')).rejects.toMatchObject({ category: 'cancel' });
  expect(run.state.value.status).toBe('cancelled');
});

describe('operation metadata', () => {
  it('records declared HTTP facts and freezes them', async () => {
    const create = defineOperation({
      id: 'articles.create',
      httpOperationId: 'createArticle',
      effects: ['write'],
      invalidates: ['view:articles.list'],
      input: z.object({ title: z.string() }),
      output: z.object({ id: z.string() }),
      execute: () => ({ id: '1' }),
    });
    expect(create.metadata).toEqual({
      id: 'articles.create', httpOperationId: 'createArticle', effects: ['write'], invalidates: ['view:articles.list'],
    });
    expect(Object.isFrozen(create.metadata)).toBe(true);
    expect(Object.isFrozen(create.metadata.effects)).toBe(true);
    expect(Object.isFrozen(create.metadata.invalidates)).toBe(true);
    await expect(create({ title: 'First' })).resolves.toEqual({ id: '1' });
  });

  it('omits absent metadata so existing callers keep the same shape', () => {
    const read = defineOperation({ id: 'articles.list', input: z.undefined(), output: z.number(), execute: () => 1 });
    expect(read.metadata).toEqual({ id: 'articles.list' });
    expect(Object.keys(read.metadata)).toEqual(['id']);
    const ping = defineOperation({
      id: 'articles.ping', effects: ['none'], invalidates: [], input: z.undefined(), output: z.number(), execute: () => 1,
    });
    expect(ping.metadata).toEqual({ id: 'articles.ping', effects: ['none'] });
  });

  it('rejects contradictory or unsupported declared metadata', () => {
    const base = { id: 'articles.write', input: z.undefined(), output: z.number(), execute: () => 1 };
    const cases: Array<[unknown, RegExp]> = [
      [{ ...base, effects: [] }, /Operation effects must not be empty/u],
      [{ ...base, effects: ['delete'] }, /Invalid operation effect/u],
      [{ ...base, effects: ['none', 'read'] }, /Operation effect none is exclusive/u],
      [{ ...base, effects: ['read', 'read'] }, /Duplicate operation effect/u],
      [{ ...base, invalidates: ['View:Articles'] }, /Invalid operation invalidation target/u],
      [{ ...base, invalidates: ['articles.list', 'articles.list'] }, /Duplicate operation invalidation target/u],
      [{ ...base, httpOperationId: '' }, /Invalid HTTP operation ID/u],
    ];
    for (const [definition, message] of cases) {
      expect(() => defineOperation(definition as never)).toThrow(message);
    }
  });
});
