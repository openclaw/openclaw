import {
  deriveInboundMessageHookContext,
  fireAndForgetHook,
  toPluginMessageContext,
  toPluginMessageReceivedEvent,
} from "openclaw/plugin-sdk/hook-runtime";
import { getGlobalHookRunner } from "openclaw/plugin-sdk/plugin-runtime";
import type { WhatsAppPollEvent } from "./poll-events.js";

export function emitWhatsAppPollEventHook(params: {
  event: WhatsAppPollEvent;
  accountId: string;
}): void {
  const runner = getGlobalHookRunner();
  if (!runner) {
    return;
  }
  const event = params.event;
  const senderId = event.kind === "poll_vote" ? event.voterJid : event.pollCreatorJid;
  const senderName = event.kind === "poll_vote" ? event.voterName : event.senderName;
  const content = event.kind === "poll_created" ? event.question : event.selectedOptions.join(", ");
  const canonical = deriveInboundMessageHookContext({
    From: event.groupJid,
    To: event.groupJid,
    OriginatingChannel: "whatsapp",
    OriginatingTo: event.groupJid,
    Provider: "whatsapp",
    Surface: "whatsapp",
    AccountId: params.accountId,
    MessageSid: event.updateId,
    MessageSidFull: event.updateId,
    SenderId: senderId,
    SenderName: senderName,
    Timestamp: event.timestampMs,
    Body: content,
    RawBody: content,
    BodyForAgent: content,
    ProviderUpdateId: event.updateId,
    ProviderUpdateKind: event.kind,
    ProviderMessageTimestamp: event.timestampMs,
    CommandAuthorized: false,
  });
  const context = toPluginMessageContext(canonical);
  if (!runner.hasHooks("message_received", context)) {
    return;
  }
  const pluginEvent = toPluginMessageReceivedEvent(canonical);
  pluginEvent.metadata = { ...pluginEvent.metadata, whatsappPoll: event };
  fireAndForgetHook(
    runner.runMessageReceived(pluginEvent, context),
    "whatsapp poll message_received plugin hook failed",
  );
}
