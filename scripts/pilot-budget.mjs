import { performance } from 'node:perf_hooks';

export class PilotLimitError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function count(value, label, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) throw new TypeError(`Invalid ${label}`);
  return value;
}

// The adapter must bound the complete request including tools, cached input and reasoning.
// A provider without a verified input bound and enforceable output cap cannot use request().
export async function runPilotBudgeted(limits, drive) {
  const maxWallMs = count(limits.wallSeconds * 1000, 'wall time', 1);
  const tokenCeiling = count(limits.tokenCeiling, 'token ceiling', 1);
  const toolCallCeiling = count(limits.toolCallCeiling, 'tool ceiling', 1);
  const clockStart = performance.now();
  const controller = new AbortController();
  const signal = controller.signal;
  const elapsed = () => performance.now() - clockStart;
  let inputTokens = 0;
  let outputTokens = 0;
  let toolCalls = 0;
  let requestActive = false;
  let timer;

  function stop(status, message) {
    controller.abort(new PilotLimitError(status, message));
    throw signal.reason;
  }

  function checkTime() {
    signal.throwIfAborted();
    if (elapsed() >= maxWallMs) stop('timeout', 'Pilot wall limit reached');
  }

  const gate = {
    signal,
    async request(bounds, send) {
      checkTime();
      if (requestActive) throw new Error('Only one model request may be in flight per pilot run');
      const maxInput = count(bounds.maxInputTokens, 'model input token bound');
      const maxOutput = count(bounds.maxOutputTokens, 'model output token bound', 1);
      const remaining = tokenCeiling - inputTokens - outputTokens;
      if (maxInput >= remaining) stop('budget_exhausted', 'Pilot token budget cannot admit another request');
      const maxOutputTokens = Math.min(maxOutput, remaining - maxInput);
      requestActive = true;
      try {
        const receipt = await send({ maxOutputTokens, signal });
        checkTime();
        inputTokens += count(receipt?.inputTokens, 'actual model input tokens');
        outputTokens += count(receipt?.outputTokens, 'actual model output tokens');
        if (receipt.inputTokens > maxInput || receipt.outputTokens > maxOutputTokens) {
          stop('budget_exhausted', 'Provider exceeded its verified request bound');
        }
        return receipt.value;
      } catch (error) {
        controller.abort(error);
        throw error;
      } finally {
        requestActive = false;
      }
    },
    async tool(execute) {
      checkTime();
      if (toolCalls === toolCallCeiling) stop('budget_exhausted', 'Pilot tool call limit reached');
      toolCalls++;
      return execute(signal);
    },
  };

  const deadline = new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    timer = setTimeout(() => controller.abort(new PilotLimitError('timeout', 'Pilot wall limit reached')), maxWallMs);
  });
  try {
    const value = await Promise.race([Promise.resolve().then(() => drive(gate)), deadline]);
    checkTime();
    if (requestActive) throw new Error('Pilot driver returned before its model request settled');
    return { status: 'completed', value, inputTokens, outputTokens, toolCalls, wallMs: Math.round(elapsed()) };
  } catch (error) {
    if (!(error instanceof PilotLimitError)) throw error;
    return { status: error.status, reason: error.message, inputTokens, outputTokens, toolCalls, wallMs: Math.round(elapsed()) };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
