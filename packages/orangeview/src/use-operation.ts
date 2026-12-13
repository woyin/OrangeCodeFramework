import { getCurrentScope, onScopeDispose, shallowReadonly, shallowRef } from 'vue';
import { OperationError } from './operation.ts';
import type { Operation } from './operation.ts';

export type OperationState<Output> =
  | { readonly status: 'idle' }
  | { readonly status: 'pending' }
  | { readonly status: 'cancelled' }
  | { readonly status: 'success'; readonly data: Output }
  | { readonly status: 'error'; readonly error: OperationError };

type OperationOptions = {
  concurrency?: 'latest' | 'single-flight';
} & (
  | { kind: 'read'; abortOnDispose?: boolean }
  | { kind: 'write'; abortOnDispose: boolean }
);

/** Keeps operation state in the current caller's Vue scope. */
export function useOperation<Input, Output>(operation: Operation<Input, Output>, options: OperationOptions) {
  const state = shallowRef<OperationState<Output>>({ status: 'idle' });
  const concurrency = options.concurrency ?? (options.kind === 'read' ? 'latest' : 'single-flight');
  let active: AbortController | undefined;

  const cancel = () => {
    if (!active || active.signal.aborted) return;
    const request = active;
    state.value = { status: 'cancelled' };
    request.abort();
  };

  const reset = () => {
    const request = active;
    state.value = { status: 'idle' };
    request?.abort();
  };

  const execute = async (input: Input): Promise<Output> => {
    if (active && concurrency === 'single-flight') {
      throw new OperationError('domain', 'OPERATION_IN_PROGRESS');
    }
    const request = new AbortController();
    const previous = active;
    active = request;
    state.value = { status: 'pending' };
    previous?.abort();
    try {
      const data = await operation(input, { signal: request.signal });
      if (request.signal.aborted) throw new OperationError('cancel', 'OPERATION_CANCELLED');
      if (active === request) state.value = { status: 'success', data };
      return data;
    } catch (failure) {
      const error = request.signal.aborted
        ? new OperationError('cancel', 'OPERATION_CANCELLED')
        : failure instanceof OperationError ? failure : new OperationError('unknown', 'OPERATION_FAILED');
      if (active === request && !request.signal.aborted) {
        state.value = error.category === 'cancel' ? { status: 'cancelled' } : { status: 'error', error };
      }
      throw error;
    } finally {
      if (active === request) active = undefined;
    }
  };

  if (getCurrentScope() && (options.abortOnDispose ?? options.kind === 'read')) {
    onScopeDispose(cancel);
  }
  return { state: shallowReadonly(state), execute, cancel, reset };
}
