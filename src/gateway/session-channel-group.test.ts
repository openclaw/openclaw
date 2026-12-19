import { describe, expect, it } from "vitest";
import { buildChannelInboundEventContext } from "../channels/inbound-event/context.js";
import { deriveSessionOrigin } from "../config/sessions/metadata.js";
import {
  projectSessionSharingEntry,
  sessionSharingEntriesEqual,
} from "../config/sessions/session-accessor.sqlite-entry-cache.types.js";
import { normalizeSessionDeliveryState } from "../utils/delivery-context.shared.js";
import {
  resolveAdmittedTelegramParentRoute,
  resolveTelegramSessionGroup,
  type TelegramSessionGroupEntry,
} from "./session-channel-group.js";

const accountId = "test-bot";
const groupId = "-1001234567890";

function ingressGroup(topic?: number) {
  const conversationId = topic === undefined ? groupId : `${groupId}:topic:${topic}`;
  const replyTarget = `telegram:${topic === 1 ? groupId : conversationId}`;
  const sessionKey = `agent:main:telegram:group:${conversationId}`;
  const ctx = buildChannelInboundEventContext({
    channel: "telegram",
    provider: "telegram",
    surface: "telegram",
    accountId,
    messageId: "1",
    from: `telegram:group:${conversationId}`,
    sender: { id: "9001" },
    conversation: {
      kind: "group",
      id: groupId,
      routePeer: { kind: "group", id: conversationId },
      threadId: topic?.toString(),
    },
    route: { agentId: "main", accountId, routeSessionKey: sessionKey },
    reply: { to: replyTarget, messageThreadId: topic },
    message: { rawBody: "Continue the delegated work" },
  });
  const origin = deriveSessionOrigin(ctx);
  const delivery = normalizeSessionDeliveryState({ origin });
  if (delivery.kind !== "external") {
    throw new Error("Expected the inbound Telegram context to record external delivery");
  }
  const entry = {
    sessionId: "parent",
    lifecycleRevision: "revision",
    createdVia: "channel",
    delivery,
  } satisfies TelegramSessionGroupEntry;
  return { sessionKey, conversationId, entry, delivery };
}

describe("Telegram channel-created group ownership", () => {
  it("keeps the group route through the same access projection used for a followup", () => {
    const { sessionKey, entry } = ingressGroup(42);
    const current = { ...entry, updatedAt: 1, lifecycleRevision: undefined };
    const projected = projectSessionSharingEntry(current);
    expect(
      resolveAdmittedTelegramParentRoute(sessionKey, projected, current.sessionId)?.groupId,
    ).toBe(groupId);
    expect(resolveTelegramSessionGroup(sessionKey, projected)).toBeUndefined();
    const changed = { ...current, delivery: ingressGroup(43).delivery };
    expect(sessionSharingEntriesEqual(current, changed, "session-access")).toBe(false);
    expect(
      resolveAdmittedTelegramParentRoute(
        sessionKey,
        projectSessionSharingEntry(changed),
        current.sessionId,
      ),
    ).toBeUndefined();
    expect(
      projectSessionSharingEntry({ ...current, createdVia: undefined }).delivery,
    ).toBeUndefined();
  });

  it.each([undefined, 1, 42])(
    "recognizes normal ingress without a native channel ID for topic %s",
    (topic) => {
      const { sessionKey, conversationId, entry, delivery } = ingressGroup(topic);
      expect(delivery.origin.nativeChannelId).toBeUndefined();
      expect(resolveTelegramSessionGroup(sessionKey, entry)).toEqual({
        accountId,
        groupId,
        conversationId,
      });
    },
  );

  it("retains the explicitly recorded native channel ID when it agrees", () => {
    const { sessionKey, conversationId, entry, delivery } = ingressGroup(42);
    expect(
      resolveTelegramSessionGroup(sessionKey, {
        ...entry,
        delivery: { ...delivery, origin: { ...delivery.origin, nativeChannelId: conversationId } },
      }),
    ).toEqual({ accountId, groupId, conversationId });
  });

  it("requires the inbound origin to agree with the canonical topic route", () => {
    const { sessionKey, entry, delivery } = ingressGroup(42);
    expect(
      resolveTelegramSessionGroup(sessionKey, {
        ...entry,
        delivery: { ...delivery, origin: { ...delivery.origin, threadId: 43 } },
      }),
    ).toBeUndefined();
    expect(resolveTelegramSessionGroup(sessionKey.replace(":42", ":43"), entry)).toBeUndefined();
  });

  it("binds a revisionless ingress route only to the admitted parent instance", () => {
    const { sessionKey, conversationId, entry, delivery } = ingressGroup(4);
    const reserved = { ...entry, lifecycleRevision: undefined };
    expect(resolveTelegramSessionGroup(sessionKey, reserved)).toBeUndefined();
    const read = (candidate: TelegramSessionGroupEntry) =>
      resolveAdmittedTelegramParentRoute(sessionKey, candidate, "parent");
    expect(read(reserved)).toEqual({ accountId, groupId, conversationId });
    expect(read({ ...reserved, sessionId: "rotated" })).toBeUndefined();
    expect(read({ ...reserved, archivedAt: 123 })).toBeUndefined();
    expect(read({ ...reserved, incognito: true })).toBeUndefined();
    expect(read({ ...reserved, visibility: "draft" })).toBeUndefined();
    expect(
      read({ ...reserved, delivery: { ...delivery, origin: { ...delivery.origin, threadId: 5 } } }),
    ).toBeUndefined();
    expect(
      resolveAdmittedTelegramParentRoute(sessionKey.replace(":4", ":5"), reserved, "parent"),
    ).toBeUndefined();
  });
});
