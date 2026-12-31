import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeChatType } from "../channels/chat-type.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isDiagnosticsEnabled } from "../infra/diagnostic-events.js";
import { runWithChannelTurnTrace } from "../infra/diagnostic-trace-propagation.js";
import {
  measureDiagnosticsTimelineSpan,
  measureDiagnosticsTimelineSpanSync,
} from "../infra/diagnostics-timeline.js";
import {
  buildInboundReplyPayloadSendingBeforeDeliver,
  buildLegacyInboundMessageSendingBeforeDeliver,
  buildProjectedInboundMessageSendingBeforeDeliver,
  type ReplyPayloadSuppressedObserver,
} from "../infra/outbound/deliver-hooks.js";
import { logMessageReceived } from "../logging/diagnostic.js";
import { createKeyedFifoLeaseRegistry, type KeyedFifoLease } from "../shared/keyed-fifo-lease.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel-constants.js";
import { observeAgentRunStart } from "./agent-run-start.js";
import { resolveCommandTurnContext } from "./command-turn-context.js";
import { resolveDetectedCommandTurnContext } from "./command-turn-detection.js";
import { isActiveRunSafeCommandTurn } from "./commands-registry.js";
import { withReplyDispatcher } from "./dispatch-dispatcher.js";
import { dispatchGroupThread } from "./group-thread-dispatch.js";
import { getReplyPayloadMetadata } from "./reply-payload.js";
import type { CommandSessionMetadataChange } from "./reply/command-session-metadata.js";
import { dispatchReplyFromConfig } from "./reply/dispatch-from-config.js";
import type {
  DispatchFromConfigResult,
  DispatchReplyFromConfig,
} from "./reply/dispatch-from-config.types.js";
import type {
  InternalGetReplyFromConfig,
  InternalGetReplyOptions,
} from "./reply/get-reply.types.js";
import { finalizeInboundContext } from "./reply/inbound-context.js";
import {
  composeReplyDispatchBeforeDeliver,
  createReplyDispatcher,
  createReplyDispatcherWithTyping,
  markReplyDispatchBeforeDeliverDeadlineOwned,
  type ReplyDispatchBeforeDeliver,
  type ReplyDispatcherOptions,
} from "./reply/reply-dispatcher.js";
import type {
  ReplyDispatcher,
  ReplyDispatcherWithTypingOptions,
} from "./reply/reply-dispatcher.types.js";
import {
  REPLY_OPERATION_RUN_STATE,
  resolveReplyOperationRunState,
  type ReplyOperationRunState,
} from "./reply/reply-operation-run-state.js";
import type { FinalizedMsgContext, MsgContext } from "./templating.js";

type InternalDispatchReplyOptions = Omit<
  InternalGetReplyOptions,
  "onBlockReply" | "onPreparedBlockReply"
>;

type ReplyPayloadRunState = {
  runId?: string;
};

type InboundHookOwnership = {
  messageSending: "legacy" | "projected" | "channel-delivery";
  outboundHooks?: "enabled" | "disabled";
  onReplyPayloadSuppressed?: ReplyPayloadSuppressedObserver;
};

function prepareInboundReplyHooks(
  ctx: MsgContext | FinalizedMsgContext,
  replyOptions: InternalDispatchReplyOptions | undefined,
  dispatcherOptions: ReplyDispatcherOptions,
  ownership: InboundHookOwnership,
) {
  const replyPayloadRunState = { runId: replyOptions?.runId };
  const replyPayloadBeforeDeliver =
    ownership.outboundHooks === "disabled"
      ? undefined
      : buildInboundReplyPayloadSendingBeforeDeliver(
          ctx,
          replyPayloadRunState,
          ownership.onReplyPayloadSuppressed,
        );
  const globalBeforeDeliver =
    ownership.messageSending === "channel-delivery"
      ? replyPayloadBeforeDeliver
      : composeReplyDispatchBeforeDeliver(
          replyPayloadBeforeDeliver,
          ownership.messageSending === "projected"
            ? buildProjectedInboundMessageSendingBeforeDeliver(ctx)
            : buildLegacyInboundMessageSendingBeforeDeliver(ctx),
        );
  const beforeDeliver = dispatcherOptions.beforeDeliver
    ? composeReplyDispatchBeforeDeliver(
        { hook: dispatcherOptions.beforeDeliver, options: dispatcherOptions.beforeDeliverOptions },
        replyPayloadBeforeDeliver,
      )
    : globalBeforeDeliver;
  return { replyPayloadRunState, replyPayloadBeforeDeliver, beforeDeliver };
}

const replyPayloadSendingDispatchers = new WeakSet<ReplyDispatcher>();
const foregroundReplyLeases = createKeyedFifoLeaseRegistry(
  Symbol.for("openclaw.foregroundReplyFences"),
);

function resolveForegroundReplyOrderKey(finalized: FinalizedMsgContext): string | undefined {
  const sessionKey = normalizeOptionalString(finalized.SessionKey);
  const channel =
    normalizeOptionalString(finalized.OriginatingChannel) ??
    normalizeOptionalString(finalized.Surface) ??
    normalizeOptionalString(finalized.Provider);
  const target =
    normalizeOptionalString(finalized.OriginatingTo) ??
    normalizeOptionalString(finalized.NativeChannelId) ??
    normalizeOptionalString(finalized.From) ??
    normalizeOptionalString(finalized.To);

  if (!sessionKey || !channel || !target) {
    return undefined;
  }

  return JSON.stringify([
    "foreground",
    channel,
    normalizeOptionalString(finalized.AccountId) ?? "default",
    sessionKey,
    normalizeChatType(finalized.ChatType) ?? "unknown",
    target,
  ]);
}

function reserveForegroundReplyLease(
  finalized: FinalizedMsgContext,
  cfg: OpenClawConfig,
): KeyedFifoLease | undefined {
  if (
    isActiveRunSafeCommandTurn({
      commandTurn: resolveDetectedCommandTurnContext(finalized, cfg),
      cfg,
      provider: finalized.Provider ?? finalized.Surface,
    })
  ) {
    return undefined;
  }
  const key = resolveForegroundReplyOrderKey(finalized);
  return key ? foregroundReplyLeases.reserve([key]) : undefined;
}

function installReplyPayloadSendingBeforeDeliver(
  dispatcher: ReplyDispatcher,
  ctx: MsgContext | FinalizedMsgContext,
  runState: ReplyPayloadRunState,
): void {
  if (replyPayloadSendingDispatchers.has(dispatcher)) {
    return;
  }
  const beforeDeliver = buildInboundReplyPayloadSendingBeforeDeliver(ctx, runState);
  if (!beforeDeliver || !dispatcher.appendBeforeDeliver) {
    return;
  }
  dispatcher.appendBeforeDeliver(beforeDeliver);
  replyPayloadSendingDispatchers.add(dispatcher);
}

function markReplyPayloadSendingBeforeDeliverInstalled(
  dispatcher: ReplyDispatcher,
  beforeDeliver: ReplyDispatchBeforeDeliver | undefined,
): void {
  if (beforeDeliver) {
    replyPayloadSendingDispatchers.add(dispatcher);
  }
}

function buildDispatchTimelineAttributes(ctx: MsgContext | FinalizedMsgContext) {
  const commandTurn = resolveCommandTurnContext(ctx);
  return {
    surface: ctx.Surface ?? ctx.Provider ?? "unknown",
    hasSessionKey: ctx.SessionKey !== undefined || ctx.CommandTargetSessionKey !== undefined,
    commandSource: commandTurn.source,
  };
}

type DispatchInboundResult = DispatchFromConfigResult;
export { settleReplyDispatcher } from "./dispatch-dispatcher.js";

type DispatchInboundParams = {
  ctx: MsgContext | FinalizedMsgContext;
  cfg: OpenClawConfig;
  dispatcher: ReplyDispatcher;
  toolsAllow?: string[];
  replyOptions?: InternalDispatchReplyOptions;
  replyResolver?: InternalGetReplyFromConfig;
  dispatchReplyFromConfig?: DispatchReplyFromConfig;
  onSessionMetadataChanges?: (changes: CommandSessionMetadataChange[]) => void;
  replyPayloadRunState?: ReplyPayloadRunState;
  outboundHooks?: "enabled" | "disabled";
  onSettled?: () => void | Promise<void>;
};

function withInboundTurn<T>(
  { ctx, cfg }: Pick<DispatchInboundParams, "ctx" | "cfg">,
  run: () => Promise<T>,
): Promise<T> {
  const channel = ctx.OriginatingChannel ?? ctx.Surface ?? ctx.Provider;
  return !channel ||
    ctx.InternalTurnSource ||
    channel === INTERNAL_MESSAGE_CHANNEL ||
    !isDiagnosticsEnabled(cfg)
    ? run()
    : runWithChannelTurnTrace(channel, "inbound", ctx, run);
}

export async function dispatchInboundMessage(
  params: DispatchInboundParams,
): Promise<DispatchInboundResult> {
  return withInboundTurn(params, () => dispatchInboundMessageCore(params));
}

async function dispatchInboundMessageCore(
  params: DispatchInboundParams,
): Promise<DispatchInboundResult> {
  const replyOptions =
    params.toolsAllow === undefined
      ? params.replyOptions
      : { ...params.replyOptions, toolsAllow: params.toolsAllow };
  const replyPayloadRunState = params.replyPayloadRunState ?? {
    runId: replyOptions?.runId,
  };
  const replyOptionsWithRunState: InternalDispatchReplyOptions = {
    ...replyOptions,
    ...observeAgentRunStart(replyOptions, (start) => {
      replyPayloadRunState.runId = start.runId;
    }),
  };
  const finalized = measureDiagnosticsTimelineSpanSync(
    "auto_reply.finalize_context",
    () => finalizeInboundContext(params.ctx),
    {
      phase: "agent-turn",
      config: params.cfg,
      attributes: buildDispatchTimelineAttributes(params.ctx),
    },
  );
  if (isDiagnosticsEnabled(params.cfg)) {
    logMessageReceived({
      sessionKey: finalized.SessionKey,
      channel: finalized.Surface ?? finalized.Provider,
      chatId: finalized.To ?? finalized.From,
      messageId: finalized.MessageSid ?? finalized.MessageSidFirst ?? finalized.MessageSidLast,
      source: "dispatchInboundMessage",
    });
  }
  if (params.outboundHooks !== "disabled") {
    installReplyPayloadSendingBeforeDeliver(params.dispatcher, finalized, replyPayloadRunState);
  }
  let settledReceipt: DispatchFromConfigResult["settledReceipt"];
  const result = await withReplyDispatcher({
    dispatcher: params.dispatcher,
    onSettled: params.onSettled,
    run: () =>
      measureDiagnosticsTimelineSpan(
        "auto_reply.dispatch_reply_from_config",
        async () => {
          const dispatch = params.dispatchReplyFromConfig ?? dispatchReplyFromConfig;
          const request = {
            ctx: finalized,
            cfg: params.cfg,
            dispatcher: params.dispatcher,
            replyOptions: replyOptionsWithRunState,
            replyResolver: params.replyResolver,
            onSessionMetadataChanges: params.onSessionMetadataChanges,
          };
          return (await dispatchGroupThread(request, dispatch)) ?? (await dispatch(request));
        },
        {
          phase: "agent-turn",
          config: params.cfg,
          attributes: buildDispatchTimelineAttributes(finalized),
        },
      ),
    onSettledReceipt: (receipt) => {
      settledReceipt = receipt;
    },
  });
  return settledReceipt ? { ...result, settledReceipt } : result;
}

type BufferedInboundDispatcherParams = Omit<
  Parameters<typeof dispatchInboundMessage>[0],
  "dispatcher" | "replyPayloadRunState" | "outboundHooks" | "onSettled"
> & {
  dispatcherOptions: ReplyDispatcherWithTypingOptions;
};

async function dispatchInboundMessageWithBufferedDispatcherCore(
  params: BufferedInboundDispatcherParams,
  ownership: InboundHookOwnership,
): Promise<DispatchInboundResult> {
  return withInboundTurn(params, () => dispatchBuffered(params, ownership));
}

async function dispatchBuffered(
  params: BufferedInboundDispatcherParams,
  ownership: InboundHookOwnership,
): Promise<DispatchInboundResult> {
  const finalized = finalizeInboundContext(params.ctx);
  const foregroundReplyLease = reserveForegroundReplyLease(finalized, params.cfg);
  const replyOperationRunState: ReplyOperationRunState =
    resolveReplyOperationRunState(params.replyOptions) ?? {};
  let queueAdmissionNoticeDispatched = false;
  let settledDeliveries = Promise.resolve();
  const settleDeliveries = () =>
    (settledDeliveries = settledDeliveries.then(async () => {
      const { onSettled, onFreshSettledDelivery } = params.dispatcherOptions;
      if (!onSettled && !onFreshSettledDelivery) {
        return;
      }
      const lease =
        replyOperationRunState.questionInputHandled || queueAdmissionNoticeDispatched
          ? undefined
          : foregroundReplyLease;
      await lease?.wait();
      await onSettled?.();
      await onFreshSettledDelivery?.();
    }));
  const {
    replyPayloadRunState,
    replyPayloadBeforeDeliver,
    beforeDeliver: configuredBeforeDeliver,
  } = prepareInboundReplyHooks(finalized, params.replyOptions, params.dispatcherOptions, ownership);
  const beforeDeliver: ReplyDispatchBeforeDeliver | undefined =
    foregroundReplyLease || configuredBeforeDeliver
      ? markReplyDispatchBeforeDeliverDeadlineOwned(async (payload, info) => {
          const queueAdmissionNotice =
            getReplyPayloadMetadata(payload)?.queueAdmissionNotice !== undefined;
          queueAdmissionNoticeDispatched ||= queueAdmissionNotice;
          if (!replyOperationRunState.questionInputHandled && !queueAdmissionNotice) {
            await foregroundReplyLease?.wait();
          }
          return configuredBeforeDeliver ? await configuredBeforeDeliver(payload, info) : payload;
        })
      : undefined;
  const { dispatcher, replyOptions, markDispatchIdle, markRunComplete } =
    createReplyDispatcherWithTyping({
      ...params.dispatcherOptions,
      beforeDeliver,
      onSettled: settleDeliveries,
      onFreshSettledDelivery: undefined,
    });
  const onTypingController = params.replyOptions?.onTypingController
    ? (typing: Parameters<NonNullable<typeof params.replyOptions.onTypingController>>[0]) => {
        replyOptions.onTypingController?.(typing);
        params.replyOptions?.onTypingController?.(typing);
      }
    : replyOptions.onTypingController;
  markReplyPayloadSendingBeforeDeliverInstalled(dispatcher, replyPayloadBeforeDeliver);
  try {
    return await dispatchInboundMessageCore({
      ctx: finalized,
      cfg: params.cfg,
      dispatcher,
      toolsAllow: params.toolsAllow,
      replyResolver: params.replyResolver,
      dispatchReplyFromConfig: params.dispatchReplyFromConfig,
      replyOptions: {
        ...params.replyOptions,
        ...replyOptions,
        onTypingController,
        [REPLY_OPERATION_RUN_STATE]: replyOperationRunState,
      },
      replyPayloadRunState,
      outboundHooks: ownership.outboundHooks,
      onSessionMetadataChanges: params.onSessionMetadataChanges,
    });
  } finally {
    try {
      await settledDeliveries;
    } finally {
      foregroundReplyLease?.release();
      markRunComplete();
      markDispatchIdle();
    }
  }
}

export async function dispatchInboundMessageWithBufferedDispatcher(
  params: BufferedInboundDispatcherParams,
): Promise<DispatchInboundResult> {
  return await dispatchInboundMessageWithBufferedDispatcherCore(params, {
    messageSending: "legacy",
  });
}

export async function dispatchInboundMessageWithRoutedChannelDispatcher(
  params: BufferedInboundDispatcherParams & {
    onReplyPayloadSuppressed?: ReplyPayloadSuppressedObserver;
    suppressOutboundHooks?: true;
  },
): Promise<DispatchInboundResult> {
  const { onReplyPayloadSuppressed, suppressOutboundHooks, ...dispatcherParams } = params;
  return await dispatchInboundMessageWithBufferedDispatcherCore(dispatcherParams, {
    messageSending: "channel-delivery",
    ...(suppressOutboundHooks
      ? { outboundHooks: "disabled" as const }
      : { onReplyPayloadSuppressed }),
  });
}

type PlainInboundDispatcherParams = Omit<
  BufferedInboundDispatcherParams,
  "dispatcherOptions" | "dispatchReplyFromConfig"
> & {
  dispatcherOptions: ReplyDispatcherOptions;
};

async function dispatchInboundMessageWithPlainDispatcherCore(
  params: PlainInboundDispatcherParams,
  messageSending: "legacy" | "projected",
): Promise<DispatchInboundResult> {
  return withInboundTurn(params, () => dispatchPlain(params, messageSending));
}

async function dispatchPlain(
  params: PlainInboundDispatcherParams,
  messageSending: "legacy" | "projected",
): Promise<DispatchInboundResult> {
  const finalized = finalizeInboundContext(params.ctx);
  const { replyPayloadRunState, replyPayloadBeforeDeliver, beforeDeliver } =
    prepareInboundReplyHooks(finalized, params.replyOptions, params.dispatcherOptions, {
      messageSending,
    });
  const dispatcher = createReplyDispatcher({
    ...params.dispatcherOptions,
    beforeDeliver,
  });
  markReplyPayloadSendingBeforeDeliverInstalled(dispatcher, replyPayloadBeforeDeliver);
  return await dispatchInboundMessageCore({
    ctx: finalized,
    cfg: params.cfg,
    dispatcher,
    toolsAllow: params.toolsAllow,
    replyResolver: params.replyResolver,
    replyOptions: params.replyOptions,
    replyPayloadRunState,
    onSessionMetadataChanges: params.onSessionMetadataChanges,
  });
}

export async function dispatchInboundMessageWithDispatcher(
  params: Omit<PlainInboundDispatcherParams, "onSessionMetadataChanges">,
): Promise<DispatchInboundResult> {
  return await dispatchInboundMessageWithPlainDispatcherCore(params, "legacy");
}

type ProjectedOptions = Omit<ReplyDispatcherOptions, "beforeDeliver" | "beforeDeliverOptions">;

export async function dispatchInboundMessageWithProjectedDispatcher(
  params: Omit<PlainInboundDispatcherParams, "dispatcherOptions"> & {
    dispatcherOptions: ProjectedOptions;
  },
): Promise<DispatchInboundResult> {
  return await dispatchInboundMessageWithPlainDispatcherCore(params, "projected");
}
