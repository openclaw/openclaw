import path from "node:path";
import { assert, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChannelOutboundAdapter } from "../../channels/plugins/types.public.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { makeCronJob } from "../../cron/delivery.test-helpers.js";
import { TEST_SCHEDULED_TURN } from "../../cron/scheduled-occurrence.test-support.js";
import { createStructuredOutboundPayloadPlan } from "../../infra/outbound/payloads.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { setReplyPayloadMetadata } from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";
import { installRouteReplyFixture } from "./route-reply.fixture.test-support.js";
import { routePreparedReply, routeReply } from "./route-reply.js";
import { createSessionEventReplyDelivery } from "./session-event-delivery.js";

const destination = {
  cfg: {},
  channel: "matrix",
  to: "!room:example.invalid",
  replyKind: "final",
  mirror: false,
} as const;
function prepare(payload: ReplyPayload) {
  const plan = createStructuredOutboundPayloadPlan([payload])[0];
  assert(plan, "Expected a renderable prepared reply");
  return plan;
}

describe("prepared reply routing", () => {
  const fixtures = installRouteReplyFixture();
  let visible: ReplyPayload[];
  let beforeDelivery: (() => Promise<void>) | undefined;

  beforeEach(() => {
    visible = [];
    beforeDelivery = undefined;
    const outbound: ChannelOutboundAdapter = {
      deliveryMode: "direct",
      sendText: async ({ text }) => {
        visible.push({ text });
        return { channel: "matrix", messageId: "text-sent" };
      },
      sendMedia: async ({ text, mediaUrl, audioAsVoice, replyToId, onPlatformSendDispatch }) => {
        await beforeDelivery?.();
        await onPlatformSendDispatch?.();
        visible.push({ text, mediaUrl, audioAsVoice, replyToId: replyToId ?? undefined });
        return { channel: "matrix", messageId: "media-sent" };
      },
    };
    fixtures.register(outbound, {
      messaging: {
        transformReplyPayload: ({ payload }) => ({
          ...payload,
          text: `${payload.text} transformed`,
        }),
      },
      threading: { resolveReplyTransport: () => ({ replyToId: "routed-target", threadId: null }) },
    });
  });

  it.each(["raw", "prepared"] as const)(
    "preserves the %s directive contract through channel transformation and durable delivery",
    async (operation) => {
      const payload = {
        text: "[[reply_to:literal]] [[audio_as_voice]] caption",
        mediaUrl: "https://example.invalid/clip.ogg",
      };
      const params = {
        ...destination,
        cfg: { messages: { responsePrefix: "[prefix]" } },
        replyKind: "block" as const,
      };
      const result =
        operation === "prepared"
          ? await routePreparedReply({ ...params, plan: prepare(payload) })
          : await routeReply({ ...params, payload });

      expect(result).toMatchObject({ ok: true, delivered: true, messageId: "media-sent" });
      expect(visible).toEqual([
        {
          text:
            operation === "prepared"
              ? "[prefix] [[reply_to:literal]] [[audio_as_voice]] caption transformed"
              : "[prefix] caption transformed",
          mediaUrl: "https://example.invalid/clip.ogg",
          audioAsVoice: operation === "raw" ? true : undefined,
          replyToId: "routed-target",
        },
      ]);
    },
  );

  it("delivers admitted final reasoning through the prepared transport", async () => {
    const result = await routePreparedReply({
      ...destination,
      plan: prepare({ text: "Reasoning for the report.", isReasoning: true }),
    });
    expect(result).toMatchObject({ ok: true, delivered: true, messageId: "text-sent" });
    expect(visible).toEqual([{ text: "Reasoning for the report. transformed" }]);
  });

  it("sends a restart continuation as a reply to its original message in the saved thread", async () => {
    const route = {
      channel: destination.channel,
      to: destination.to,
      accountId: "fixture",
      threadId: "thread",
    };
    const scope = { agentId: "main", sessionKey: "agent:main:restart-reply" };
    const sendText = vi.fn<NonNullable<ChannelOutboundAdapter["sendText"]>>(async () => ({
      channel: "matrix",
      messageId: "sent",
    }));
    fixtures.register(
      { deliveryMode: "direct", sendText },
      {
        threading: {
          resolveReplyTransport: ({ replyToIsExplicit, replyToId }) => ({
            replyToId: replyToIsExplicit ? replyToId : null,
          }),
        },
      },
    );
    setRuntimeConfigSnapshot({});
    try {
      const delivery = createSessionEventReplyDelivery({
        ...scope,
        options: {
          ...scope,
          source: "restart",
          deliveryContext: route,
          restartReplyToId: "original-message",
        },
        signal: new AbortController().signal,
        target: () => undefined,
        route: () => route,
        prepareCurrent: async () => {},
        assertCurrent: () => {},
        assertEffectCurrent: () => {},
        sourceReplyDelivered: () => false,
      });
      await delivery.deliver(
        { text: "Checked the result", replyToId: "not-the-original" },
        "final",
      );
      expect(delivery.delivered).toBe(true);
      expect(delivery.deliveredRoutes).toEqual([
        {
          channel: destination.channel,
          to: route.to,
          accountId: route.accountId,
          threadId: route.threadId,
        },
      ]);
      expect(sendText).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          to: route.to,
          accountId: route.accountId,
          threadId: route.threadId,
          text: "Checked the result",
          replyToId: "original-message",
        }),
      );
    } finally {
      clearRuntimeConfigSnapshot();
    }
  });

  it("records the actual outbound delivery thread instead of the unthreaded input route", async () => {
    const route = {
      channel: destination.channel,
      to: destination.to,
      accountId: "work",
    };
    const scope = { agentId: "main", sessionKey: "agent:main:dm-thread" };
    const sendText = vi.fn<NonNullable<ChannelOutboundAdapter["sendText"]>>(async () => ({
      channel: "matrix",
      messageId: "sent-in-thread",
      receipt: {
        primaryPlatformMessageId: "sent-in-thread",
        platformMessageIds: ["sent-in-thread"],
        parts: [
          {
            platformMessageId: "sent-in-thread",
            kind: "text",
            index: 0,
            threadId: "1712345678.123456",
          },
        ],
        threadId: "1712345678.123456",
        sentAt: 1,
      },
    }));
    fixtures.register(
      { deliveryMode: "direct", sendText },
      {
        threading: {
          resolveReplyTransport: ({ replyToId }) => ({
            replyToId: replyToId ?? "1712345678.123456",
            threadId: null,
          }),
        },
      },
    );
    setRuntimeConfigSnapshot({});
    try {
      const delivery = createSessionEventReplyDelivery({
        ...scope,
        options: {
          ...scope,
          source: "cron",
          deliveryContext: route,
        },
        signal: new AbortController().signal,
        target: () => undefined,
        route: () => route,
        prepareCurrent: async () => {},
        assertCurrent: () => {},
        assertEffectCurrent: () => {},
        sourceReplyDelivered: () => false,
      });
      await delivery.deliver(
        { text: "Threaded DM reply", replyToId: "1712345678.123456" },
        "final",
      );
      expect(delivery.delivered).toBe(true);
      expect(delivery.deliveredRoutes).toEqual([
        {
          channel: destination.channel,
          to: route.to,
          accountId: "work",
          threadId: "1712345678.123456",
        },
      ]);
    } finally {
      clearRuntimeConfigSnapshot();
    }
  });

  it("takes a session job's summary from the reply behind a status notice", async () => {
    const scope = { agentId: "main", sessionKey: "agent:main:notice-first" };
    const delivery = createSessionEventReplyDelivery({
      ...scope,
      options: { ...scope, source: "session", deliver: false },
      signal: new AbortController().signal,
      target: () => undefined,
      route: () => undefined,
      prepareCurrent: async () => {},
      assertCurrent: () => {},
      assertEffectCurrent: () => {},
      sourceReplyDelivered: () => false,
    });
    await delivery.deliver({ text: "Workspace conflict", isStatusNotice: true }, "final");
    expect(delivery.summary).toBeUndefined();
    await delivery.deliver({ text: "Report sent." }, "final");
    expect(delivery.summary).toBe("Report sent.");
  });

  it("classifies authored delivered payloads before cron result labeling while preserving deliveredRoutes", async () => {
    const route = {
      channel: destination.channel,
      to: destination.to,
      accountId: "work",
    };
    const scope = { agentId: "main", sessionKey: "agent:main:cron-quiet-announce" };
    const job = makeCronJob({
      id: "quiet-announce-job",
      name: "Nightly check",
      agentId: "main",
      sessionTarget: `session:${scope.sessionKey}`,
      delivery: { mode: "announce", ...route },
    });
    const scheduledAutomation = {
      job,
      occurrence: TEST_SCHEDULED_TURN.occurrence,
      admissionSource: "requester-schedule" as const,
      assertCurrent: () => {},
    };
    const sendText = vi.fn<NonNullable<ChannelOutboundAdapter["sendText"]>>(async () => ({
      channel: "matrix",
      messageId: "quiet-sent",
    }));
    const sendMedia = vi.fn<NonNullable<ChannelOutboundAdapter["sendMedia"]>>(async () => ({
      channel: "matrix",
      messageId: "media-sent",
    }));
    fixtures.register({ deliveryMode: "direct", sendText, sendMedia });
    setRuntimeConfigSnapshot({ cron: { labelResults: true } });
    try {
      const quietDelivery = createSessionEventReplyDelivery({
        ...scope,
        options: {
          ...scope,
          source: "cron",
          deliveryContext: route,
          scheduledAutomation,
        },
        signal: new AbortController().signal,
        target: () => undefined,
        route: () => route,
        prepareCurrent: async () => {},
        assertCurrent: () => {},
        assertEffectCurrent: () => {},
        sourceReplyDelivered: () => false,
      });
      await quietDelivery.deliver({ text: "| HEARTBEAT_OK |\n| --- |" }, "final");
      expect(quietDelivery.delivered).toBe(true);
      expect(quietDelivery.deliveredRoutes).toEqual([route]);
      expect(quietDelivery.deliveredHasOutput).toBe(false);
      expect(sendText).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          text: "[Nightly check]\n| HEARTBEAT_OK |\n| --- |",
        }),
      );

      const mediaDelivery = createSessionEventReplyDelivery({
        ...scope,
        options: {
          ...scope,
          source: "cron",
          deliveryContext: route,
          scheduledAutomation,
        },
        signal: new AbortController().signal,
        target: () => undefined,
        route: () => route,
        prepareCurrent: async () => {},
        assertCurrent: () => {},
        assertEffectCurrent: () => {},
        sourceReplyDelivered: () => false,
      });
      await mediaDelivery.deliver({ mediaUrl: "https://example.invalid/report.png" }, "final");
      expect(mediaDelivery.delivered).toBe(true);
      expect(mediaDelivery.deliveredRoutes).toEqual([route]);
      expect(mediaDelivery.deliveredHasOutput).toBe(true);
      expect(sendMedia).toHaveBeenCalledOnce();

      const truncatedQuietDelivery = createSessionEventReplyDelivery({
        ...scope,
        options: {
          ...scope,
          source: "cron",
          deliver: false,
          scheduledAutomation,
        },
        signal: new AbortController().signal,
        target: () => undefined,
        route: () => undefined,
        prepareCurrent: async () => {},
        assertCurrent: () => {},
        assertEffectCurrent: () => {},
        sourceReplyDelivered: () => false,
      });
      await truncatedQuietDelivery.deliver(
        { text: `\`\`\`\n${"\n".repeat(1995)}HEARTBEAT_OK\n\`\`\`` },
        "final",
      );
      expect(truncatedQuietDelivery.summary?.endsWith("H")).toBe(true);
      expect(truncatedQuietDelivery.summaryHasOutput).toBe(false);
    } finally {
      clearRuntimeConfigSnapshot();
    }
  });

  it.each([
    ["generation", "raw"],
    ["generation", "prepared"],
    ["writer", "prepared"],
  ] as const)("rejects a replaced %s after awaited %s channel work", async (owner, operation) => {
    const { replaceSessionEntry } = await import("../../config/sessions/session-accessor.js");
    const session = {
      agentId: "main",
      storePath: path.join(fixtures.tmpDir(), "sessions.json"),
      sessionKey: "agent:main:route-authority",
    };
    const entry = { sessionId: "original-session", updatedAt: 1 };
    const authority =
      owner === "generation"
        ? { lifecycleRevision: "original-generation" }
        : { activeWriterRunId: "original-writer" };
    await replaceSessionEntry(session, { ...entry, ...authority });
    beforeDelivery = async () => {
      await replaceSessionEntry(session, {
        ...entry,
        ...(owner === "generation"
          ? { lifecycleRevision: "reset" }
          : { activeWriterRunId: "replacement-writer" }),
      });
    };
    const payload = { text: "old answer", mediaUrl: "https://example.invalid/clip.ogg" };
    if (owner === "writer") {
      setReplyPayloadMetadata(payload, {
        sessionWriterDeliveryAuthority: {
          ...session,
          expectedSessionId: entry.sessionId,
          expectedWriterRunId: "original-writer",
        },
      });
    }
    const params = {
      ...destination,
      cfg: { session: { store: session.storePath } },
      sessionKey: session.sessionKey,
      ...(owner === "generation"
        ? {
            sessionGeneration: chatRef(session),
          }
        : {}),
    };
    const result =
      operation === "prepared"
        ? await routePreparedReply({ ...params, plan: prepare(payload) })
        : await routeReply({ ...params, payload });
    expect(result).toMatchObject({ ok: false, delivered: false });
    expect(result.error).toContain(
      owner === "generation"
        ? "original session generation no longer accepts"
        : "Session writer changed before final reply delivery",
    );
    expect(visible).toEqual([]);
  });

  it("rejects a producer retired during its final delivery preparation", async () => {
    let current = true;
    const beforeDeliver = vi.fn(async () => {
      current = false;
    });
    const result = await routeReply({
      ...destination,
      payload: { text: "event update", mediaUrl: "https://example.invalid/clip.ogg" },
      beforeDeliver,
      assertCurrent: () => {
        if (!current) {
          throw new Error("event producer retired");
        }
      },
    });
    expect(result).toMatchObject({ ok: false, delivered: false });
    expect(result.error).toContain("event producer retired");
    expect(visible).toEqual([]);
  });
});
