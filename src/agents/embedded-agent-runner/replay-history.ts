import { isOpenAIResponsesApi } from "@openclaw/ai/transports";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ProviderRuntimeModel } from "../../plugins/provider-runtime-model.types.js";
import {
  sanitizeProviderReplayHistoryWithPluginAsync,
  validateProviderReplayTurnsWithPlugin,
} from "../../plugins/provider-runtime.js";
import { sanitizeGoogleAssistantFirstOrdering as sanitizeGoogleTurnOrdering } from "../../shared/google-turn-ordering.js";
import { projectTranscriptForModel } from "../../shared/transcript-model-context.js";
import { rethrowIncognitoSessionError } from "../../state/incognito-session-error.js";
import { sanitizeSessionMessagesImages } from "../embedded-agent-helpers/images.js";
import {
  providerRequiresSignedThinking,
  shouldAllowProviderOwnedThinkingReplay,
  validateReplayTurnsForPolicy,
} from "../embedded-agent-helpers/turns.js";
import { resolveImageSanitizationLimits } from "../image-sanitization.js";
import { annotateCrossSessionMessages } from "../replay-provenance.js";
import type { AgentMessage } from "../runtime/index.js";
import type { SessionManager } from "../sessions/index.js";
import { resolveTranscriptPolicy } from "../transcript-policy.js";
import type { TranscriptPolicy } from "../transcript-policy.types.js";
import {
  sanitizeGenericReplayHistory,
  sanitizeReplayHistoryAfterProviderHooks,
} from "./replay-history-sanitization.js";
import {
  isSameModelSnapshot,
  MODEL_SNAPSHOT_CUSTOM_TYPE,
  type ModelSnapshotEntry,
} from "./replay-model-snapshot.js";
import {
  createProviderReplaySessionState,
  readModelSnapshotState,
} from "./replay-session-state.js";
import {
  dropReasoningFromHistory,
  dropThinkingBlocks,
  shouldPreserveLatestAssistantThinking,
  stripInvalidThinkingSignatures,
} from "./thinking.js";

export { normalizeAssistantReplayContent } from "./replay-history-sanitization.js";

type ProviderReplayHookParams = {
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  provider?: string;
  modelId?: string;
  modelApi?: string | null;
  model?: ProviderRuntimeModel;
  sessionId?: string;
};

function resolveReplayPolicy(params: ProviderReplayHookParams & { policy?: TranscriptPolicy }) {
  return (
    params.policy ??
    resolveTranscriptPolicy({
      modelApi: params.modelApi,
      provider: params.provider,
      modelId: params.modelId,
      config: params.config,
      workspaceDir: params.workspaceDir,
      env: params.env,
      model: params.model,
    })
  );
}

function createProviderReplayPluginParams(params: ProviderReplayHookParams & { provider: string }) {
  const context = {
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
    provider: params.provider,
    modelId: params.modelId,
    modelApi: params.modelApi,
    model: params.model,
    sessionId: params.sessionId,
  };
  const { provider, config, workspaceDir, env } = context;
  return { provider, config, workspaceDir, env, context };
}

/**
 * The replay projection every route applies before provider hooks, without side effects:
 * background results as user turns, then the generic sanitizer for the route's policy. The
 * latest model switch is read only for a Responses request, which drops reasoning before it.
 * Returns whether the route is one, which the after-hook pass also needs.
 */
export async function projectGenericReplayHistory(params: {
  messages: AgentMessage[];
  currentTurn?: AgentMessage;
  provider?: string;
  modelApi?: string | null;
  policy: TranscriptPolicy;
  config?: OpenClawConfig;
  allowedToolNames?: Iterable<string>;
  preserveLatestAssistantThinking?: boolean;
  latestModelSwitchTimestamp: (
    messages: AgentMessage[],
  ) => Promise<number | null | undefined> | number | null | undefined;
}): Promise<{ messages: AgentMessage[]; responsesApi: boolean }> {
  const { policy } = params;
  // Notice eligibility reads stored roles; background results become user rows only afterwards.
  const messages = annotateCrossSessionMessages([
    ...projectTranscriptForModel(params.messages, params.currentTurn),
  ]);
  const responsesApi = isOpenAIResponsesApi(params.modelApi);
  const projected = await sanitizeGenericReplayHistory(
    {
      messages,
      currentTurn: params.currentTurn,
      allowedToolNames: params.allowedToolNames,
      policy,
      imageLimits: resolveImageSanitizationLimits(params.config),
      signedThinkingProvider: providerRequiresSignedThinking(params.provider),
      allowProviderOwnedThinkingReplay: shouldAllowProviderOwnedThinkingReplay({
        modelApi: params.modelApi,
        provider: params.provider,
        policy,
      }),
      isOpenAIResponsesApi: responsesApi,
      latestModelSwitchTimestamp: responsesApi
        ? await params.latestModelSwitchTimestamp(messages)
        : undefined,
      preserveLatestAssistantThinking: params.preserveLatestAssistantThinking,
    },
    {
      sanitizeSessionMessagesImages,
      shouldPreserveLatestAssistantThinking,
      stripInvalidThinkingSignatures,
      dropReasoningFromHistory,
      dropThinkingBlocks,
    },
  );
  return { messages: projected, responsesApi };
}

export async function sanitizeSessionHistory(
  params: ProviderReplayHookParams & {
    messages: AgentMessage[];
    currentTurn?: AgentMessage;
    allowedToolNames?: Iterable<string>;
    sessionManager: SessionManager;
    sessionId: string;
    policy?: TranscriptPolicy;
    preserveLatestAssistantThinking?: boolean;
  },
): Promise<AgentMessage[]> {
  const policy = resolveReplayPolicy(params);
  const hasSnapshot = Boolean(params.provider || params.modelApi || params.modelId);
  const snapshotState = hasSnapshot
    ? readModelSnapshotState(params.sessionManager)
    : { lastSnapshot: null, latestSwitchTimestamp: null };
  const priorSnapshot = snapshotState.lastSnapshot;
  const currentSnapshot: ModelSnapshotEntry | null = hasSnapshot
    ? {
        timestamp: Date.now(),
        provider: params.provider,
        modelApi: params.modelApi,
        modelId: params.modelId,
      }
    : null;
  const modelChanged =
    priorSnapshot && currentSnapshot ? !isSameModelSnapshot(priorSnapshot, currentSnapshot) : false;
  const latestModelSwitchTimestamp = modelChanged
    ? currentSnapshot?.timestamp
    : snapshotState.latestSwitchTimestamp;
  const projected = await projectGenericReplayHistory({
    messages: params.messages,
    currentTurn: params.currentTurn,
    provider: params.provider,
    modelApi: params.modelApi,
    policy,
    config: params.config,
    allowedToolNames: params.allowedToolNames,
    preserveLatestAssistantThinking: params.preserveLatestAssistantThinking,
    latestModelSwitchTimestamp: () => latestModelSwitchTimestamp,
  });
  const { responsesApi } = projected;
  let { messages } = projected;
  const provider = params.provider?.trim();
  if (provider) {
    const pluginParams = createProviderReplayPluginParams({ ...params, provider });
    const replaySession = createProviderReplaySessionState(params.sessionManager);
    try {
      const context = {
        ...pluginParams.context,
        sessionId: params.sessionId ?? "",
        messages,
        allowedToolNames: params.allowedToolNames,
        sessionState: replaySession.state,
      };
      const providerResult = await sanitizeProviderReplayHistoryWithPluginAsync({
        ...pluginParams,
        context,
      });
      messages = providerResult ?? context.messages;
    } finally {
      replaySession.close();
    }
  }
  messages = sanitizeReplayHistoryAfterProviderHooks(messages, {
    isOpenAIResponsesApi: responsesApi,
    policy,
  });

  if (currentSnapshot && (!priorSnapshot || modelChanged)) {
    try {
      await params.sessionManager.appendCustomEntryAsync(
        MODEL_SNAPSHOT_CUSTOM_TYPE,
        currentSnapshot,
      );
    } catch (error) {
      rethrowIncognitoSessionError(error);
    }
  }

  if (!policy.applyGoogleTurnOrdering) {
    return messages;
  }

  return sanitizeGoogleTurnOrdering(messages);
}

export async function validateReplayTurns(
  params: ProviderReplayHookParams & {
    messages: AgentMessage[];
    policy?: TranscriptPolicy;
    preserveUserTurns?: boolean;
  },
): Promise<AgentMessage[]> {
  const policy = resolveReplayPolicy(params);
  let messages = params.messages;
  const provider = params.provider?.trim();
  if (provider) {
    const pluginParams = createProviderReplayPluginParams({ ...params, provider });
    const context = { ...pluginParams.context, messages };
    const providerValidated = await validateProviderReplayTurnsWithPlugin({
      ...pluginParams,
      context,
    });
    if (providerValidated) {
      return providerValidated;
    }
    messages = context.messages;
  }

  return validateReplayTurnsForPolicy(messages, policy, params.modelApi, params.preserveUserTurns);
}
