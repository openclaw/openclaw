import { scheduleAbsoluteDeadline } from "../utils/absolute-deadline.js";
import type {
  AgentHarnessIsolatedCompletionParamsV2,
  AgentHarnessIsolatedCompletionResult,
} from "./harness/types.js";
import { completeWithPreparedSimpleCompletionModel } from "./simple-completion-execution.js";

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
  const cancelDeadline = scheduleAbsoluteDeadline(
    performance.now() + Math.max(1, timeoutMs),
    () => {
      timeout.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    },
    () => performance.now(),
    { unref: true },
  );
  const requestStartedAt = params.onRequestComplete ? performance.now() : undefined;
  try {
    const assistant = await completeWithPreparedSimpleCompletionModel({
      assertCurrent: params.assertCurrent,
      model: params.authorization.model,
      auth: params.authorization.auth,
      cfg: params.config,
      agentId: params.agentId,
      purpose: params.purpose,
      context: {
        systemPrompt: params.systemPrompt,
        messages: [{ role: "user", content: params.prompt, timestamp: Date.now() }],
        tools: [],
      },
      options: {
        maxTokens: params.streamParams?.maxTokens,
        temperature: params.streamParams?.temperature,
        reasoning: params.thinkLevel,
        responseFormat: params.outputSchema,
        strictReasoningTags: params.outputTextPolicy === "strict-visible",
        signal,
      },
    });
    params.onResult?.({ assistant });
    signal.throwIfAborted();
    params.assertCurrent?.();
    return { assistant };
  } finally {
    cancelDeadline();
    if (requestStartedAt !== undefined) {
      params.onRequestComplete?.(performance.now() - requestStartedAt);
    }
  }
}
