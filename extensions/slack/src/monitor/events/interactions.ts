import type { AllMiddlewareArgs, SlackShortcutMiddlewareArgs } from "@slack/bolt";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { authorizeSlackSystemEventSender } from "../auth.js";
import type { SlackMonitorContext } from "../context.js";
import { resolveSlackInteractionEventScope } from "../event-scope.js";
import { resolveSlackSenderAuthentication } from "../ingress.js";
import type { SlackMessageHandler } from "../message-handler.js";
import {
  bindSlackInteractionCapture,
  enqueueSlackInteractionEvent,
  resolveSlackInteractionDestination,
} from "./interaction-event.js";
import { registerSlackBlockActionHandler } from "./interactions.block-actions.js";
import { registerModalLifecycleHandler } from "./interactions.modal.js";

type SlackShortcutHandlerArgs = SlackShortcutMiddlewareArgs &
  Pick<AllMiddlewareArgs, "context" | "client">;

export function registerSlackInteractionEvents(params: {
  ctx: SlackMonitorContext;
  handleSlackMessage: SlackMessageHandler;
  trackEvent?: () => void;
}) {
  const { ctx, trackEvent } = params;
  const { captureRoute, canUseRoomFallback } = bindSlackInteractionCapture(ctx);
  registerSlackBlockActionHandler({ ...params, captureRoute });
  params.ctx.app.shortcut(/.+/, async (args: SlackShortcutHandlerArgs) => {
    const { ack, body, respond } = args;
    await ack();
    const runtimeContext = await params.ctx.readRuntimeContext();
    const eventScope = resolveSlackInteractionEventScope(runtimeContext, args, "shortcut");
    if (eventScope === null) {
      return;
    }

    const callbackId = body.callback_id?.trim();
    const userId = body.user?.id?.trim();
    if (!callbackId || !userId) {
      runtimeContext.runtime.log?.("slack:interaction drop shortcut reason=invalid-payload");
      return;
    }
    params.trackEvent?.();

    const isMessageShortcut = body.type === "message_action";
    const messageBody = isMessageShortcut ? body : undefined;
    const channelId = messageBody?.channel.id?.trim() || undefined;
    if (isMessageShortcut && !channelId) {
      runtimeContext.runtime.log?.(
        `slack:interaction drop shortcut callback=${callbackId} user=${userId} reason=missing-channel`,
      );
      return;
    }
    const threadTs = normalizeOptionalString(messageBody?.message.thread_ts);
    const senderAuthentication = resolveSlackSenderAuthentication(args.context);
    const auth = await authorizeSlackSystemEventSender({
      ctx: runtimeContext,
      senderAuthentication,
      eventScope,
      senderId: userId,
      channelId,
      channelType: isMessageShortcut ? undefined : "im",
      expectedSenderId: userId,
      interactiveEvent: true,
    });
    if (!auth.allowed) {
      runtimeContext.runtime.log?.(
        `slack:interaction drop shortcut callback=${callbackId} user=${userId} reason=${auth.reason ?? "unauthorized"}`,
      );
      return;
    }

    const interactionType = isMessageShortcut ? "message_shortcut" : "global_shortcut";
    const messageTs = messageBody?.message.ts || messageBody?.message_ts;
    const teamId = args.context.teamId;
    const eventPayload = {
      interactionType,
      actionId: `shortcut:${callbackId}`,
      callbackId,
      userId,
      teamId,
      triggerId: body.trigger_id,
      actionTs: body.action_ts,
      channelId,
      channelName: messageBody?.channel.name,
      messageTs,
      threadTs,
      messageUserId: messageBody?.message.user,
      messageText: messageBody?.message.text,
      responseUrl: messageBody?.response_url,
    };
    const replyPrivately =
      normalizeOptionalString(messageBody?.response_url) && respond
        ? async () => {
            await respond({
              text: "This shortcut didn't reach the agent. Send your request as a message.",
              response_type: "ephemeral",
              replace_original: false,
            });
          }
        : undefined;
    if (auth.missingProfileScope && (!replyPrivately || senderAuthentication !== "verified")) {
      return;
    }
    const destination = await resolveSlackInteractionDestination(runtimeContext, auth, {
      interaction: auth.missingProfileScope ? "revalidate" : "capture",
      channelId,
      senderId: userId,
      threadTs,
      eventScope,
    });
    const route = await captureRoute(destination, {
      ctx: runtimeContext,
      eventScope,
      senderId: userId,
      senderAuthentication,
      channelId,
      threadTs,
      hasPrivateResponse: replyPrivately !== undefined,
      onNotStarted: replyPrivately,
    });
    if (!route || !runtimeContext.isRuntimePolicyCurrent()) {
      return;
    }
    const contextKey = [
      "slack:interaction:shortcut",
      interactionType,
      teamId,
      callbackId,
      channelId,
      messageTs,
      body.action_ts,
    ]
      .filter(Boolean)
      .join(":");

    runtimeContext.runtime.log?.(
      `slack:interaction ${interactionType} callback=${callbackId} user=${userId} channel=${channelId ?? "direct"}`,
    );
    await enqueueSlackInteractionEvent(
      eventPayload,
      route,
      contextKey,
      runtimeContext.runtime.log,
      route.onNotStarted,
    );
  });

  for (const interactionType of ["view_submission", "view_closed"] as const) {
    registerModalLifecycleHandler({
      ctx,
      captureRoute,
      canUseRoomFallback,
      trackEvent,
      interactionType,
    });
  }
}
