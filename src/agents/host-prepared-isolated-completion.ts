import { answerTokenBudgetPolicy } from "@openclaw/ai/internal/openai";
import type {
  AgentHarnessIsolatedCompletionParamsV2,
  AgentHarnessIsolatedCompletionResult,
} from "./harness/types.js";
import { completeWithPreparedSimpleCompletionModel } from "./simple-completion-execution.js";

/** Executes one zero-tool completion using the exact host-prepared model and credential. */
export async function runHostPreparedIsolatedCompletion(
  params: AgentHarnessIsolatedCompletionParamsV2,
): Promise<AgentHarnessIsolatedCompletionResult> {
  if (params.authorization.owner !== "host") {
    throw new Error("Isolated completion requires host-prepared authorization.");
  }
  params.assertCurrent?.();
  const { timeoutMs } = params;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 0xffff_ffff) {
    throw new RangeError("Isolated completion timeout must be an unsigned 32-bit integer.");
  }
  const timeout = new AbortController();
  const signal = params.abortSignal
    ? AbortSignal.any([params.abortSignal, timeout.signal])
    : timeout.signal;
  const timer = setTimeout(() => {
    timeout.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
  }, timeoutMs).unref();
  const requestStartedAt = params.onRequestComplete ? performance.now() : undefined;
  const options = {
    maxTokens: params.streamParams?.maxTokens,
    temperature: params.streamParams?.temperature,
    reasoning: params.thinkLevel,
    responseFormat: params.outputSchema,
    // Title callers must select strict parsing before transport recovery loses tag provenance.
    strictReasoningTags: params.outputTextPolicy === "strict-visible",
    signal,
  };
  // Only a private answer budget may gain thinking room in the transport, never a caller ceiling.
  answerTokenBudgetPolicy.copy(params.streamParams, options);
  try {
    const assistant = await completeWithPreparedSimpleCompletionModel({
      assertCurrent: params.assertCurrent,
      model: params.authorization.model,
      auth: params.authorization.auth,
      cfg: params.config,
      context: {
        systemPrompt: params.systemPrompt,
        messages: [{ role: "user", content: params.prompt, timestamp: Date.now() }],
        tools: [],
      },
      options,
    });
    params.onResult?.({ assistant });
    signal.throwIfAborted();
    params.assertCurrent?.();
    return { assistant };
  } finally {
    clearTimeout(timer);
    if (requestStartedAt !== undefined) {
      params.onRequestComplete?.(performance.now() - requestStartedAt);
    }
  }
}
