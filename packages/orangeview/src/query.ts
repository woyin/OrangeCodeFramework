import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import type { QueryClient, QueryKey } from '@tanstack/vue-query';
import { OperationError } from './operation.ts';
import type { Operation } from './operation.ts';

/** Adapts a read operation to the application's TanStack Query cache and cancellation. */
export function operationQueryOptions<Input, Output, const Key extends QueryKey>(
  operation: Operation<Input, Output>,
  input: Input,
  queryKey: Key,
) {
  return queryOptions({
    queryKey,
    retry: false,
    queryFn: ({ signal }) => operation(input, { signal }),
  });
}

/** Invalidates keys selected by the application from its manifest-derived operation metadata. */
export async function invalidateOperationQueries(client: QueryClient, keys: readonly QueryKey[]): Promise<void> {
  await Promise.all(keys.map((queryKey) => client.invalidateQueries({ queryKey })));
}

/** Options for {@link useQueryOperation}; the query function and its signal stay owned by the adapter. */
export interface QueryOperationOptions {
  /** Defaults to `[operation.metadata.id, input]`. */
  queryKey?: QueryKey;
  /** Defaults to `false` so a failed read never retries silently. */
  retry?: boolean | number;
  /** A getter keeps the switch reactive inside the query observer. */
  enabled?: boolean | (() => boolean);
  staleTime?: number;
}

/**
 * Reads a server operation through the single TanStack Query cache.
 * The cache key carries the operation ID and the input, and the query signal reaches the operation.
 */
export function useQueryOperation<Input, Output>(
  operation: Operation<Input, Output>,
  input: Input,
  options: QueryOperationOptions = {},
) {
  return useQuery<Output, OperationError>({
    queryKey: options.queryKey ?? [operation.metadata.id, input],
    retry: options.retry ?? false,
    enabled: options.enabled,
    staleTime: options.staleTime,
    queryFn: ({ signal }) => operation(input, { signal }),
  });
}

/** Options for {@link useMutationOperation}. */
export interface MutationOperationOptions<Input, Output> {
  /** Allows overlapping writes. Writes are single-flight by default. */
  allowConcurrent?: boolean;
  /** Runs after declared invalidations finish. */
  onSuccess?: (data: Output, input: Input) => void | Promise<void>;
  onError?: (error: OperationError, input: Input) => void | Promise<void>;
}

/** Removes the optional stack qualifier from a declared invalidation target. */
function invalidationKey(target: string): string {
  return target.replace(/^(?:view|serve):/u, '');
}

/**
 * Writes through a server operation.
 * Concurrent calls are rejected unless the caller allows them, no retry is attempted,
 * and the operation's declared invalidation targets are refreshed on success.
 */
export function useMutationOperation<Input, Output>(
  operation: Operation<Input, Output>,
  options: MutationOperationOptions<Input, Output> = {},
) {
  const client = useQueryClient();
  let active = false;
  return useMutation<Output, OperationError, Input>({
    retry: false,
    mutationFn: async (input: Input) => {
      if (active && options.allowConcurrent !== true) {
        throw new OperationError('domain', 'OPERATION_IN_PROGRESS');
      }
      active = true;
      try {
        return await operation(input);
      } finally {
        active = false;
      }
    },
    async onSuccess(data: Output, input: Input) {
      for (const target of operation.metadata.invalidates ?? []) {
        await client.invalidateQueries({ queryKey: [invalidationKey(target)] });
      }
      await options.onSuccess?.(data, input);
    },
    async onError(error: OperationError, input: Input) {
      await options.onError?.(error, input);
    },
  });
}
