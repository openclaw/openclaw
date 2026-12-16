import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
} from "../../auto-reply/reply-payload.js";
import {
  filterMessagingToolMediaDuplicates,
  getMatchingMessagingToolReplyTargets,
  filterMessagingToolReplyPayload,
  resolveMessagingToolPayloadDedupe,
} from "../../auto-reply/reply/reply-payloads-dedupe.js";
import type { ReplyPayload } from "../../auto-reply/types.js";
import { hasReplyPayloadContent } from "../../interactive/payload.js";
import {
  currentMessagingToolText,
  visibleMessageText,
  getProgressPost,
  resolveCurrentSourceMessagingToolPartial,
} from "../embedded-agent-helpers/messaging-dedupe.js";
import {
  captureAgentPluginRuntimeRefresh,
  createAgentPluginRuntimeRefresh,
  type PluginRuntimeRefreshSource,
} from "../plugin-runtime-refresh.js";
import { TOOL_FAILURE_INSTRUCTION } from "../tool-outcome-instructions.js";
import {
  copyAttemptDeliveryState,
  type AttemptDeliveryState,
} from "./run/attempt-delivery-state.js";
import type { normalizeEmbeddedRunAttempt } from "./run/attempt-normalization.js";
import type { RunEmbeddedAgentParamsWithSessionFile } from "./run/internal-params.js";
import {
  normalizeEmbeddedRunAttemptResult,
  resolveSuccessfulToolNames,
} from "./run/run-attempt-result.js";
import { createPendingToolMediaCarry } from "./run/tool-media-payloads.js";
import type { EmbeddedRunAttemptResult } from "./run/types.js";
import type { EmbeddedAgentRunResult } from "./types.js";
import { toNormalizedUsage } from "./usage-accumulator.js";

type EmbeddedRunPayload = NonNullable<EmbeddedAgentRunResult["payloads"]>[number];

export type EmbeddedPluginRuntimeRefresh = ReturnType<
  typeof createEmbeddedAgentPluginRuntimeRefresh
>;

type AttemptNormalizationInput = Parameters<typeof normalizeEmbeddedRunAttempt>[0];
type ContinuationInput = Pick<
  AttemptNormalizationInput,
  "runInput" | "sessionPromptState" | "usageAccumulator" | "provider" | "modelId"
> &
  Partial<Pick<AttemptNormalizationInput, "dispatchedAttempt">>;

function continuationPrompt(source: PluginRuntimeRefreshSource | undefined): string {
  return source === "reload"
    ? "A plugin was reloaded while you were working. Continue the current task from the transcript; do not repeat completed actions or the original user request."
    : "The plugin runtime has been refreshed. Continue the current task from the transcript using the updated tools. Verify the requested change; do not repeat completed actions or the original user request.";
}

export function createEmbeddedAgentPluginRuntimeRefresh(
  callbacks: RunEmbeddedAgentParamsWithSessionFile,
) {
  const pendingToolMedia = createPendingToolMediaCarry();
  const successfulToolNames = new Set<string>();
  let delivered: AttemptDeliveryState | undefined;
  let continuation: RunEmbeddedAgentParamsWithSessionFile | undefined;
  let supersededRuntimeRetries = 0;
  const refresh = createAgentPluginRuntimeRefresh({
    getSupersededRuntimeRetries: () => supersededRuntimeRetries,
  });
  const closeGeneration = () => {
    continuation = undefined;
    refresh.close();
  };
  const earlierReplies: EmbeddedRunPayload[] = [];
  const carryAttempt = (
    attempt: EmbeddedRunAttemptResult,
    replies: readonly EmbeddedRunPayload[] = [],
  ) => {
    for (const name of resolveSuccessfulToolNames(attempt)) {
      successfulToolNames.add(name);
    }
    delivered = copyAttemptDeliveryState(attempt);
    pendingToolMedia.capture(attempt);
    earlierReplies.push(...replies);
  };
  const mergeToolMedia: typeof pendingToolMedia.merge = (params, operationalRunInstance) =>
    pendingToolMedia.merge(
      earlierReplies.length === 0
        ? params
        : {
            ...params,
            payloads: [
              ...earlierReplies.map((payload) => copyReplyPayloadMetadata(payload, { ...payload })),
              ...(params.payloads ?? []),
            ],
          },
      operationalRunInstance,
    );

  function buildContinuation(
    input: ContinuationInput,
    assertActive: () => void,
    isTurnTainted: () => boolean,
    options: {
      continueFromTranscript: boolean;
      prompt: string;
    },
  ): EmbeddedAgentRunResult {
    assertActive();
    const attempt =
      input.dispatchedAttempt &&
      normalizeEmbeddedRunAttemptResult(input.dispatchedAttempt.rawAttempt);
    if (attempt) {
      carryAttempt(attempt);
    }
    const { runInput, sessionPromptState: session, usageAccumulator: usage } = input;
    const params = runInput.runParams;
    continuation = {
      ...params,
      sessionId: session.sessionId,
      sessionFile: session.sessionFile,
      sessionTarget: {
        ...params.sessionTarget,
        ...session.sessionTarget,
        ...session.sessionWriterFence,
      },
      initialTurnTainted: isTurnTainted(),
      preparedRunAdmission: undefined,
      pluginGeneration: undefined,
      ...(options.continueFromTranscript
        ? {
            pluginRuntimeRefreshContinuation: true as const,
            pluginRuntimeRefreshUserPrompt: params.pluginRuntimeRefreshUserPrompt ?? params.prompt,
            pluginRuntimeRefreshMessages: [
              ...(params.pluginRuntimeRefreshMessages ?? []),
              ...(session.continuation?.messages ?? []),
              ...(attempt?.pluginRuntimeRefreshMessages ?? []),
            ],
            suppressNextUserMessagePersistence: true,
            prompt: options.prompt,
          }
        : {}),
      modelHasVision: undefined,
      modelThinkingCapability: undefined,
      modelFallbackAvailability: undefined,
    };
    return {
      meta: {
        durationMs: Date.now() - runInput.startedAtMs,
        terminalReply: { disposition: "empty" },
        agentMeta: {
          sessionId: session.sessionId,
          provider: input.provider,
          model: input.modelId,
          usage: toNormalizedUsage(usage),
          assistantTurns: usage.assistantTurns,
          ...(usage.bridgeCalls ? { bridgeCalls: usage.bridgeCalls } : {}),
        },
      },
    };
  }

  function continueAfterAttempt(
    input: Parameters<typeof normalizeEmbeddedRunAttempt>[0],
    assertActive: () => void,
    isTurnTainted: () => boolean,
  ): EmbeddedAgentRunResult | undefined {
    if (
      input.dispatchedAttempt.rawAttempt.terminal.kind !== "ok" ||
      !captureAgentPluginRuntimeRefresh().continuesAfterAttempt()
    ) {
      return undefined;
    }
    return buildContinuation(input, assertActive, isTurnTainted, {
      continueFromTranscript: true,
      prompt: continuationPrompt(captureAgentPluginRuntimeRefresh().requestSource()),
    });
  }

  function continueAfterSupersededRuntime(
    input: ContinuationInput,
    assertActive: () => void,
    isTurnTainted: () => boolean,
    options: {
      continueFromTranscript: boolean;
      includeToolFailureInstruction?: boolean;
      prompt?: string;
    },
  ): EmbeddedAgentRunResult {
    supersededRuntimeRetries += 1;
    const basePrompt = options.prompt ?? continuationPrompt("reload");
    return buildContinuation(input, assertActive, isTurnTainted, {
      continueFromTranscript: options.continueFromTranscript,
      prompt: options.includeToolFailureInstruction
        ? `${basePrompt} ${TOOL_FAILURE_INSTRUCTION}`
        : basePrompt,
    });
  }

  return {
    run: <T>(run: () => T): T => {
      closeGeneration();
      return refresh.run(run);
    },
    get supersededRuntimeRetries() {
      return supersededRuntimeRetries;
    },
    continueAfterAttempt,
    continueAfterSupersededRuntime,
    carryAttempt,
    mergeToolMedia,
    applyDeliveryState: <T extends Parameters<typeof copyAttemptDeliveryState>[0]>(
      attempt: T,
    ): T =>
      delivered
        ? Object.assign(
            attempt,
            copyAttemptDeliveryState(normalizeEmbeddedRunAttemptResult(attempt), delivered),
          )
        : attempt,
    withDeliveryCallbacks: (
      params: RunEmbeddedAgentParamsWithSessionFile,
    ): RunEmbeddedAgentParamsWithSessionFile => {
      if (!delivered) {
        return params;
      }
      const delivery = delivered;
      const route = {
        config: params.config,
        messageProvider: params.messageChannel ?? params.messageProvider,
        originatingTo: params.messageTo ?? params.currentMessagingTarget ?? params.currentChannelId,
        originatingThreadId: params.messageThreadId ?? params.currentThreadTs,
        accountId: params.agentAccountId,
        messagingToolSentTargets: delivery.messagingToolSentTargets,
      };
      const matchingTargets = getMatchingMessagingToolReplyTargets(route);
      const decision = resolveMessagingToolPayloadDedupe(route, matchingTargets);
      const sourceTexts =
        decision.matchingRoute && !decision.useGlobalSentTextEvidenceFallback
          ? matchingTargets.map(
              (target) => getProgressPost(target) ?? currentMessagingToolText(target) ?? "",
            )
          : decision.shouldDedupePayloads
            ? delivery.messagingToolSentTexts
            : [];
      const partial: Parameters<typeof resolveCurrentSourceMessagingToolPartial>[0] = {
        currentSourceMessagingToolHeldPartial: undefined,
        currentSourceMessagingToolSentTexts: sourceTexts.map((value) =>
          typeof value === "string" ? visibleMessageText(value) : value,
        ),
      };
      const sentMediaUrls = decision.shouldDedupePayloads
        ? decision.matchingRoute && !decision.useGlobalSentMediaUrlEvidenceFallback
          ? decision.routeSentMediaUrls
          : delivery.messagingToolSentMediaUrls
        : [];
      const toolOnlySourceDelivered =
        params.sourceReplyDeliveryMode === "message_tool_only" &&
        (delivery.didDeliverSourceReplyViaMessageTool ||
          (delivery.messagingToolSourceReplyPayloads?.length ?? 0) > 0);
      const filter = (payload: ReplyPayload) =>
        filterMessagingToolReplyPayload({
          ...route,
          payload,
          sentTexts: delivery.messagingToolSentTexts,
          sentMediaUrls: delivery.messagingToolSentMediaUrls,
        }).filter((next) => next === payload || hasReplyPayloadContent(next));

      return {
        ...params,
        onAssistantMessageStart: (assistantMessageIndex) => {
          partial.currentSourceMessagingToolHeldPartial = undefined;
          return callbacks.onAssistantMessageStart?.(assistantMessageIndex);
        },
        onPartialReply: callbacks.onPartialReply
          ? (payload) => {
              if (toolOnlySourceDelivered) {
                return false;
              }
              const text = payload.text ?? payload.delta ?? "";
              const held = partial.currentSourceMessagingToolHeldPartial;
              const resolved = resolveCurrentSourceMessagingToolPartial(partial, {
                evtType: payload.delta && !payload.replace ? "text_delta" : "text_end",
                text,
                visibleDelta: payload.delta ?? "",
              });
              if (resolved.hold && !payload.mediaUrls?.length) {
                return false;
              }
              const next = {
                ...payload,
                text: resolved.hold ? undefined : resolved.text,
                ...(held || resolved.text !== text || resolved.hold
                  ? { delta: resolved.hold ? undefined : resolved.text, replace: true as const }
                  : {}),
              };
              const filtered = filterMessagingToolMediaDuplicates({
                payloads: [next],
                sentMediaUrls,
              })[0];
              return filtered && hasReplyPayloadContent(filtered)
                ? callbacks.onPartialReply?.(filtered)
                : false;
            }
          : undefined,
        onBlockReply: callbacks.onBlockReply
          ? async (payload, context) => {
              const metadata = getReplyPayloadMetadata(payload);
              if (metadata?.sourceReplyTranscriptMirror) {
                await callbacks.onBlockReply?.(payload, context);
                return;
              }
              if (toolOnlySourceDelivered && !metadata?.deliverDespiteSourceReplySuppression) {
                return;
              }
              for (const next of filter(payload)) {
                await callbacks.onBlockReply?.(copyReplyPayloadMetadata(payload, next), context);
              }
            }
          : undefined,
        onReasoningStream: callbacks.onReasoningStream
          ? (payload) => {
              if (!toolOnlySourceDelivered) {
                return callbacks.onReasoningStream?.(payload);
              }
            }
          : undefined,
      };
    },
    mergeTerminalReceipt: (result: EmbeddedAgentRunResult) => {
      const receipt = result.meta.agentMeta?.terminalReceipt;
      if (receipt && successfulToolNames.size > 0) {
        receipt.successfulToolNames = [
          ...new Set([...successfulToolNames, ...receipt.successfulToolNames]),
        ];
      }
    },
    takeContinuation: () => {
      const next = continuation;
      closeGeneration();
      return next;
    },
    close: () => {
      closeGeneration();
      supersededRuntimeRetries = 0;
      delivered = undefined;
      pendingToolMedia.clear();
      earlierReplies.length = 0;
      successfulToolNames.clear();
    },
  };
}
