import { warnPluginSdkDeprecation } from "../../plugins/sdk-deprecation.js";
import type {
  PluginHookReplyDispatchContext,
  PluginHookReplyDispatchEvent,
  PluginHookReplyDispatchResult,
} from "../../plugins/types.js";
import { createLazyRuntimeModule } from "../../shared/lazy-runtime.js";
import { readReplyDispatchChatOperatorAuthority } from "./acp-same-chat-authority.js";
import { hasExplicitCommandContextText } from "./context-text.js";
import { acpMediaTitleSources } from "./dispatch-acp-media-title.js";
import { finalizeInboundContextForSdk, isFinalizedInboundContext } from "./inbound-context.js";

const loadDispatchAcpRuntime = createLazyRuntimeModule(() => import("./dispatch-acp.runtime.js"));

export async function tryDispatchAcpReplyHookCore(
  event: PluginHookReplyDispatchEvent,
  ctx: PluginHookReplyDispatchContext,
): Promise<PluginHookReplyDispatchResult | void> {
  const finalizedCtx = isFinalizedInboundContext(event.ctx)
    ? event.ctx
    : finalizeInboundContextForSdk(event.ctx);
  if (
    event.sendPolicy === "deny" &&
    !event.suppressUserDelivery &&
    !hasExplicitCommandContextText(finalizedCtx) &&
    !event.isTailDispatch
  ) {
    return;
  }
  const runtime = await loadDispatchAcpRuntime();
  const bypassForCommand = await runtime.shouldBypassAcpDispatchForCommand(finalizedCtx, ctx.cfg);

  if (
    event.sendPolicy === "deny" &&
    !event.suppressUserDelivery &&
    !bypassForCommand &&
    !event.isTailDispatch
  ) {
    return;
  }

  if (!event.shouldSendToolSummariesAsync || !event.shouldSendFullToolDetailsAsync) {
    warnPluginSdkDeprecation({
      family: "reply-visibility",
      method: "tryDispatchAcpReplyHook boolean visibility inputs",
      replacement: "shouldSendToolSummariesAsync and shouldSendFullToolDetailsAsync predicates",
    });
  }
  const legacyFullToolDetails = event.shouldSendFullToolDetailsAsync
    ? undefined
    : event.shouldSendFullToolDetails;
  let titleSource: string | undefined;
  const result = await runtime.tryDispatchAcpReply({
    ctx: finalizedCtx,
    cfg: ctx.cfg,
    dispatcher: ctx.dispatcher,
    runId: event.runId,
    sessionKey: event.sessionKey,
    toolsAllow: event.toolsAllow,
    images: event.images,
    abortSignal: ctx.abortSignal,
    inboundAudio: event.inboundAudio,
    sessionTtsAuto: event.sessionTtsAuto,
    ttsChannel: event.ttsChannel,
    suppressUserDelivery: event.suppressUserDelivery,
    suppressReplyLifecycle: event.suppressReplyLifecycle === true || event.sendPolicy === "deny",
    sourceReplyDeliveryMode: event.sourceReplyDeliveryMode,
    shouldRouteToOriginating: event.shouldRouteToOriginating,
    originatingChannel: event.originatingChannel,
    originatingTo: event.originatingTo,
    originatingAccountId: event.originatingAccountId,
    originatingThreadId: event.originatingThreadId,
    originatingChatType: event.originatingChatType,
    shouldSendToolSummaries: async () =>
      event.shouldSendToolSummariesAsync
        ? await event.shouldSendToolSummariesAsync()
        : event.shouldSendToolSummaries,
    shouldSendFullToolDetails: async () =>
      event.shouldSendFullToolDetailsAsync
        ? await event.shouldSendFullToolDetailsAsync()
        : legacyFullToolDetails === true,
    bypassForCommand,
    onReplyStart: ctx.onReplyStart,
    onAgentRunStart: ctx.onAgentRunStart,
    onPreparedAgentRunStart: ctx.onPreparedAgentRunStart,
    onMediaTitleSource: (source) => {
      titleSource = source;
    },
    turnAdoption: ctx.turnAdoption,
    userTurnTranscriptRecorder: ctx.userTurnTranscriptRecorder,
    prepareAssistantTranscriptMessage: ctx.prepareAssistantTranscriptMessage,
    recordProcessed: ctx.recordProcessed,
    markIdle: ctx.markIdle,
    chatOperatorAuthority: readReplyDispatchChatOperatorAuthority(ctx),
  });

  if (!result) {
    return;
  }

  const claim = {
    handled: true,
    queuedFinal: result.queuedFinal,
    counts: result.counts,
  };
  if (titleSource && !ctx.abortSignal?.aborted) {
    acpMediaTitleSources.getStore()?.set(claim, titleSource);
  }
  return claim;
}
