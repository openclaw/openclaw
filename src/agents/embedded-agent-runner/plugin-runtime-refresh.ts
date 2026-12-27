import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  setReplyPayloadMetadata,
} from "../../auto-reply/reply-payload.js";
import { applyPreparedReplyMedia } from "../../auto-reply/reply/reply-media-paths.js";
import {
  filterMessagingToolMediaDuplicates,
  getMatchingMessagingToolReplyTargets,
  filterMessagingToolReplyPayload,
  omitRewrittenSentMedia,
  resolveMessagingToolPayloadDedupe,
} from "../../auto-reply/reply/reply-payloads-dedupe.js";
import type { ReplyPayload } from "../../auto-reply/types.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import type { AgentRunContext } from "../../infra/agent-run-registry.types.js";
import { resolveOutboundMediaUrls } from "../../infra/outbound/reply-payload-parts.js";
import { hasReplyPayloadContent } from "../../interactive/payload.js";
import { readSourceReplyProgress } from "../../sessions/session-controller.contracts.js";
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
import { hasCommittedMessagingToolDeliveryEvidence } from "./delivery-evidence.js";
import {
  copyAttemptDeliveryState,
  type AttemptDeliveryState,
} from "./run/attempt-delivery-state.js";
import type { normalizeEmbeddedRunAttempt } from "./run/attempt-normalization.js";
import type { RunEmbeddedAgentParamsWithSessionFile } from "./run/internal-params.js";
import { buildEmbeddedRunPayloads } from "./run/payloads.js";
import { createProviderRetryState } from "./run/retry-budget.js";
import {
  normalizeEmbeddedRunAttemptResult,
  resolveSuccessfulToolNames,
} from "./run/run-attempt-result.js";
import {
  createPendingToolMediaCarry,
  mergeAttemptToolMediaPayloads,
} from "./run/tool-media-payloads.js";
import type { EmbeddedAgentRunResult } from "./types.js";
import { toNormalizedUsage } from "./usage-accumulator.js";

export type EmbeddedPluginRuntimeRefresh = ReturnType<
  typeof createEmbeddedAgentPluginRuntimeRefresh
>;

type AttemptNormalizationInput = Parameters<typeof normalizeEmbeddedRunAttempt>[0];
type Attempt = ReturnType<typeof normalizeEmbeddedRunAttemptResult>;
type TranscriptHandoff = NonNullable<AgentRunContext["transcriptContinuation"]>;
const deliveryByHandoff = new WeakMap<
  TranscriptHandoff,
  {
    pendingToolMedia: ReturnType<typeof createPendingToolMediaCarry>;
    successfulToolNames: Set<string>;
    delivered: AttemptDeliveryState;
    precedingReplies: ReplyPayload[];
    sourceInput: ReturnType<typeof readSourceReplyProgress>;
  }
>();
type ContinuationInput = Pick<
  AttemptNormalizationInput,
  "runInput" | "sessionPromptState" | "usageAccumulator" | "provider" | "modelId"
> &
  Partial<Pick<AttemptNormalizationInput, "dispatchedAttempt">>;

function deliveryRoute(
  params: RunEmbeddedAgentParamsWithSessionFile,
  delivery: Pick<Attempt, "messagingToolSentTargets">,
) {
  return {
    config: params.config,
    messageProvider: params.messageChannel ?? params.messageProvider,
    originatingTo: params.messageTo ?? params.currentMessagingTarget ?? params.currentChannelId,
    originatingThreadId: params.messageThreadId ?? params.currentThreadTs,
    accountId: params.agentAccountId,
    messagingToolSentTargets: delivery.messagingToolSentTargets,
  };
}

function attachCompletedMedia(
  payloads: ReplyPayload[],
  pending: Pick<ReplyPayload, "mediaUrls" | "trustedLocalMedia" | "audioAsVoice"> | undefined,
  carry: ReturnType<typeof createPendingToolMediaCarry>,
) {
  if (!payloads.length || !carry.hasMedia) {
    return payloads;
  }
  const explicit = payloads.flatMap(resolveOutboundMediaUrls);
  const owned = new Set(pending?.mediaUrls?.filter((url) => carry.includes(url)));
  // The selector needs every alternative, even when an explicit attachment
  // came from outside the tool batch. Trust applies only to generated files.
  const claimed = [...new Set([...owned, ...explicit])];
  if (claimed.length) {
    carry.filterMedia(
      (mediaUrls) =>
        filterMessagingToolMediaDuplicates({
          payloads: [{ mediaUrls }],
          sentMediaUrls: claimed,
        })[0]?.mediaUrls,
    );
  }
  return owned.size
    ? (mergeAttemptToolMediaPayloads({
        payloads,
        toolMediaUrls: [...owned],
        toolAudioAsVoice: pending?.audioAsVoice,
        toolVoiceMediaUrls: pending && getReplyPayloadMetadata(pending)?.toolVoiceMediaUrls,
        toolTrustedLocalMedia:
          pending?.trustedLocalMedia && explicit.every((url) => owned.has(url)),
      }) ?? payloads)
    : payloads;
}

async function reconcilePendingMedia(
  params: RunEmbeddedAgentParamsWithSessionFile,
  receipts: Pick<
    Attempt,
    "messagingToolSentTargets" | "messagingToolSentMediaUrls" | "messagingToolSentTexts"
  >,
  pending: ReturnType<typeof createPendingToolMediaCarry>,
) {
  const sent = {
    ...(await omitRewrittenSentMedia(receipts)),
    sentTexts: receipts.messagingToolSentTexts,
  };
  if (pending.hasMedia) {
    pending.filterMedia(
      (mediaUrls) =>
        filterMessagingToolReplyPayload({
          ...deliveryRoute(params, receipts),
          ...sent,
          payload: { mediaUrls },
        })[0]?.mediaUrls,
    );
  }
  return sent;
}

async function currentInputSends(
  state: Pick<
    Attempt,
    | "messagingToolSentTargets"
    | "messagingToolSentTexts"
    | "messagingToolSentMediaUrls"
    | "messagingToolSourceReplyPayloads"
  > &
    Partial<
      Pick<Attempt, "answerSegments" | "assistantTexts" | "preparedReplyMedia" | "toolMediaUrls">
    >,
  precedingReplies: ReplyPayload[],
  params: RunEmbeddedAgentParamsWithSessionFile,
  pendingToolMedia: ReturnType<typeof createPendingToolMediaCarry>,
) {
  const segments = state.answerSegments ?? [];
  const sends = segments.at(-1)?.followingInputSends;
  const automatic = params.sourceReplyDeliveryMode !== "message_tool_only";
  const pending = new Set(state.toolMediaUrls);
  // Snapshots are cumulative. Admit each file before its own send receipts,
  // including a URL that a later input explicitly generated again.
  const capture = (urls: string[] | undefined, previous?: (typeof segments)[number]) => {
    const earlier = new Set(previous?.pendingToolMedia?.mediaUrls);
    const files = urls?.filter(
      (url) =>
        pending.has(url) && (!earlier.has(url) || previous?.followingInputMediaUrls?.has(url)),
    );
    if (files?.length) {
      pendingToolMedia.capture(state, files);
    }
  };
  const first = {
    messagingToolSentTargets: state.messagingToolSentTargets.slice(),
    messagingToolSentTexts: state.messagingToolSentTexts.slice(),
    messagingToolSentMediaUrls: state.messagingToolSentMediaUrls.slice(),
    messagingToolSourceReplyPayloads: state.messagingToolSourceReplyPayloads?.slice() ?? [],
  };
  // The histories are capped from the front. Split their tails newest first,
  // so a later confirmation cannot suppress an earlier answer with the same file.
  const tail = <T>(items: T[], count = 0) => items.splice(Math.max(0, items.length - count));
  const take = (counts: typeof sends) => ({
    messagingToolSentTargets: tail(first.messagingToolSentTargets, counts?.targets),
    messagingToolSentTexts: tail(first.messagingToolSentTexts, counts?.texts),
    messagingToolSentMediaUrls: tail(first.messagingToolSentMediaUrls, counts?.media),
    messagingToolSourceReplyPayloads: tail(
      first.messagingToolSourceReplyPayloads,
      counts?.sourceReplies,
    ),
  });
  const current = take(sends);
  const previous = [first];
  for (let i = segments.length - 1; i > 0; i--) {
    previous[i] = take(segments[i - 1]?.followingInputSends);
  }
  let start = 0;
  for (const [i, receipts] of previous.entries()) {
    const segment = segments[i];
    if (!segment && !receipts.messagingToolSourceReplyPayloads.length) {
      continue;
    }
    const end = segment?.textEnd ?? start;
    const answer = buildEmbeddedRunPayloads({
      assistantTexts: state.assistantTexts?.slice(start, end) ?? [],
      lastAssistant: segment?.lastAssistant,
      currentAssistant: segment?.lastAssistant,
      keptAnswer: segment?.keptAnswer,
      sourceReplyDeliveryState: segment?.sourceReplyDeliveryState,
      assistantMessageIndex: segment?.messageEnd,
      messagingToolSourceReplyPayloads: receipts.messagingToolSourceReplyPayloads,
      sourceReplyDeliveryMode: params.sourceReplyDeliveryMode,
      config: params.config,
      sessionKey: params.sessionKey ?? params.sessionId,
      agentId: params.agentId,
      runId: `${params.runId}:preceding:${precedingReplies.length}`,
    });
    start = end;
    if (automatic) {
      capture(segment?.pendingToolMedia?.mediaUrls, segments[i - 1]);
    }
    const completed = automatic
      ? attachCompletedMedia(answer, segment?.pendingToolMedia, pendingToolMedia)
      : answer;
    // Final delivery resolves paths and reply threading. Give it this input's
    // receipts, including an empty list when only a later input sent something.
    const precedingInputSends = automatic
      ? await reconcilePendingMedia(params, receipts, pendingToolMedia)
      : undefined;
    for (const item of completed) {
      const reply = applyPreparedReplyMedia(item, state.preparedReplyMedia ?? []);
      setReplyPayloadMetadata(reply, { precedingInputAnswer: true, precedingInputSends });
      precedingReplies.push(reply);
    }
  }
  if (automatic && segments.length) {
    capture(state.toolMediaUrls, segments.at(-1));
  }
  return {
    ...current,
    didSendViaMessagingTool: hasCommittedMessagingToolDeliveryEvidence(current),
    sourceReplyDelivered: sends?.sourceReplyDelivered,
    didDeliverSourceReplyViaMessageTool: sends?.deliveredViaMessageTool === true,
  };
}

function continuationPrompt(source: PluginRuntimeRefreshSource | undefined): string {
  return source === "reload"
    ? "A plugin was reloaded while you were working. Continue the current task from the transcript; do not repeat completed actions or the original user request."
    : "The plugin runtime has been refreshed. Continue the current task from the transcript using the updated tools. Verify the requested change; do not repeat completed actions or the original user request.";
}

export function createEmbeddedAgentPluginRuntimeRefresh(
  callbacks: RunEmbeddedAgentParamsWithSessionFile,
) {
  const currentDelivery = () => {
    const handoff = getAgentRunContext(callbacks.runId)?.transcriptContinuation;
    return handoff && deliveryByHandoff.get(handoff);
  };
  const inherited = currentDelivery();
  const pendingToolMedia = inherited?.pendingToolMedia ?? createPendingToolMediaCarry();
  const successfulToolNames = inherited?.successfulToolNames ?? new Set<string>();
  // These unsent answers must survive the cap on confirmed send history.
  // Terminal delivery takes ownership of the whole list.
  const precedingReplies = inherited?.precedingReplies ?? [];
  let delivered = inherited?.delivered;
  let sourceInput = inherited?.sourceInput;
  const currentInput = () => readSourceReplyProgress(callbacks.replyOperation);
  const sameInput = () => currentInput() === sourceInput;
  let continuation: RunEmbeddedAgentParamsWithSessionFile | undefined;
  let supersededRuntimeRetries = 0;
  const refresh = createAgentPluginRuntimeRefresh({
    getSupersededRuntimeRetries: () => supersededRuntimeRetries,
  });
  const closeGeneration = () => {
    continuation = undefined;
    refresh.close();
  };

  async function retainAttempt(attempt: Attempt, handoff?: TranscriptHandoff) {
    for (const name of resolveSuccessfulToolNames(attempt)) {
      successfulToolNames.add(name);
    }
    if (
      !attempt.answerSegments?.length ||
      callbacks.sourceReplyDeliveryMode === "message_tool_only"
    ) {
      pendingToolMedia.capture(attempt);
    }
    sourceInput = currentInput();
    delivered = copyAttemptDeliveryState(
      attempt.answerSegments?.length
        ? {
            ...attempt,
            ...(await currentInputSends(attempt, precedingReplies, callbacks, pendingToolMedia)),
          }
        : attempt,
    );
    if (handoff) {
      deliveryByHandoff.set(handoff, {
        pendingToolMedia,
        successfulToolNames,
        delivered,
        precedingReplies,
        sourceInput,
      });
    }
    if (pendingToolMedia.hasMedia && callbacks.sourceReplyDeliveryMode !== "message_tool_only") {
      await reconcilePendingMedia(callbacks, delivered, pendingToolMedia);
    }
  }

  async function buildContinuation(
    input: ContinuationInput,
    assertActive: () => void,
    isTurnTainted: () => boolean,
    options: {
      continueFromTranscript: boolean;
      prompt: string;
    },
  ): Promise<EmbeddedAgentRunResult> {
    assertActive();
    const attempt =
      input.dispatchedAttempt &&
      normalizeEmbeddedRunAttemptResult(input.dispatchedAttempt.rawAttempt);
    if (attempt) {
      await retainAttempt(attempt);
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
  ): Promise<EmbeddedAgentRunResult> | undefined {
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
  ): Promise<EmbeddedAgentRunResult> {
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
    providerRetries: createProviderRetryState(),
    get supersededRuntimeRetries() {
      return supersededRuntimeRetries;
    },
    continueAfterAttempt,
    continueAfterSupersededRuntime,
    retainAttempt,
    mergeToolMedia: pendingToolMedia.merge,
    applyDeliveryState: async <T extends Parameters<typeof copyAttemptDeliveryState>[0]>(
      attempt: T,
    ): Promise<T> => {
      if (!delivered) {
        return attempt;
      }
      if (!sameInput()) {
        delivered = {
          ...delivered,
          ...(await currentInputSends(delivered, precedingReplies, callbacks, pendingToolMedia)),
          sourceReplyDeliveryState: undefined,
        };
      }
      return Object.assign(
        attempt,
        copyAttemptDeliveryState(normalizeEmbeddedRunAttemptResult(attempt), delivered),
      );
    },
    withDeliveryCallbacks: (
      params: RunEmbeddedAgentParamsWithSessionFile,
    ): RunEmbeddedAgentParamsWithSessionFile => {
      if (!delivered || !sameInput()) {
        return params;
      }
      const delivery = delivered;
      const route = deliveryRoute(params, delivery);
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
              if (!sameInput()) {
                return callbacks.onPartialReply?.(payload);
              }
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
              if (!sameInput() || metadata?.sourceReplyTranscriptMirror) {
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
              if (!sameInput() || !toolOnlySourceDelivered) {
                return callbacks.onReasoningStream?.(payload);
              }
            }
          : undefined,
      };
    },
    mergeTerminalDelivery: (result: EmbeddedAgentRunResult) => {
      if (precedingReplies.length) {
        result.payloads = [...precedingReplies, ...(result.payloads ?? [])];
      }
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
      if (currentDelivery()?.pendingToolMedia !== pendingToolMedia) {
        pendingToolMedia.clear();
        successfulToolNames.clear();
      }
    },
  };
}
