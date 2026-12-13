import type { ZodType } from 'zod';

const messages = Object.freeze({
  auth: 'Authentication or authorization required',
  cancel: 'Operation cancelled',
  domain: 'Operation could not be completed',
  network: 'Network request failed',
  unknown: 'Operation failed',
  validation: 'Operation data is invalid',
});

export type OperationErrorCategory = keyof typeof messages;

/** Public error with a stable code and a correlation ID suitable for user interfaces. */
export class OperationError extends Error {
  readonly category: OperationErrorCategory;
  readonly code: string;
  readonly requestId: string | undefined;

  constructor(category: OperationErrorCategory, code: string, requestId?: string) {
    super(messages[category]);
    this.name = 'OperationError';
    this.category = category;
    this.code = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u.test(code) ? code : 'OPERATION_FAILED';
    this.requestId = requestId && /^[A-Za-z0-9_-]{1,128}$/u.test(requestId) ? requestId : undefined;
  }
}

export interface OperationContext {
  readonly signal: AbortSignal;
}

/** Side effect an operation declares for static indexing and cache policy. */
export type OperationEffect = 'read' | 'write' | 'external' | 'none';

/** Static operation facts that manifests, query keys and invalidations can rely on. */
export interface OperationMetadata {
  readonly id: string;
  readonly httpOperationId?: string;
  readonly effects?: readonly OperationEffect[];
  readonly invalidates?: readonly string[];
}

export interface Operation<Input, Output> {
  (input: Input, context?: OperationContext): Promise<Output>;
  readonly metadata: OperationMetadata;
}

interface OperationDefinition<RawInput, Input, Result, Output> {
  id: string;
  httpOperationId?: string;
  effects?: readonly OperationEffect[];
  invalidates?: readonly string[];
  input: ZodType<Input, RawInput>;
  output: ZodType<Output, Result>;
  execute(input: Input, context: OperationContext): Result | Promise<Result>;
}

type MutableMetadata = { -readonly [Key in keyof OperationMetadata]: OperationMetadata[Key] };

const identifier = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/u;
const invalidationTarget = /^(?:(?:view|serve):)?[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/u;
const effectNames = new Set<string>(['read', 'write', 'external', 'none']);

function metadataEffects(effects: readonly OperationEffect[]): readonly OperationEffect[] {
  if (effects.length === 0) throw new TypeError('Operation effects must not be empty');
  if (!effects.every((effect) => effectNames.has(effect))) throw new TypeError('Invalid operation effect');
  if (effects.includes('none') && effects.length > 1) throw new TypeError('Operation effect none is exclusive');
  if (new Set(effects).size !== effects.length) throw new TypeError('Duplicate operation effect');
  return Object.freeze([...effects]);
}

function metadataInvalidations(invalidates: readonly string[]): readonly string[] | undefined {
  if (invalidates.length === 0) return undefined;
  if (!invalidates.every((target) => invalidationTarget.test(target))) {
    throw new TypeError('Invalid operation invalidation target');
  }
  if (new Set(invalidates).size !== invalidates.length) throw new TypeError('Duplicate operation invalidation target');
  return Object.freeze([...invalidates]);
}

function operationMetadata(definition: {
  id: string;
  httpOperationId?: string;
  effects?: readonly OperationEffect[];
  invalidates?: readonly string[];
}): OperationMetadata {
  const metadata: MutableMetadata = { id: definition.id };
  if (definition.httpOperationId !== undefined) {
    if (definition.httpOperationId.length === 0) throw new TypeError('Invalid HTTP operation ID');
    metadata.httpOperationId = definition.httpOperationId;
  }
  if (definition.effects !== undefined) metadata.effects = metadataEffects(definition.effects);
  const invalidates = definition.invalidates === undefined
    ? undefined : metadataInvalidations(definition.invalidates);
  if (invalidates) metadata.invalidates = invalidates;
  return Object.freeze(metadata);
}

/** Creates a stateless operation that validates both application input and results. */
export function defineOperation<RawInput, Input, Result, Output>(
  definition: OperationDefinition<RawInput, Input, Result, Output>,
): Operation<RawInput, Output> {
  const { id, input, output, execute } = definition;
  if (!identifier.test(id)) throw new TypeError('Invalid operation ID');
  const metadata = operationMetadata(definition);

  const operation = async (raw: RawInput, context?: OperationContext): Promise<Output> => {
    const signal = context?.signal ?? new AbortController().signal;
    try {
      signal.throwIfAborted();
      const parsed = await input.safeParseAsync(raw);
      signal.throwIfAborted();
      if (!parsed.success) throw new OperationError('validation', 'INVALID_INPUT');
      const result = await execute(parsed.data, { signal });
      signal.throwIfAborted();
      const validated = await output.safeParseAsync(result);
      signal.throwIfAborted();
      if (!validated.success) throw new OperationError('validation', 'INVALID_OUTPUT');
      return validated.data;
    } catch (error) {
      if (signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
        throw new OperationError('cancel', 'OPERATION_CANCELLED');
      }
      if (error instanceof OperationError) throw error;
      throw new OperationError('unknown', 'OPERATION_FAILED');
    }
  };

  return Object.freeze(Object.assign(operation, { metadata }));
}
