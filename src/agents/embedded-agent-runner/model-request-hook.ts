import { isResponsesCompactRequest } from "@openclaw/ai/internal/openai";
import { sanitizeSurrogates } from "@openclaw/ai/internal/shared";
import { getRuntimeContextDataRanges, getRuntimeContextDataText } from "@openclaw/llm-core/types";
import type { Context, Model } from "openclaw/plugin-sdk/llm";
import type { PluginHookModelRequestKind } from "../../plugins/hook-model.types.js";
import { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import type { PluginHookAgentContext } from "../../plugins/hook-types.js";
import type { StreamFn } from "../runtime/index.js";
import { wrapStreamFnWithProviderPromptState } from "./provider-prompt-state.js";
import { buildEmbeddedAgentHookContext } from "./run/agent-hook-context.js";
import type { EmbeddedRunAttemptParams } from "./run/types.js";

// Tool, model, and Access-program authorization is settled before this hook; provider-hosted
// tools have no later local gate. Content policy may rewrite messages, never these fields.
const PROTECTED_FIELDS = [
  "tools",
  "tool_choice",
  "toolChoice",
  "toolConfig",
  "functions",
  "function_call",
  "model",
  "access_programs",
];

/** Wire view of the protected fields: JSON drops undefined members a cloned replacement loses. */
function readProtectedFields(payload: unknown): string {
  if (typeof payload !== "object" || payload === null) {
    return "[]";
  }
  const config: unknown = Reflect.get(payload, "config");
  const nested = typeof config === "object" && config !== null ? config : {};
  const fields = [payload, nested].flatMap((owner) =>
    PROTECTED_FIELDS.map((field) => Reflect.get(owner, field)),
  );
  const generationConfig = Reflect.get(payload, "generation_config");
  fields.push(
    generationConfig && typeof generationConfig === "object"
      ? Reflect.get(generationConfig, "tool_choice")
      : undefined,
  );
  return JSON.stringify(fields);
}

/** Preserve the producer's ranges through provider text sanitization. */
function collectContextSpans(messages: Context["messages"]) {
  return messages.flatMap((message) => {
    if (message.role !== "user") {
      return [];
    }
    const content = getRuntimeContextDataText(message);
    const ranges = getRuntimeContextDataRanges(message);
    if (content === undefined || !ranges?.length) {
      return [];
    }
    const containerText = sanitizeSurrogates(content);
    return ranges.flatMap(({ start, end }) => {
      if (start >= end || end > content.length) {
        return [];
      }
      return [
        containerText === content
          ? { containerText, start, end }
          : {
              containerText,
              start: sanitizeSurrogates(content.slice(0, start)).length,
              end: sanitizeSurrogates(content.slice(0, end)).length,
            },
      ];
    });
  });
}

/** Policy sees final provider bytes and a detached copy of host message provenance. */
function createModelRequestTransformer(
  hookContext: PluginHookAgentContext,
  requestKind: PluginHookModelRequestKind,
) {
  return async (
    payload: unknown,
    model: Model,
    context: Context,
    options: Parameters<StreamFn>[2],
  ): Promise<unknown> => {
    const hooks = getGlobalHookRunner();
    if (!hooks?.hasHooks("before_model_request")) {
      return payload;
    }
    // Snapshot before dispatch: handlers receive the payload by reference and may mutate it.
    const admitted = readProtectedFields(payload);
    const contextSpans = collectContextSpans(context.messages);
    const result = await hooks.runBeforeModelRequest(
      {
        runtime: "embedded",
        requestKind: isResponsesCompactRequest(options) ? "compaction" : requestKind,
        payload,
        provider: model.provider,
        model: model.id,
        messages: structuredClone(context.messages),
        ...(contextSpans.length ? { contextSpans } : {}),
      },
      hookContext,
    );
    const effective = result ? result.payload : payload;
    if (readProtectedFields(effective) !== admitted) {
      throw new Error(
        "before_model_request must not change the provider tool surface, model, or access programs",
      );
    }
    return effective;
  };
}

/**
 * Gates a request path outside the attempt's own transport, such as compaction or a side
 * question. Wrap the resolved stream before provider/config payload wrappers so the gate
 * sees their output, as on a turn. Without a handler the stream is returned as is.
 */
export function wrapStreamFnWithModelRequestGate(
  streamFn: StreamFn,
  hookContext: PluginHookAgentContext,
  requestKind: PluginHookModelRequestKind,
): StreamFn {
  if (!getGlobalHookRunner()?.hasHooks("before_model_request")) {
    return streamFn;
  }
  return wrapStreamFnWithProviderPromptState({
    streamFn,
    // Private state: no caller reads it for context-retry admission.
    state: {},
    effectiveContextTokenBudget: hookContext.contextTokenBudget ?? 0,
    transformPayload: createModelRequestTransformer(hookContext, requestKind),
  });
}

/**
 * A session fork asks a side question. The memory flush also runs on the session's pinned
 * request, but it stays a `turn` so a plugin sees one kind whether or not a pin was found.
 */
export function resolveAttemptModelRequestKind(
  attempt: Pick<EmbeddedRunAttemptParams, "sessionForkRequest" | "trigger">,
) {
  return attempt.sessionForkRequest && attempt.trigger !== "memory" ? "side_question" : "turn";
}

/** Binds the final request gate to the attempt's agent hook context. */
export function createAttemptModelRequestTransformer(
  attempt: EmbeddedRunAttemptParams,
  agentId: string,
) {
  if (!getGlobalHookRunner()?.hasHooks("before_model_request")) {
    return undefined;
  }
  return createModelRequestTransformer(
    {
      ...buildEmbeddedAgentHookContext(attempt, agentId, undefined),
      modelProviderId: attempt.model.provider,
      modelId: attempt.model.id,
    },
    resolveAttemptModelRequestKind(attempt),
  );
}
