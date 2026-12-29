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
import { isInsideModelRequestPolicy } from "../plugins/hook-model.js";
import { ensureGlobalHookRunner } from "../plugins/hook-runner-global.js";
import {
  assertProviderAuthAuthority,
  attachProviderAuthAuthority,
  getProviderAuthAuthority,
} from "../plugins/provider-auth-authority.js";
import type { IsolatedCompletionPurpose } from "./isolated-completion-purpose.js";
import type { ResolvedProviderAuth } from "./model-auth.js";
import type { StreamFn } from "./runtime/index.js";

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
  agentId?: string;
  purpose?: IsolatedCompletionPurpose;
  options?: SimpleCompletionModelOptions;
};

type HostSimpleCompletionTransportContext = {
  sessionKey?: string;
  runId?: string;
  requestId?: string;
  priority?: "interactive" | "background";
};

export async function completeWithPreparedSimpleCompletionModel(
  params: PreparedCompletionParams,
): Promise<AssistantMessage> {
  return await completePreparedModel(params);
}

export async function completeWithHostAttributedSimpleCompletionModel(
  params: PreparedCompletionParams,
  transportContext: HostSimpleCompletionTransportContext,
): Promise<AssistantMessage> {
  return await completePreparedModel(params, transportContext);
}

async function completePreparedModel(
  params: PreparedCompletionParams,
  transportContext?: HostSimpleCompletionTransportContext,
): Promise<AssistantMessage> {
  const owner = getModelCompletionOwner(params.model);
  if (!owner) {
    return await executePreparedModel(params, transportContext);
  }
  return await owner.run(() =>
    executePreparedModel(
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

async function executePreparedModel(
  params: PreparedCompletionParams,
  transportContext?: HostSimpleCompletionTransportContext,
): Promise<AssistantMessage> {
  const { configureAiTransportRuntimeHost } = await import("./ai-transport-runtime-host.js");
  configureAiTransportRuntimeHost();
  params.assertCurrent?.();
  assertProviderAuthAuthority(params.auth);
  params.options?.signal?.throwIfAborted();
  const runtime = getModelLlmRuntime(params.model);
  let completionModel =
    getModelCompletionTransport(params.model) ??
    prepareModelForSimpleCompletion({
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
  let complete = (...[model, context, requestOptions]: Parameters<StreamFn>) =>
    completeSimple(model, context, requestOptions, params.assertCurrent);
  if (ensureGlobalHookRunner().hasHooks("before_model_request") && !isInsideModelRequestPolicy()) {
    const { gateBackgroundCompletion } =
      await import("./embedded-agent-runner/model-request-hook.js");
    complete = gateBackgroundCompletion(complete, {
      agentId: params.agentId,
      modelProviderId: params.model.provider,
      modelId: params.model.id,
    });
  }
  const observe =
    isDiagnosticsTimelineEnabled({ config: params.cfg }) ||
    (areDiagnosticsEnabledForProcess() && hasInternalDiagnosticEventListeners());
  if (!observe && !transportContext) {
    return await complete(completionModel, params.context, completionOptions);
  }
  const callId = randomUUID();
  const runId = transportContext?.runId ?? callId;
  const requestId = transportContext?.requestId ?? callId;
  const sessionKey = transportContext?.sessionKey;
  const outerTransport = getModelTransportContext();
  const priority = transportContext?.priority ?? outerTransport?.priority;
  const maxRetryDelayMs = outerTransport?.maxRetryDelayMs;
  const timeoutMs = outerTransport?.timeoutMs;
  const headersTimeoutMs = outerTransport?.headersTimeoutMs;
  if (!observe) {
    return await withModelTransportContext(
      {
        ...(sessionKey ? { sessionKey } : {}),
        runId,
        requestId,
        ...(priority ? { priority } : {}),
        ...(maxRetryDelayMs !== undefined ? { maxRetryDelayMs } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(headersTimeoutMs !== undefined ? { headersTimeoutMs } : {}),
      },
      () => complete(completionModel, params.context, completionOptions),
    );
  }
  const [{ createModelLifecycle }, { createModelObserver }] = await Promise.all([
    import("./embedded-agent-runner/run/attempt.model-diagnostic-lifecycle.js"),
    import("./embedded-agent-runner/run/attempt.model-diagnostic-observation.js"),
  ]);
  completionOptions.signal?.throwIfAborted();

  const lifecycle = createModelLifecycle({
    modelReasoning: completionModel.reasoning,
    ctx: {
      config: params.cfg,
      ...(sessionKey ? { sessionKey } : {}),
      runId,
      provider: params.model.provider,
      model: params.model.id,
      api: params.model.api,
      transport: "auto",
      purpose: params.purpose,
      trace: getActiveDiagnosticTraceContext() ?? createDiagnosticTraceContext(),
      nextCallId: () => requestId,
      suppressPluginHooks: true,
      suppressRunStatusEvents: true,
      suppressSessionActivity: true,
      priority,
      ...(transportContext && maxRetryDelayMs !== undefined ? { maxRetryDelayMs } : {}),
      ...(transportContext && timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(transportContext && headersTimeoutMs !== undefined ? { headersTimeoutMs } : {}),
    },
    options: completionOptions,
    createObserver: (capturePromptStats, captureByteStats) =>
      createModelObserver({
        streamContext: params.context,
        capturePromptStats,
        captureByteStats,
        suppressPluginHooks: true,
        suppressSessionActivity: true,
      }),
  });
  try {
    if (strictReasoningTags) {
      reasoningTagTextPolicy.markStrict(lifecycle.propagatedOptions);
    }
    const result = await lifecycle.runInTransportContext(() =>
      complete(completionModel, params.context, lifecycle.propagatedOptions),
    );
    lifecycle.observer.observeFinalResult(lifecycle.eventBase, lifecycle.startedAt, result);
    lifecycle.emitCompleted();
    return result;
  } catch (error) {
    lifecycle.emitError(error);
    throw error;
  }
}
