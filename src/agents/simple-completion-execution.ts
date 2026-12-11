/** Executes an already-prepared model without importing model/auth preparation. */
import { randomUUID } from "node:crypto";
import { reasoningTagTextPolicy } from "@openclaw/ai/internal/openai";
import { defaultApiRegistry } from "@openclaw/ai/internal/runtime";
import {
  prepareHeadersForSimpleCompletion,
  prepareModelForSimpleCompletion,
} from "@openclaw/ai/transports";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveProviderThinkingLevel, type ThinkLevel } from "../auto-reply/thinking.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { hasInternalDiagnosticEventListeners } from "../infra/diagnostic-event-listener-presence.js";
import { areDiagnosticsEnabledForProcess } from "../infra/diagnostic-events.js";
import {
  createDiagnosticTraceContext,
  getActiveDiagnosticTraceContext,
} from "../infra/diagnostic-trace-context.js";
import { isDiagnosticsTimelineEnabled } from "../infra/diagnostics-timeline.js";
import {
  bindModelLlmRuntime,
  getModelCompletionOwner,
  getModelCompletionTransport,
  getModelLlmRuntime,
} from "../llm/model-runtime-binding.js";
import {
  getModelTransportContext,
  withModelTransportContext,
} from "../llm/model-transport-context.js";
import { completeSimple } from "../llm/stream.js";
import type { AssistantMessage, Model, SimpleStreamOptions } from "../llm/types.js";
import {
  assertProviderAuthAuthority,
  attachProviderAuthAuthority,
  getProviderAuthAuthority,
} from "../plugins/provider-auth-authority.js";
import type { ResolvedProviderAuth } from "./model-auth.js";

/** Keep explicit one-shot off ahead of configured local-server thinking switches.
 * Native transports still own scalar effort mappings and mandatory reasoning floors.
 */
function disableConfiguredThinking(payload: unknown): void {
  if (!isRecord(payload)) {
    return;
  }
  if ("think" in payload) {
    payload.think = false;
  }
  if ("enable_thinking" in payload) {
    payload.enable_thinking = false;
  }
  if (isRecord(payload.chat_template_kwargs) && "enable_thinking" in payload.chat_template_kwargs) {
    payload.chat_template_kwargs = { ...payload.chat_template_kwargs, enable_thinking: false };
  }
}

type SimpleCompletionModelOptions = {
  headers?: Record<string, string>;
  sessionId?: string;
  maxTokens?: number;
  temperature?: number;
  responseFormat?: SimpleStreamOptions["responseFormat"];
  serviceTier?: SimpleStreamOptions["serviceTier"];
  reasoning?: ThinkLevel;
  strictReasoningTags?: boolean;
  signal?: AbortSignal;
};

type PreparedCompletionParams = {
  assertCurrent?: () => void;
  model: Model;
  auth: ResolvedProviderAuth;
  context: Parameters<typeof completeSimple>[1];
  cfg?: OpenClawConfig;
  options?: SimpleCompletionModelOptions;
};

type PreparedCompletionTransportContext = Omit<
  Parameters<typeof withModelTransportContext>[0],
  "onRateLimitWait"
>;

// The SDK re-exports only this entry, not the host attribution argument.
export function completeWithPreparedSimpleCompletionModel(
  params: PreparedCompletionParams,
): Promise<AssistantMessage> {
  return executePreparedSimpleCompletionModel(params);
}

export async function executePreparedSimpleCompletionModel(
  params: PreparedCompletionParams,
  transportContext?: PreparedCompletionTransportContext,
): Promise<AssistantMessage> {
  const owner = getModelCompletionOwner(params.model);
  if (!owner) {
    return await completePreparedModel(params, transportContext);
  }
  return await owner.run(() =>
    completePreparedModel(
      {
        ...params,
        assertCurrent: () => {
          owner.assertCurrent();
          params.assertCurrent?.();
        },
      },
      transportContext,
    ),
  );
}

async function completePreparedModel(
  params: PreparedCompletionParams,
  transportContext?: PreparedCompletionTransportContext,
): Promise<AssistantMessage> {
  // Direct SDK calls prepare transport hooks before entering the stream facade.
  const { configureAiTransportRuntimeHost } = await import("./ai-transport-runtime-host.js");
  configureAiTransportRuntimeHost();
  params.assertCurrent?.();
  assertProviderAuthAuthority(params.auth);
  params.options?.signal?.throwIfAborted();
  const runtime = getModelLlmRuntime(params.model);
  let completionModel =
    getModelCompletionTransport(params.model) ??
    prepareModelForSimpleCompletion({
      // Direct SDK callers that did not use the preparation helper keep the shipped
      // process-default behavior; all prepared host paths carry their lifecycle owner.
      apiRegistry: runtime?.registry ?? defaultApiRegistry,
      model: params.model,
      cfg: params.cfg,
      auth: { mode: params.auth.mode, authFlow: params.auth.authFlow },
    });
  completionModel = attachProviderAuthAuthority(
    completionModel,
    getProviderAuthAuthority(params.auth),
  );
  if (runtime) {
    completionModel = bindModelLlmRuntime(completionModel, runtime);
  }
  const { reasoning: rawReasoning, strictReasoningTags, ...options } = params.options ?? {};
  const providerReasoning = resolveProviderThinkingLevel({
    provider: params.model.provider,
    model: params.model.id,
    catalog: [params.model],
    agentRuntime: "openclaw",
    level: rawReasoning,
  });
  const reasoning = providerReasoning === "adaptive" ? "medium" : providerReasoning;
  const headers = prepareHeadersForSimpleCompletion(params.model, options);
  const completionOptions: SimpleStreamOptions = {
    ...options,
    ...(reasoning ? { reasoning } : {}),
    ...(rawReasoning === "off" ? { onPayload: disableConfiguredThinking } : {}),
    apiKey: params.auth.apiKey,
    ...(headers ? { headers } : {}),
  };
  if (strictReasoningTags) {
    reasoningTagTextPolicy.markStrict(completionOptions);
  }
  if (
    !isDiagnosticsTimelineEnabled({ config: params.cfg }) &&
    (!areDiagnosticsEnabledForProcess() || !hasInternalDiagnosticEventListeners())
  ) {
    const complete = () =>
      completeSimple(completionModel, params.context, completionOptions, params.assertCurrent);
    return await (transportContext
      ? withModelTransportContext(transportContext, complete)
      : complete());
  }
  const [{ createModelLifecycle }, { createModelObserver }] = await Promise.all([
    import("./embedded-agent-runner/run/attempt.model-diagnostic-lifecycle.js"),
    import("./embedded-agent-runner/run/attempt.model-diagnostic-observation.js"),
  ]);
  // Observer loading can outlive cancellation. Skip starting that logical call.
  completionOptions.signal?.throwIfAborted();

  // The prepared completion boundary is shared by metadata and plugin requests.
  // Usage remains owned by their callers; this lifecycle records only the request.
  const callId = transportContext?.requestId ?? randomUUID();
  const lifecycle = createModelLifecycle({
    modelReasoning: completionModel.reasoning,
    ctx: {
      config: params.cfg,
      sessionKey: transportContext?.sessionKey,
      runId: transportContext?.runId ?? callId,
      provider: params.model.provider,
      model: params.model.id,
      api: params.model.api,
      transport: "auto",
      trace: getActiveDiagnosticTraceContext() ?? createDiagnosticTraceContext(),
      nextCallId: () => callId,
      suppressPluginHooks: true,
      // Keep admission priority, not the caller's request or wait-status identity.
      priority: transportContext ? transportContext.priority : getModelTransportContext()?.priority,
    },
    options: completionOptions,
    createObserver: (capturePromptStats, captureByteStats) =>
      createModelObserver({
        streamContext: params.context,
        capturePromptStats,
        captureByteStats,
        suppressPluginHooks: true,
      }),
  });
  try {
    if (strictReasoningTags) {
      reasoningTagTextPolicy.markStrict(lifecycle.propagatedOptions);
    }
    const result = await lifecycle.runInTransportContext(() =>
      completeSimple(
        completionModel,
        params.context,
        lifecycle.propagatedOptions,
        params.assertCurrent,
      ),
    );
    lifecycle.observer.observeFinalResult(lifecycle.eventBase, lifecycle.startedAt, result);
    lifecycle.emitCompleted();
    return result;
  } catch (error) {
    lifecycle.emitError(error);
    throw error;
  }
}
