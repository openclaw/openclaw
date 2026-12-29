import type { GatewayEventFrame } from "../../api/gateway.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { visibleStoredSessionMatches } from "../../lib/sessions/navigation.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { collectChatOutboxes } from "./chat-outbox-scopes.ts";
import type { ChatHost } from "./chat-send-contract.ts";

export async function resumeStoredChatOutboxes(host: ChatHost, event?: GatewayEventFrame) {
  if (!host.connected || !host.client || collectChatOutboxes(host, event).length === 0) {
    return;
  }
  const connectionIsCurrent = captureChatConnectionOwner(host);
  const { resumeStoredChatOutboxes: resume, chatOutboxDrainDependencies } =
    await import("./chat-send-delivery.runtime.ts");
  if (connectionIsCurrent()) {
    await resume(host, chatOutboxDrainDependencies, event);
  }
}

export async function flushChatQueueForEvent(host: ChatHost, event?: GatewayEventFrame) {
  const outboxes = event ? collectChatOutboxes(host, event) : listStoredChatOutboxes(host);
  if (
    !outboxes.some((outbox) => visibleStoredSessionMatches(host, outbox.sessionKey, outbox.agentId))
  ) {
    return;
  }
  const connectionIsCurrent = captureChatConnectionOwner(host);
  const { flushStoredChatOutbox, chatOutboxDrainDependencies } =
    await import("./chat-send-delivery.runtime.ts");
  if (connectionIsCurrent()) {
    await flushStoredChatOutbox(host, chatOutboxDrainDependencies);
  }
}
