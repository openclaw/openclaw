import { performance } from "node:perf_hooks";
import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import { FailoverError, isFailoverError } from "../../agents/failover/error.js";
import { IsolatedCompletionError } from "../../agents/isolated-completion-error.js";
import type { IsolatedCompletionResult } from "../../agents/isolated-completion.js";
import { recordModelFallbackStop } from "../../agents/model-fallback-stop.js";
import { resolveConfiguredModelFallbacks } from "../../agents/model-selection-resolve.js";
import { buildThinkingCatalog } from "../../agents/model-thinking-default-core.js";
import { resolveEffectiveAgentRuntime } from "../../agents/thinking-runtime.js";
import { resolveThinkingProfile } from "../../auto-reply/thinking.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { boundedJsonUtf8Bytes } from "../../infra/json-utf8-bytes.js";
import {
  createLlmCompleteError as completionError,
  createLlmCompletionAbortedError,
  createLlmOperatorAuthorizationError,
  isLlmOperatorAuthorizationError,
} from "./runtime-llm-error.js";
import { isLlmRuntimeLifecycleFailure } from "./runtime-llm-lifecycle-error.js";
import type {
  LlmCompleteErrorCode,
  LlmCompleteParams,
  LlmIsolatedAgentRuntimeCompleteParams,
} from "./runtime-llm.types.js";

const MAX_TIMER_DELAY_MS = 2_147_483_647;
const ISOLATED_COMPLETION_ERRORS = new Map<unknown, readonly [LlmCompleteErrorCode, string]>([
  [
    "unsupported",
    ["LLM_ISOLATED_UNSUPPORTED", "Configured agent runtime does not support isolated completion."],
  ],
  ["runtime-unavailable", ["LLM_RUNTIME_UNAVAILABLE", "Configured agent runtime is unavailable."]],
  ["input-rejected", ["LLM_ISOLATED_INPUT_REJECTED", "Isolated completion input was rejected."]],
  [
    "output-rejected",
    ["LLM_COMPLETION_OUTPUT_REJECTED", "Isolated completion output was rejected."],
  ],
]);

const MAX_OUTPUT_SCHEMA_UTF8_BYTES = 1_024;

function selectOutputSchema(
  schema: LlmIsolatedAgentRuntimeCompleteParams["outputSchema"],
): LlmIsolatedAgentRuntimeCompleteParams["outputSchema"] {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return undefined;
  }
  return boundedJsonUtf8Bytes(schema, MAX_OUTPUT_SCHEMA_UTF8_BYTES).complete ? schema : undefined;
}

export function isIsolatedAgentRuntimeRequest(
  params: LlmCompleteParams,
): params is LlmIsolatedAgentRuntimeCompleteParams {
  return params.execution?.mode === "isolated-agent-runtime";
}

export function assertSupportedExecutionMode(params: LlmCompleteParams): void {
  const execution = (params as { execution?: unknown }).execution;
  if (execution === undefined) {
    return;
  }
  if (
    !execution ||
    typeof execution !== "object" ||
    Array.isArray(execution) ||
    (execution as { mode?: unknown }).mode !== "isolated-agent-runtime"
  ) {
    throw completionError(
      "LLM_ISOLATED_INPUT_REJECTED",
      'Plugin LLM completion execution.mode must be "isolated-agent-runtime" when execution is provided.',
    );
  }
  if (
    ("requiredAuthMode" in params && params.requiredAuthMode !== undefined) ||
    ("responseFormat" in params && params.responseFormat !== undefined)
  ) {
    throw completionError(
      "LLM_ISOLATED_INPUT_REJECTED",
      "Isolated agent-runtime completion does not support requiredAuthMode or responseFormat; use direct completion for provider controls.",
    );
  }
}

function resolveIsolatedTimeoutMs(value: number | undefined): number {
  if (value === undefined) {
    return 30_000;
  }
  const timeoutMs = asFiniteNumber(value);
  if (
    timeoutMs === undefined ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > MAX_TIMER_DELAY_MS
  ) {
    throw completionError(
      "LLM_ISOLATED_INPUT_REJECTED",
      `Isolated agent-runtime completion timeoutMs must be an integer from 1 through ${MAX_TIMER_DELAY_MS}.`,
    );
  }
  return timeoutMs;
}

function isIsolatedRateLimit(error: unknown): error is Error {
  if (error instanceof IsolatedCompletionError) {
    return error.retryableRateLimit;
  }
  return (
    error instanceof Error &&
    isFailoverError(error) &&
    error.reason === "rate_limit" &&
    !ISOLATED_COMPLETION_ERRORS.has(error.code)
  );
}

class IsolatedFallbackStop extends Error {
  constructor(cause: unknown) {
    super("Isolated completion stopped.", { cause });
    recordModelFallbackStop(this);
  }
}

export async function runIsolatedAgentRuntimeCompletion(params: {
  request: LlmIsolatedAgentRuntimeCompleteParams;
  cfg: OpenClawConfig;
  agentId: string;
  provider: string;
  model: string;
  authProfileId?: string;
  assertFallbackAllowed?: (selection: { provider: string; modelId: string }) => void;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  assertCurrent?: () => void;
}): Promise<IsolatedCompletionResult> {
  params.assertCurrent?.();
  const request = params.request;
  if (
    request.execution?.mode !== "isolated-agent-runtime" ||
    !Array.isArray(request.messages) ||
    request.messages.length !== 1 ||
    request.messages[0]?.role !== "user" ||
    typeof request.messages[0].content !== "string"
  ) {
    throw completionError(
      "LLM_ISOLATED_INPUT_REJECTED",
      "Isolated agent-runtime completion requires exactly one user message; pass system instructions through systemPrompt.",
    );
  }
  const prompt = request.messages[0].content;
  const outputSchema = selectOutputSchema(params.request.outputSchema);
  const timeoutMs = resolveIsolatedTimeoutMs(params.request.execution.timeoutMs);
  const { cfg, agentId } = params;
  const { reasoning, signal } = request;
  const assertReasoningSupported = (provider: string, model: string) => {
    if (reasoning === undefined) {
      return;
    }
    const catalog = buildThinkingCatalog({ cfg, provider, model });
    const profile = resolveThinkingProfile({
      provider,
      model,
      agentRuntime: resolveEffectiveAgentRuntime({
        cfg,
        agentId,
        provider,
        modelId: model,
      }),
      ...(catalog.length > 0 ? { catalog } : {}),
    });
    if (!profile.levels.some((level) => level.id === reasoning)) {
      throw new IsolatedCompletionError(
        "input-rejected",
        `Thinking level "${reasoning}" is not supported for ${provider}/${model}. Use one of: ${profile.levels.map((level) => level.label).join(", ")}.`,
      );
    }
  };
  if (signal?.aborted) {
    throw createLlmCompletionAbortedError();
  }
  const timeoutError = new Error(`Isolated completion timed out after ${timeoutMs}ms.`);
  try {
    assertReasoningSupported(params.provider, params.model);
    const { runIsolatedCompletion } = await import("../../agents/isolated-completion.js");
    const input = {
      purpose: "plugin-completion",
      config: cfg,
      provider: params.provider,
      model: params.model,
      authProfileId: params.authProfileId,
      operatorAuthority: params.operatorAuthority,
      mapOperatorAuthorizationError: createLlmOperatorAuthorizationError,
      assertCurrent: params.assertCurrent,
      agentId,
      systemPrompt: request.systemPrompt ?? "",
      prompt,
      timeoutMs,
      timeoutError,
      abortSignal: signal,
      thinkLevel: reasoning,
      ...(outputSchema ? { outputSchema } : {}),
      streamParams: {
        maxTokens: asFiniteNumber(request.maxTokens),
        temperature: asFiniteNumber(request.temperature),
      },
    } satisfies Parameters<typeof runIsolatedCompletion>[0];
    const { assertFallbackAllowed } = params;
    const fallbacks =
      assertFallbackAllowed && !params.authProfileId
        ? resolveConfiguredModelFallbacks({ cfg, agentId })
        : [];
    if (!assertFallbackAllowed || !fallbacks.length) {
      return await runIsolatedCompletion(input);
    }
    const deadline = performance.now() + timeoutMs;
    const primary = runIsolatedCompletion(input);
    let liveRateLimit: IsolatedCompletionError | undefined;
    const prepareFallbackError = (error: Error, provider: string, model: string): Error => {
      if (!(error instanceof IsolatedCompletionError)) {
        return error;
      }
      liveRateLimit ??= error;
      return new FailoverError(error.message, {
        reason: "rate_limit",
        provider,
        model,
        status: error.cause?.status,
        cause: error,
      });
    };
    let primaryError: Error;
    try {
      return await primary;
    } catch (error) {
      if (signal?.aborted || !isIsolatedRateLimit(error)) {
        throw error;
      }
      const { hasModelFallbackStop } = await import("../../agents/failover-error.js");
      if (hasModelFallbackStop(error)) {
        throw error;
      }
      primaryError = prepareFallbackError(error, input.provider, input.model);
    }
    const { runWithModelFallback } = await import("../../agents/model-fallback-runner.js");
    const { result } = await runWithModelFallback({
      cfg,
      agentId,
      provider: input.provider,
      model: input.model,
      fallbacksOverride: fallbacks,
      requestedRouteResolution: "resolved",
      skipAuthProfileRuntime: true,
      operatorAuthority: params.operatorAuthority,
      abortSignal: signal,
      run: async (provider, model, options) => {
        if (options?.modelRoutingProvenance.stage === "initial") {
          throw primaryError;
        }
        try {
          signal?.throwIfAborted();
          assertFallbackAllowed({ provider, modelId: model });
          assertReasoningSupported(provider, model);
          const remaining = Math.ceil(deadline - performance.now());
          if (remaining <= 0) {
            throw timeoutError;
          }
          return await runIsolatedCompletion({
            ...input,
            provider,
            model,
            authProfileId: options?.configuredFallbackProfileId,
            timeoutMs: remaining,
          });
        } catch (error) {
          if (isIsolatedRateLimit(error)) {
            throw prepareFallbackError(error, provider, model);
          }
          throw new IsolatedFallbackStop(error);
        }
      },
    }).catch(async (error: unknown) => {
      if (!liveRateLimit || !isFailoverError(error)) {
        throw error;
      }
      const { hasModelFallbackStop } = await import("../../agents/failover-error.js");
      throw hasModelFallbackStop(error) ? error : liveRateLimit;
    });
    return result;
  } catch (cause) {
    const error = cause instanceof IsolatedFallbackStop ? cause.cause : cause;
    if (isLlmOperatorAuthorizationError(error)) {
      throw error;
    }
    if (isLlmRuntimeLifecycleFailure(error)) {
      throw error;
    }
    if (error === timeoutError) {
      throw completionError(
        "LLM_COMPLETION_TIMEOUT",
        `Plugin LLM completion timed out after ${timeoutMs}ms.`,
        error,
      );
    }
    if (params.request.signal?.aborted) {
      throw createLlmCompletionAbortedError(error);
    }
    const isolatedError = asOptionalObjectRecord(error);
    const mappedError = ISOLATED_COMPLETION_ERRORS.get(isolatedError?.code);
    if (mappedError) {
      throw completionError(
        mappedError[0],
        typeof isolatedError?.message === "string" ? isolatedError.message : mappedError[1],
        error,
      );
    }
    throw completionError("LLM_COMPLETION_FAILED", "Plugin LLM completion failed.", error);
  }
}
