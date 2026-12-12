import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createMessageToolTurnAuthority } from "../agents/tools/message-tool-turn-authority.js";
import {
  isTrustedMessageActionTurnIngress as isTrustedIngress,
  mintMessageActionTurnCapability as mintCapability,
  resolveMessageActionTurnAuthorization as resolveAuthorization,
  resolveMessageActionTurnCapability as resolveCapability,
  resolveSessionOpeningReceipt,
  runSessionOpeningCreationOnce,
  revokeMessageActionTurnCapability as revokeCapability,
} from "./message-action-turn-capability.js";

const identity = { agentId: "main", runId: "run-1", sessionKey: "session-1" };

function issue(overrides: Partial<Parameters<typeof mintCapability>[0]>) {
  const params = { ...identity, ...overrides };
  const token = mintCapability(params);
  onTestFinished(() => {
    revokeCapability(token);
  });
  return { ...params, token };
}

describe("message action turn capability", () => {
  it("keeps a delivery-only restriction private without granting channel context", async () => {
    const assertCurrent = vi.fn();
    const beforeAttempt = vi.fn(async () => {
      revokeCapability(lookup.token);
    });
    const lookup = issue({ deliveryAttempt: { beforeAttempt, assertCurrent } });
    const authorization = resolveAuthorization(lookup);
    const restriction = authorization?.deliveryAttempt;
    expect(resolveCapability(lookup)).not.toHaveProperty("deliveryAttempt");
    expect([
      authorization?.scheduled,
      authorization?.toolContext,
      authorization?.requesterAccountId,
    ]).toEqual([undefined, undefined, undefined]);
    const authority = createMessageToolTurnAuthority({ ...lookup, getConfig: () => ({}) });
    expect(authority.beginInvocation("send").hasChannelTurnContext).toBe(false);
    expect(restriction).toBeDefined();
    await expect(restriction!.beforeAttempt()).rejects.toThrow(
      "turn capability is no longer active",
    );
    expect(beforeAttempt).toHaveBeenCalledOnce();
    expect(assertCurrent).toHaveBeenCalledOnce();
    expect(restriction!.assertCurrent).toThrow("turn capability is no longer active");
    expect(beforeAttempt).toHaveBeenCalledOnce();
  });

  it("keeps dashboard permission private and rejects a retained grant after revocation", () => {
    const assertSourceCurrent = vi.fn();
    const lookup = issue({ assertDashboardReadCurrent: assertSourceCurrent });
    const authorization = resolveAuthorization(lookup);
    const assertCurrent = authorization?.assertDashboardReadCurrent;
    expect(resolveCapability(lookup)).not.toHaveProperty("assertDashboardReadCurrent");
    expect([authorization?.toolContext, authorization?.scheduled]).toEqual([undefined, undefined]);
    expect(assertCurrent).toBeTypeOf("function");
    assertCurrent?.();
    expect(assertSourceCurrent).toHaveBeenCalledOnce();
    revokeCapability(lookup.token);
    expect(assertCurrent).toThrow("turn capability is no longer active");
    expect(assertSourceCurrent).toHaveBeenCalledOnce();
  });

  it("admits channel ingress but rejects Gateway and internal run sources", () => {
    expect(["whatsapp", "matrix", "webchat", "cron", undefined].map(isTrustedIngress)).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
  });

  it("resolves only for the exact admitted run identity", () => {
    const admittedIdentity = {
      agentId: "main",
      runId: "run-1",
      sessionKey: "agent:main:matrix:direct:room-1",
      sessionId: "session-1",
    };
    const context = {
      sourceReplySessionKey: "agent:main:main",
      requesterAccountId: "ops",
      requesterSenderId: "@sender:example.org",
      requesterSenderName: "Sender Name",
      requesterSenderUsername: "sender-user",
      requesterSenderE164: "+15551234567",
      toolContext: {
        currentChannelProvider: "matrix",
        currentChannelId: "!room-1:example.org",
        currentChatType: "direct",
        currentSourceTurnId: "channel-user:v1:source-1",
      },
    } as const;
    const lookup = issue({ ...admittedIdentity, ...context, nowMs: 1000, ttlMs: 5000 });
    expect(resolveCapability({ ...lookup, nowMs: 2000 })).toMatchObject({
      ...context,
      sessionId: "session-1",
      expiresAtMs: 6000,
    });

    for (const mismatch of [
      { agentId: "other" },
      { runId: "run-2" },
      { sessionKey: "agent:main:matrix:direct:room-2" },
      { sessionId: "session-2" },
    ]) {
      expect(resolveCapability({ ...lookup, ...mismatch, nowMs: 2000 })).toBeUndefined();
    }
  });

  it("binds a session opener to one confirmed root and its first reply", () => {
    const lookup = issue({});
    const record = resolveAuthorization(lookup)?.recordSessionOpeningDelivery;
    expect(record).toBeTypeOf("function");

    record?.({
      kind: "root",
      channel: "slack",
      accountId: "default",
      conversationSessionKey: "agent:main:slack:channel:c1",
      messageId: "171.222",
      parentSessionKey: "agent:main:slack:channel:c1:thread:171.222",
      parentSessionId: "root-session",
      title: "2026-12-08, Atomic opener #1, continue",
    });
    expect(resolveSessionOpeningReceipt({ ...lookup, messageId: "171.222" })).toMatchObject({
      firstReplyConfirmed: false,
    });

    record?.({
      kind: "reply",
      channel: "slack",
      accountId: "default",
      conversationSessionKey: "agent:main:slack:channel:c1",
      threadId: "other-root",
    });
    expect(resolveSessionOpeningReceipt({ ...lookup, messageId: "171.222" })).toMatchObject({
      firstReplyConfirmed: false,
    });

    record?.({
      kind: "reply",
      channel: "slack",
      accountId: "default",
      conversationSessionKey: "agent:main:slack:channel:c1",
      threadId: "171.222",
    });
    expect(resolveSessionOpeningReceipt({ ...lookup, messageId: "171.222" })).toEqual({
      channel: "slack",
      accountId: "default",
      conversationSessionKey: "agent:main:slack:channel:c1",
      messageId: "171.222",
      parentSessionKey: "agent:main:slack:channel:c1:thread:171.222",
      parentSessionId: "root-session",
      title: "2026-12-08, Atomic opener #1, continue",
      firstReplyConfirmed: true,
    });
    record?.({
      kind: "root",
      channel: "slack",
      accountId: "default",
      conversationSessionKey: "agent:main:slack:channel:c1",
      messageId: "171.222",
      parentSessionKey: "agent:main:slack:channel:c1:thread:171.222",
      parentSessionId: "replacement-root-session",
      title: "2026-12-08, Atomic opener #1, continue",
    });
    expect(resolveSessionOpeningReceipt({ ...lookup, messageId: "171.222" })).toMatchObject({
      parentSessionId: "replacement-root-session",
      firstReplyConfirmed: false,
    });
    expect(resolveSessionOpeningReceipt({ ...lookup, messageId: "unknown" })).toBeUndefined();
  });

  it("keeps equal provider message IDs isolated by destination and rejects ambiguity", async () => {
    const lookup = issue({});
    const record = resolveAuthorization(lookup)?.recordSessionOpeningDelivery;
    for (const conversationSessionKey of [
      "agent:main:telegram:channel:-1001",
      "agent:main:telegram:channel:-1002",
    ]) {
      record?.({
        kind: "root",
        channel: "telegram",
        accountId: "default",
        conversationSessionKey,
        messageId: "77",
        parentSessionKey: `${conversationSessionKey}:thread:77`,
        parentSessionId: `${conversationSessionKey}-root-session`,
        title: `Root in ${conversationSessionKey}`,
      });
    }
    record?.({
      kind: "reply",
      channel: "telegram",
      accountId: "default",
      conversationSessionKey: "agent:main:telegram:channel:-1002",
      threadId: "77",
    });

    expect(resolveSessionOpeningReceipt({ ...lookup, messageId: "77" })).toBeUndefined();
    await expect(
      runSessionOpeningCreationOnce({ ...lookup, messageId: "77" }, async () => "created"),
    ).rejects.toThrow("unavailable or ambiguous");
  });

  it("deduplicates a session opener without requiring a principal or device", async () => {
    const lookup = issue({});
    resolveAuthorization(lookup)?.recordSessionOpeningDelivery?.({
      kind: "root",
      channel: "slack",
      accountId: "default",
      conversationSessionKey: "agent:main:slack:channel:c1",
      messageId: "171.222",
      parentSessionKey: "agent:main:slack:channel:c1:thread:171.222",
      parentSessionId: "root-session",
      title: "Atomic opener",
    });
    const create = vi.fn(async () => ({ sessionKey: "agent:main:dashboard:created" }));

    const first = await runSessionOpeningCreationOnce({ ...lookup, messageId: "171.222" }, create);
    const retry = await runSessionOpeningCreationOnce({ ...lookup, messageId: "171.222" }, create);

    expect(first).toEqual({ sessionKey: "agent:main:dashboard:created" });
    expect(retry).toEqual(first);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("releases a definite pre-creation failure for a corrected retry", async () => {
    const lookup = issue({});
    resolveAuthorization(lookup)?.recordSessionOpeningDelivery?.({
      kind: "root",
      channel: "slack",
      accountId: "default",
      conversationSessionKey: "agent:main:slack:channel:c1",
      messageId: "171.222",
      parentSessionKey: "agent:main:slack:channel:c1:thread:171.222",
      parentSessionId: "root-session",
      title: "Atomic opener",
    });
    const create = vi
      .fn<() => Promise<{ details: { status: string } }>>()
      .mockResolvedValueOnce({ details: { status: "error" } })
      .mockResolvedValueOnce({ details: { status: "created" } });
    const retain = (result: { details: { status: string } }) =>
      result.details.status !== "error" && result.details.status !== "forbidden";

    await expect(
      runSessionOpeningCreationOnce({ ...lookup, messageId: "171.222" }, create, retain),
    ).resolves.toEqual({ details: { status: "error" } });
    await expect(
      runSessionOpeningCreationOnce({ ...lookup, messageId: "171.222" }, create, retain),
    ).resolves.toEqual({ details: { status: "created" } });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("preserves reply-to-first state across capability resolutions", () => {
    const hasRepliedRef = { value: false };
    const lookup = issue({
      toolContext: {
        currentChannelProvider: "matrix",
        currentChannelId: "!room:example.org",
        replyToMode: "first",
        hasRepliedRef,
      },
    });

    const first = resolveCapability(lookup);
    expect(first?.toolContext?.hasRepliedRef).toBe(hasRepliedRef);
    first!.toolContext!.hasRepliedRef!.value = true;

    const second = resolveCapability(lookup);
    expect(second?.toolContext?.hasRepliedRef).toBe(hasRepliedRef);
    expect(second?.toolContext?.hasRepliedRef?.value).toBe(true);
  });

  it("expires and revokes capabilities fail closed", () => {
    const expired = issue({ nowMs: 1000, ttlMs: 1000 });
    expect(resolveCapability({ ...expired, nowMs: 2000 })).toBeUndefined();

    const revoked = issue({ runId: "run-2", sessionKey: "session-2" });
    expect(revokeCapability(revoked.token)).toBe(true);
    expect(resolveCapability(revoked)).toBeUndefined();
  });
});
