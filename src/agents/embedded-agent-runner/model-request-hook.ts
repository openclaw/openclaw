import { getAiTransportHost } from "@openclaw/ai";
import {
  modelRequestBodyState,
  serializeModelRequestBody,
} from "@openclaw/ai/internal/model-request-body";
import {
  projectLegacyRuntimeContextMessage,
  sanitizeSurrogates,
} from "@openclaw/ai/internal/shared";
import { awaitProviderLifecycleCallback } from "@openclaw/ai/transports";
import { getRuntimeContextDataRanges, getRuntimeContextDataText } from "@openclaw/llm-core/types";
import type { Context, Model, SimpleStreamOptions } from "openclaw/plugin-sdk/llm";
import type { PluginHookModelRequestKind } from "../../plugins/hook-model.types.js";
import { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import type { PluginHookAgentContext } from "../../plugins/hook-types.js";
import { AgentHarnessModelRequestPolicyError } from "../harness/errors.js";
import type { StreamFn } from "../runtime/index.js";
import {
  checkpointSummaryRequest,
  wrapStreamFnWithProviderPromptState,
} from "./provider-prompt-state.js";
import { buildEmbeddedAgentHookContext } from "./run/agent-hook-context.js";
import type { EmbeddedRunAttemptParams } from "./run/types.js";
import { replayData } from "./session-fork-data.js";

const PROTECTED_FIELDS = [
  "tools",
  "tool_choice",
  "toolChoice",
  "toolConfig",
  "functions",
  "function_call",
  "model",
  "modelId",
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
    try {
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
    } catch (cause) {
      throw new AgentHarnessModelRequestPolicyError(
        cause instanceof Error ? cause.message : "Model request policy failed.",
        { cause },
      );
    }
  };
}

export function createCompletionModelRequestOptions(params: {
  model: Model;
  context: Context;
  options: SimpleStreamOptions;
  hookContext: PluginHookAgentContext;
}): SimpleStreamOptions {
  const { model, context, options, hookContext } = params;
  const transform = createModelRequestTransformer(hookContext, "background");
  const screen = (payload: unknown, payloadModel: Model) =>
    awaitProviderLifecycleCallback(
      () => transform(replayData(payload, payload), payloadModel, context),
      options.signal,
    );
  const runPolicyPreparation = <T>(prepare: () => T): T => {
    options.signal?.throwIfAborted();
    try {
      const prepared = prepare();
      options.signal?.throwIfAborted();
      return prepared;
    } catch (cause) {
      options.signal?.throwIfAborted();
      throw new AgentHarnessModelRequestPolicyError(
        cause instanceof Error ? cause.message : "Model request policy failed.",
        { cause },
      );
    }
  };
  const gatedOptions: SimpleStreamOptions = {
    ...options,
    onPayload: async (payload, payloadModel) => {
      const replacement = await options.onPayload?.(payload, payloadModel);
      const prepared = replacement === undefined ? payload : replacement;
      if (modelRequestBodyState(gatedOptions).enabled) {
        return prepared;
      }
      const screened = await screen(prepared, payloadModel);
      options.signal?.throwIfAborted();
      return screened;
    },
  };
  const bodyState = modelRequestBodyState(gatedOptions);
  bodyState.hasFinalPolicy = true;
  bodyState.runPolicyValidation = runPolicyPreparation;
  bodyState.encode = async (payload, finalizePayload) => {
    const screened = await screen(payload, model);
    return runPolicyPreparation(() => {
      const final = finalizePayload ? finalizePayload(screened) : screened;
      options.signal?.throwIfAborted();
      return serializeModelRequestBody(final);
    });
  };
  return gatedOptions;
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
    attempt.sessionForkRequest ? "side_question" : "turn",
  );
}
