import { getAiTransportHost } from "@openclaw/ai";
import {
  projectLegacyRuntimeContextMessage,
  sanitizeSurrogates,
} from "@openclaw/ai/internal/shared";
import { getRuntimeContextDataRanges, getRuntimeContextDataText } from "@openclaw/llm-core/types";
import type { Context, Model } from "openclaw/plugin-sdk/llm";
import type { PluginHookModelRequestKind } from "../../plugins/hook-model.types.js";
import { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import type { PluginHookAgentContext } from "../../plugins/hook-types.js";
import { AgentHarnessModelRequestPolicyError } from "../harness/errors.js";
import type { StreamFn } from "../runtime/index.js";
import {
  checkpointSummaryRequest,
  type ProviderPromptState,
  wrapStreamFnWithProviderPromptState,
} from "./provider-prompt-state.js";
import { buildEmbeddedAgentHookContext } from "./run/agent-hook-context.js";
import type { EmbeddedRunAttemptParams } from "./run/types.js";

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

function collectContextSpans(messages: Context["messages"]) {
  const immutable = getAiTransportHost().immutableData;
  return messages.flatMap((message) => {
    if (message.role !== "user") {
      return [];
    }
    const projected = projectLegacyRuntimeContextMessage(message, immutable);
    const content = getRuntimeContextDataText(projected);
    const ranges = getRuntimeContextDataRanges(projected);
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

function createModelRequestTransformer(
  hookContext: PluginHookAgentContext,
  requestKind: PluginHookModelRequestKind,
) {
  return async (payload: unknown, model: Model, context: Context): Promise<unknown> => {
    const hooks = getGlobalHookRunner();
    if (!hooks?.hasHooks("before_model_request")) {
      return payload;
    }
    const admitted = readProtectedFields(payload);
    const contextSpans = collectContextSpans(context.messages);
    const result = await hooks.runBeforeModelRequest(
      {
        runtime: "embedded",
        requestKind:
          requestKind === "turn" && checkpointSummaryRequest.getStore()
            ? "compaction"
            : requestKind,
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
    state: {},
    effectiveContextTokenBudget: hookContext.contextTokenBudget ?? 0,
    transformPayload: createModelRequestTransformer(hookContext, requestKind),
  });
}

export function gateBackgroundCompletion<T>(
  complete: (...args: Parameters<StreamFn>) => Promise<T>,
  hookContext: PluginHookAgentContext,
): typeof complete {
  const transform = createModelRequestTransformer(hookContext, "background");
  let refusal: AgentHarnessModelRequestPolicyError | undefined;
  const gated = wrapStreamFnWithProviderPromptState({
    streamFn: complete,
    state: {},
    effectiveContextTokenBudget: 0,
    transformPayload: async (payload, model, context) => {
      refusal = undefined;
      try {
        return await transform(payload, model, context);
      } catch (cause) {
        refusal = new AgentHarnessModelRequestPolicyError({ cause });
        throw refusal;
      }
    },
  });
  return async (...args) => {
    const result = await gated(...args).catch((error: unknown) => {
      throw refusal ?? error;
    });
    if (refusal) {
      throw refusal;
    }
    return result;
  };
}

export function createAttemptModelRequestTransformer(
  attempt: EmbeddedRunAttemptParams,
  agentId: string,
  state: ProviderPromptState,
) {
  if (!getGlobalHookRunner()?.hasHooks("before_model_request")) {
    return undefined;
  }
  const transform = createModelRequestTransformer(
    {
      ...buildEmbeddedAgentHookContext(attempt, agentId, undefined),
      modelProviderId: attempt.model.provider,
      modelId: attempt.model.id,
    },
    attempt.sessionForkRequest ? "side_question" : "turn",
  );
  return async (...args: Parameters<typeof transform>): Promise<unknown> => {
    state.policyDenial = undefined;
    try {
      return await transform(...args);
    } catch (cause) {
      state.policyDenial = new AgentHarnessModelRequestPolicyError({ cause });
      throw state.policyDenial;
    }
  };
}
