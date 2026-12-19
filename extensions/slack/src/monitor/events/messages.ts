import type { AllMiddlewareArgs, SlackEventMiddlewareArgs } from "@slack/bolt";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { danger, logVerbose, shouldLogVerbose } from "openclaw/plugin-sdk/runtime-env";
import {
  asOptionalRecord as asRecord,
  normalizeOptionalString as asString,
  readNonBlankString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { enqueueRoutedSystemEvent } from "openclaw/plugin-sdk/system-event-runtime";
import { noteSlackDraftConversationMessage } from "../../draft-message-boundaries.js";
import type { SlackAppMentionEvent, SlackMessageEvent } from "../../types.js";
import { normalizeSlackChannelType } from "../channel-type.js";
import type { SlackMonitorContext } from "../context.js";
import { resolveSlackMonitorEventScope, type SlackEventScope } from "../event-scope.js";
import { slackInboundLog } from "../inbound-log.js";
import { resolveSlackIngressTurnLifecycle, resolveSlackSenderAuthentication } from "../ingress.js";
import type { SlackMessageHandler } from "../message-handler.js";
import { editSlackRoomHistory } from "../message-handler/room-history-edits.js";
import { invalidateSlackThreadStarter, resolveSlackHistoryMessageText } from "../thread.js";
import type { SlackMessageChangedEvent } from "../types.js";
import { resolveSlackMessageSubtypeHandler } from "./message-subtype-handlers.js";
import { authorizeAndResolveSlackSystemEventContext } from "./system-event-context.js";

function isBotAuthoredEnterpriseEvent(event: { bot_id?: unknown; subtype?: unknown }): boolean {
  return Boolean(asString(event.bot_id)) || event.subtype === "bot_message";
}

function resolveAssistantMessageChangedSender(params: {
  message?: Record<string, unknown>;
  botUserId: string;
}): string | undefined {
  const payload = asRecord(asRecord(params.message?.metadata)?.event_payload);
  if (!payload) {
    return undefined;
  }
  const candidates = new Set<string>();
  for (const key of ["user", "user_id", "actor_user_id", "author_user_id", "slack_user_id"]) {
    const id = asString(payload[key]);
    if (id && id !== params.botUserId && /^[UW][A-Z0-9]+$/.test(id)) {
      candidates.add(id);
    }
  }
  return candidates.size === 1 ? [...candidates][0] : undefined;
}

function isSelfAttributedMessageChange(params: {
  event: SlackMessageChangedEvent;
  message?: Record<string, unknown>;
  ctx: SlackMonitorContext;
}): boolean {
  const topUser = asString((params.event as SlackMessageChangedEvent & { user?: unknown }).user);
  const messageUser = asString(params.message?.user);
  const messageBotId = asString(params.message?.bot_id);
  return (
    (Boolean(params.ctx.botUserId) &&
      (topUser === params.ctx.botUserId || messageUser === params.ctx.botUserId)) ||
    (Boolean(params.ctx.botId) && messageBotId === params.ctx.botId)
  );
}

function resolveAssistantMessageChangedInbound(params: {
  event: SlackMessageEvent;
  ctx: SlackMonitorContext;
}): SlackMessageEvent | undefined {
  if (params.event.subtype !== "message_changed") {
    return undefined;
  }
  const changed = params.event as SlackMessageChangedEvent;
  const message = asRecord(changed.message);
  if (!message || !isSelfAttributedMessageChange({ event: changed, message, ctx: params.ctx })) {
    return undefined;
  }
  const channelType = normalizeSlackChannelType(
    asString((changed as SlackMessageChangedEvent & { channel_type?: unknown }).channel_type),
    changed.channel,
  );
  if (channelType !== "im") {
    return undefined;
  }
  const senderId = resolveAssistantMessageChangedSender({
    message,
    botUserId: params.ctx.botUserId,
  });
  if (!senderId) {
    if (shouldLogVerbose()) {
      logVerbose(
        `slack: assistant_app_thread message_changed in DM channel=${changed.channel} dropped: no sender resolved from metadata`,
      );
    }
    return undefined;
  }
  return {
    type: "message",
    channel: changed.channel ?? params.event.channel,
    channel_type: "im",
    user: senderId,
    text: asString(message.text),
    ts: asString(message.ts) ?? asString(changed.event_ts),
    thread_ts: asString(message.thread_ts),
    event_ts: changed.event_ts,
    assistant_thread:
      asRecord(message.assistant_thread) ??
      asRecord(
        (changed as SlackMessageChangedEvent & { assistant_thread?: unknown }).assistant_thread,
      ),
    files: Array.isArray(message.files) ? (message.files as SlackMessageEvent["files"]) : undefined,
    attachments: Array.isArray(message.attachments)
      ? (message.attachments as SlackMessageEvent["attachments"])
      : undefined,
    blocks: Array.isArray(message.blocks)
      ? (message.blocks as SlackMessageEvent["blocks"])
      : undefined,
  };
}

export function registerSlackMessageEvents(params: {
  ctx: SlackMonitorContext;
  handleSlackMessage: SlackMessageHandler;
}) {
  const { ctx, handleSlackMessage } = params;

  const noteConversationMessage = (
    message: SlackMessageEvent | SlackAppMentionEvent,
    eventScope?: SlackEventScope,
  ) => {
    noteSlackDraftConversationMessage({
      accountId: ctx.accountId,
      teamId: eventScope?.teamId,
      channelId: message.channel,
      threadTs: message.thread_ts,
      messageTs: message.ts ?? message.event_ts,
      userId: asString(message.user),
      botUserId: ctx.botUserId,
      botId: asString(message.bot_id),
      subtype: "subtype" in message ? asString(message.subtype) : undefined,
    });
  };

  for (const source of ["message", "app_mention"] as const) {
    ctx.app.event(
      source,
      async ({
        event,
        body,
        context,
        client,
      }: SlackEventMiddlewareArgs<typeof source> & AllMiddlewareArgs) => {
        const turnAdoptionLifecycle = resolveSlackIngressTurnLifecycle(context);
        try {
          const eventScope = resolveSlackMonitorEventScope({
            ctx,
            body,
            context,
            client,
            onDrop: (reason) => logVerbose(`slack: drop event (${reason})`),
          });
          if (eventScope === null || ctx.shouldDropMismatchedSlackEvent(body)) {
            return;
          }
          const message = event as SlackMessageEvent;
          let assistantChangedInbound: SlackMessageEvent | undefined;
          if (source === "message") {
            ctx.rememberSlackChannelType(message.channel, message.channel_type, eventScope);
            if (
              event.type === "message" &&
              (event.subtype === "message_changed" || event.subtype === "message_deleted")
            ) {
              const editedTs =
                event.subtype === "message_changed"
                  ? (event.message?.ts ?? event.previous_message?.ts)
                  : event.deleted_ts;
              if (editedTs) {
                invalidateSlackThreadStarter({
                  channelId: message.channel,
                  threadTs: editedTs,
                  workspaceScope: {
                    accountId: ctx.accountId,
                    teamId: eventScope?.teamId ?? ctx.teamId,
                  },
                });
              }
            }
            assistantChangedInbound = resolveAssistantMessageChangedInbound({
              event: message,
              ctx,
            });
            if (
              !assistantChangedInbound &&
              message.subtype === "message_changed" &&
              isSelfAttributedMessageChange({
                event: message as SlackMessageChangedEvent,
                message: asRecord((message as SlackMessageChangedEvent).message),
                ctx,
              })
            ) {
              return;
            }

            const subtypeHandler = assistantChangedInbound
              ? undefined
              : resolveSlackMessageSubtypeHandler(message);
            if (subtypeHandler) {
              if (event.type === "message" && event.subtype === "message_changed") {
                const edited = asRecord(event.message);
                const senderId = asString(edited?.user) ?? asString(edited?.bot_id);
                const ts = asString(edited?.ts);
                const revision = asRecord(edited?.edited);
                const editor = asString(revision?.user);
                const editedMessage = event.message;
                if (editedMessage && ts && senderId && (!editor || editor === senderId)) {
                  await editSlackRoomHistory(
                    ctx,
                    eventScope,
                    message.channel,
                    ts,
                    senderId,
                    () =>
                      resolveSlackHistoryMessageText(
                        {
                          text: typeof edited?.text === "string" ? edited.text : undefined,
                          blocks: Array.isArray(edited?.blocks) ? edited.blocks : undefined,
                          attachments:
                            "attachments" in editedMessage ? editedMessage.attachments : undefined,
                          files: "files" in editedMessage ? editedMessage.files : undefined,
                        },
                        readNonBlankString,
                      ) ?? (typeof edited?.text === "string" ? "" : undefined),
                    Number(asString(revision?.ts) ?? event.event_ts),
                  );
                }
              }
              const ingressContext = await authorizeAndResolveSlackSystemEventContext({
                ctx,
                senderId: subtypeHandler.senderId,
                channelId: message.channel,
                threadTs: subtypeHandler.threadTs,
                eventKind: subtypeHandler.eventKind,
                eventScope,
              });
              if (!ingressContext) {
                return;
              }
              enqueueRoutedSystemEvent(
                subtypeHandler.describe(ingressContext.channelLabel),
                ingressContext.route,
                {
                  contextKey: `${subtypeHandler.contextKey}:${body.event_id}`,
                },
              );
              return;
            }
          } else {
            const mention = event as SlackAppMentionEvent;
            if (eventScope && isBotAuthoredEnterpriseEvent(mention)) {
              logVerbose("slack: drop enterprise bot-authored app_mention");
              return;
            }

            const { type: channelType, lookupFailureCategory } = await (async (): Promise<{
              type: SlackMessageEvent["channel_type"] | undefined;
              lookupFailureCategory?: Awaited<
                ReturnType<SlackMonitorContext["resolveChannelName"]>
              >["lookupFailureCategory"];
            }> => {
              const explicitType = asString(mention.channel_type);
              if (explicitType) {
                return { type: normalizeSlackChannelType(explicitType, mention.channel) };
              }
              const rememberedType = ctx.recallSlackChannelType(mention.channel, eventScope);
              if (rememberedType) {
                return { type: normalizeSlackChannelType(rememberedType, mention.channel) };
              }
              const resolved = await ctx.resolveChannelName(mention.channel, eventScope);
              return {
                type: resolved.type
                  ? normalizeSlackChannelType(resolved.type, mention.channel)
                  : undefined,
                lookupFailureCategory: resolved.lookupFailureCategory,
              };
            })();
            if (!channelType) {
              const channelId = /^[CDG][A-Z0-9]{1,32}$/.test(mention.channel)
                ? mention.channel
                : "unrecognized";
              const category = lookupFailureCategory ?? "missing_type";
              slackInboundLog.info(
                `Slack app_mention skipped: conversation type unresolved; channelId=${channelId} lookupFailureCategory=${category}; waiting for message event`,
                { channelId, lookupFailureCategory: category },
              );
              return;
            }
            if (channelType === "im" || channelType === "mpim") {
              return;
            }
          }
          const inbound = assistantChangedInbound ?? message;
          noteConversationMessage(inbound, eventScope);
          await handleSlackMessage(inbound, {
            source,
            senderAuthentication: assistantChangedInbound
              ? undefined
              : resolveSlackSenderAuthentication(context),
            ...(source === "app_mention" ? { wasMentioned: true } : {}),
            eventScope,
            ...(turnAdoptionLifecycle ? { turnAdoptionLifecycle } : {}),
            ...(eventScope || turnAdoptionLifecycle ? { awaitDispatch: true } : {}),
          });
        } catch (err) {
          if (turnAdoptionLifecycle) {
            throw err;
          }
          const handler = source === "app_mention" ? "mention handler" : "handler";
          ctx.runtime.error?.(danger(`slack ${handler} failed: ${formatErrorMessage(err)}`));
        }
      },
    );
  }
}
