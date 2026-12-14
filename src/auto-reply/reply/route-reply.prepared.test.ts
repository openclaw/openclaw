import path from "node:path";
import { assert, beforeEach, describe, expect, it, vi } from "vitest";
import { createMessageReceiptFromOutboundResults } from "../../channels/message/receipt.js";
import type { ChannelOutboundAdapter } from "../../channels/plugins/types.public.js";
import { createChannelPartialDeliveryError } from "../../channels/turn/partial-delivery-error.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { PlatformMessageNotDispatchedError } from "../../infra/outbound/deliver-types.js";
import { createStructuredOutboundPayloadPlan } from "../../infra/outbound/payloads.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { addTestHook } from "../../plugins/hooks.test-fixtures.js";
import { getActivePluginRegistry } from "../../plugins/runtime.js";
import { chatRef } from "../../sessions/chat-ref.js";
import type { FinalDelivery } from "../../utils/delivery-context.types.js";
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
  const room = { channel: destination.channel, to: destination.to };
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

  it.each([
    "decline",
    "throw",
    "other room",
    "permanent",
    "held",
    "connect",
    "progress",
    "conflicting progress",
    "conflicting first",
    "file receipt only",
    "caption",
  ])("recovers only the unsent attachments after a partial send (%s)", async (mode) => {
    const mediaUrls = ["https://example.invalid/one.png", "https://example.invalid/two.png"];
    if (mode === "throw" || mode === "permanent") {
      mediaUrls.push("https://example.invalid/three.png");
    }
    fixtures.register({
      deliveryMode: "direct",
      sendText: async () => ({ channel: "matrix", messageId: "caption" }),
      sendMedia:
        mode === "caption"
          ? undefined
          : async ({ mediaUrl, onDeliveryResult }) => {
              if (mode === "held") {
                throw new PlatformMessageNotDispatchedError("retry later", {
                  cause: new Error("offline"),
                });
              }
              if (mediaUrl === mediaUrls[0]) {
                if (mode === "file receipt only") {
                  throw createChannelPartialDeliveryError(
                    new PlatformMessageNotDispatchedError("not dispatched", { cause: undefined }),
                    {
                      visibleReplySent: true,
                      content: "Res",
                      mediaProgress: { accepted: 1, attempted: 1 },
                      receipt: createMessageReceiptFromOutboundResults({
                        results: [{ channel: "matrix", messageId: "file", roomId: room.to }],
                        kind: "media",
                      }),
                    },
                  );
                }
                if (mode === "conflicting first") {
                  const progress = {
                    channel: "matrix",
                    messageId: "first",
                    roomId: "!other:example.invalid",
                  };
                  await onDeliveryResult?.(progress);
                }
                return {
                  channel: "matrix",
                  messageId: "first",
                  target: { kind: "room", id: destination.to },
                };
              }
              if (mode === "connect") {
                throw Object.assign(new Error("connection refused"), {
                  code: "ECONNREFUSED",
                  syscall: "connect",
                });
              }
              if (mode === "progress" || mode === "conflicting progress") {
                const result = { channel: "matrix", messageId: "second" };
                const progress = { ...result, raw: [{ roomId: "!other:example.invalid" }] };
                await onDeliveryResult?.(progress);
                return mode === "conflicting progress" ? { ...result, roomId: room.to } : result;
              }
              if (mode === "other room") {
                return {
                  channel: "matrix",
                  messageId: "second",
                  target: { kind: "room", id: "!other:example.invalid" },
                };
              }
              if (mode === "throw" || mode === "permanent") {
                throw new PlatformMessageNotDispatchedError("declined", {
                  cause: new Error("offline"),
                  retryable: mode !== "permanent",
                });
              }
              return { channel: "matrix", messageId: "", outcome: "not_sent" };
            },
    });
    let delivery: FinalDelivery | undefined;
    const result = await routePreparedReply({
      ...destination,
      plan: prepare({ text: "Results", mediaUrls }),
      onFinalDelivery: (outcome) => {
        delivery = outcome;
      },
    });
    if (mode === "permanent") {
      expect(result.error).toContain("declined");
    }
    if (mode === "held") {
      expect(result.queueCustody).toBe("held");
      expect(delivery).toEqual({ status: "pending", route: room });
      return;
    }
    if (mode === "file receipt only") {
      expect(delivery).toMatchObject({
        status: "pending",
        route: undefined,
        mediaRoutes: [room, undefined],
        captionRemainder: "ults",
      });
      return;
    }
    if (mode === "conflicting first") {
      expect(delivery).toMatchObject({ route: undefined, mediaRoutes: ["rejected", undefined] });
      return;
    }
    const remaining =
      mode === "permanent" ? ["rejected", undefined] : mediaUrls.slice(1).map(() => undefined);
    expect(delivery).toMatchObject({
      route: room,
      mediaRoutes:
        mode === "caption"
          ? []
          : mode === "conflicting progress"
            ? [room, "rejected"]
            : [room, ...remaining],
    });
  });

  it.each([
    "reorder",
    "group",
    "split-caption",
    "text-progress",
    "fallback",
    "permanent-group",
    "deferred-caption",
    "opaque-group",
    "unknown-scope",
    "refused-album",
    "refused-caption",
    "receipt-other-room",
    "gallery",
    "single-other-room",
    "accepted-caption",
    "album-caption",
    "no-caption-proof",
    "partial-caption",
    "mixed-group",
    "interleaved-caption",
    "no-id-other",
    "no-id-matching",
  ] as const)("retains physical evidence after %s", async (mode) => {
    const files = ["https://example.invalid/one.png", "https://example.invalid/two.png"];
    const permanent =
      mode === "permanent-group" ||
      mode === "deferred-caption" ||
      mode === "opaque-group" ||
      mode === "unknown-scope" ||
      mode === "refused-album" ||
      mode === "refused-caption";
    const missingProof = mode === "no-caption-proof";
    const album = mode === "album-caption" || missingProof;
    const mixed = mode === "mixed-group" || mode === "interleaved-caption";
    const noId = mode === "no-id-other" || mode === "no-id-matching";
    if (permanent || mode === "accepted-caption" || mixed) {
      files.push("https://example.invalid/three.png");
    }
    const caption = album ? "x".repeat(1200) : "Results";
    const reordered = mode === "reorder";
    const refused = () =>
      new PlatformMessageNotDispatchedError("not dispatched", {
        cause: new Error("offline"),
        retryable: !permanent,
      });
    const accepted = { channel: "matrix", messageId: "first" };
    const first = async (
      onDeliveryResult?: Parameters<
        NonNullable<ChannelOutboundAdapter["sendMedia"]>
      >[0]["onDeliveryResult"],
    ) => {
      const second = { ...accepted, messageId: "second" };
      const results = mixed
        ? [
            { ...accepted, roomId: destination.to },
            { ...second, roomId: "!other:example.invalid" },
          ]
        : album
          ? [accepted, second]
          : [accepted];
      for (const result of results) {
        await onDeliveryResult?.(result);
      }
      const receipt = createMessageReceiptFromOutboundResults({
        results:
          mode === "receipt-other-room" || mode === "single-other-room"
            ? [{ ...accepted, roomId: "!other:example.invalid" }]
            : results,
        kind: "media",
      });
      if (
        missingProof ||
        mode === "accepted-caption" ||
        mode === "partial-caption" ||
        mode === "refused-album" ||
        mode === "refused-caption"
      ) {
        receipt.parts.push({
          kind: "text",
          platformMessageId: "caption",
          index: receipt.parts.length,
        });
        receipt.platformMessageIds.push("caption");
      }
      if (mode === "interleaved-caption") {
        receipt.parts[1]!.index = 2;
        receipt.parts.splice(1, 0, {
          kind: "text",
          platformMessageId: "caption",
          index: 1,
          raw: { messageId: "caption", roomId: destination.to },
        });
        receipt.platformMessageIds.splice(1, 0, "caption");
      }
      throw createChannelPartialDeliveryError(refused(), {
        messageIds: receipt.platformMessageIds,
        visibleReplySent: true,
        content: missingProof
          ? undefined
          : mode === "split-caption" || mode === "deferred-caption" || album
            ? ""
            : mode === "partial-caption"
              ? "Res"
              : caption,
        mediaProgress:
          mode === "unknown-scope" || mode === "gallery"
            ? undefined
            : {
                accepted: results.length,
                attempted:
                  mode === "refused-caption" || mode === "partial-caption"
                    ? 1
                    : mode === "refused-album" || mode === "accepted-caption" || mixed
                      ? 3
                      : 2,
              },
        receipt: mode === "opaque-group" ? undefined : receipt,
      });
    };
    const sent: string[] = [];
    fixtures.register({
      deliveryMode: "direct",
      sendPayloadGroupsMedia: true,
      deliveryCapabilities: { durableFinal: { payload: true } },
      sendText: async ({ onDeliveryResult }) => {
        if (noId) {
          return {
            channel: "matrix",
            messageId: "",
            target: {
              kind: "room",
              id: mode === "no-id-other" ? "!other:example.invalid" : destination.to,
            },
          };
        }
        if (mode === "fallback") {
          await onDeliveryResult?.(accepted);
          throw refused();
        }
        const progress = { ...accepted, raw: [{ roomId: "!other:example.invalid" }] };
        await onDeliveryResult?.(progress);
        return accepted;
      },
      sendPayload:
        mode === "group" ||
        mixed ||
        mode === "partial-caption" ||
        mode === "gallery" ||
        mode === "accepted-caption" ||
        mode === "receipt-other-room" ||
        album ||
        permanent
          ? async ({ onDeliveryResult }) => first(onDeliveryResult)
          : undefined,
      sendMedia:
        mode === "fallback"
          ? undefined
          : async ({ mediaUrl, onDeliveryResult }) => {
              sent.push(mediaUrl!);
              if (mode === "split-caption" || mode === "single-other-room") {
                return first(onDeliveryResult);
              }
              if (sent.length === 2) {
                throw refused();
              }
              return accepted;
            },
    });
    if (reordered) {
      const registry = getActivePluginRegistry();
      assert(registry, "Missing channel fixture");
      addTestHook({
        registry,
        pluginId: "control",
        hookName: "reply_payload_sending",
        handler: () => ({ payload: { text: caption, mediaUrls: files.toReversed() } }),
      });
      initializeGlobalHookRunner(registry);
    }
    try {
      let evidence: FinalDelivery | undefined;
      const result = await routePreparedReply({
        ...destination,
        plan: prepare({
          text: caption,
          mediaUrls:
            mode === "text-progress" || noId
              ? []
              : mode === "split-caption"
                ? files.slice(0, 1)
                : files,
        }),
        onFinalDelivery: (r) => {
          evidence = r;
        },
      });
      if (reordered) {
        expect(sent).toEqual(files.toReversed());
      }
      if (noId) {
        expect(result).toMatchObject({ delivered: false, ambiguous: true });
      }
      if (mode === "text-progress" || noId) {
        expect(evidence).toEqual(
          mode === "no-id-matching" ? { status: "pending", route: room } : undefined,
        );
        return;
      }
      expect(result.ok).toBe(false);
      if (mode === "gallery") {
        expect(evidence).toEqual({ status: "pending", route: room });
        return;
      }
      if (mode === "opaque-group" || mode === "unknown-scope") {
        expect(evidence).toEqual({ status: "rejected" });
        return;
      }
      if (mode === "partial-caption") {
        expect(evidence).toMatchObject({
          route: undefined,
          captionRemainder: "ults",
          mediaRoutes: [room, undefined],
        });
        return;
      }
      const expected = {
        "mixed-group": [room, undefined, undefined],
        "interleaved-caption": [room, undefined, undefined],
        "split-caption": [room],
        "album-caption": [room, room],
        "no-caption-proof": [room, room],
        "receipt-other-room": [undefined, undefined],
        "single-other-room": [undefined, undefined],
        "accepted-caption": [room, undefined, undefined],
        fallback: [],
        reorder: [undefined, room],
        "permanent-group": [room, "rejected", undefined],
        "deferred-caption": [room, "rejected", undefined],
        "refused-album": [room, "rejected", "rejected"],
        "refused-caption": [room, undefined, undefined],
        group: [room, undefined],
      };
      expect(evidence).toMatchObject({
        route:
          mode === "refused-caption"
            ? "rejected"
            : mode === "split-caption" ||
                mode === "deferred-caption" ||
                mode === "receipt-other-room" ||
                mode === "single-other-room" ||
                album
              ? undefined
              : room,
        mediaRoutes: expected[mode],
      });
    } finally {
      if (reordered) {
        resetGlobalHookRunner();
      }
    }
  });
  it.each([
    "receipt only",
    "caption elsewhere",
    "prefix elsewhere",
    "rendered prefix",
    "photo elsewhere",
    "returned receipt",
    "conflicting receipt",
    "text only",
    "caption first",
    "same room spelling",
    "native voice",
    "embedded caption",
    "continuation refused",
    "continuation elsewhere",
  ])("credits the recipient of each accepted part with %s", async (mode) => {
    const other = "!other:example.invalid";
    const embedded = mode === "embedded caption";
    const stopped = mode === "continuation refused";
    const continued = mode === "continuation elsewhere";
    const voice = mode === "native voice";
    const conflicting = mode === "conflicting receipt";
    const captionFirst = mode === "caption first";
    const equivalent = mode === "same room spelling";
    const photo = {
      channel: "matrix",
      messageId: "photo",
      roomId:
        voice || embedded || equivalent || conflicting || mode === "photo elsewhere"
          ? other
          : room.to,
      ...(embedded ? { content: "First" } : stopped || continued ? { content: "First " } : {}),
    };
    const caption = {
      channel: "matrix",
      messageId: "caption",
      roomId:
        voice || embedded || mode === "rendered prefix" || conflicting || mode === "photo elsewhere"
          ? room.to
          : other,
    };
    const textOnly = captionFirst || mode === "text only";
    const results = textOnly
      ? [{ ...caption, roomId: room.to }]
      : mode === "receipt only" || stopped
        ? [photo]
        : [photo, caption];
    const receipt = createMessageReceiptFromOutboundResults({ results, kind: "media" });
    if (voice) {
      receipt.parts[0]!.kind = "voice";
    }
    if (textOnly) {
      receipt.parts[0]!.kind = "text";
    } else if (receipt.parts[1]) {
      receipt.parts[1].kind = "text";
    }
    const partial =
      stopped || mode === "rendered prefix" || captionFirst || mode === "prefix elsewhere";
    const refused = () =>
      new PlatformMessageNotDispatchedError("not dispatched", {
        cause: undefined,
        retryable: true,
      });
    fixtures.register(
      {
        deliveryMode: "direct",
        sendPayloadGroupsMedia: mode !== "returned receipt" && !conflicting,
        deliveryCapabilities: { durableFinal: { payload: true } },
        sendText: async () => caption,
        sendMedia: async ({ mediaUrl }) => {
          if (mediaUrl?.endsWith("/b.png")) {
            throw refused();
          }
          return { ...photo, receipt, roomId: conflicting ? room.to : photo.roomId };
        },
        sendPayload: async ({ onDeliveryResult }) => {
          if (mode !== "receipt only") {
            for (const result of results) {
              await onDeliveryResult?.(
                equivalent && result === photo ? { ...photo, roomId: "matrix:" + other } : result,
              );
            }
          }
          throw createChannelPartialDeliveryError(refused(), {
            visibleReplySent: true,
            receipt,
            content: partial ? "First " : "First page",
            mediaProgress: {
              accepted: textOnly ? 0 : 1,
              attempted: captionFirst ? 0 : partial ? 1 : 2,
            },
          });
        },
      },
      { messaging: { normalizeTarget: (raw) => raw.replace(/^matrix:/u, "") } },
    );
    const delivered = vi.fn();
    const result = await routePreparedReply({
      ...destination,
      assertCurrent: () => undefined,
      plan: prepare({
        text: mode === "rendered prefix" ? "**First** page" : "First page",
        mediaUrls: ["https://example.invalid/a.png", "https://example.invalid/b.png"],
      }),
      onFinalDelivery: delivered,
    });
    expect(result.ok).toBe(false);
    expect(delivered).toHaveBeenCalledExactlyOnceWith({
      status: "pending",
      route:
        voice ||
        conflicting ||
        mode === "text only" ||
        mode === "receipt only" ||
        mode === "photo elsewhere"
          ? room
          : undefined,
      ...(captionFirst || stopped || continued
        ? { captionRemainder: "page" }
        : embedded
          ? { captionRemainder: "First" }
          : {}),
      mediaRoutes: [
        conflicting
          ? "rejected"
          : voice || embedded || equivalent || textOnly || mode === "photo elsewhere"
            ? undefined
            : room,
        undefined,
      ],
    });
  });

  it.each([
    "group",
    "embedded",
    "separate",
    "partial",
    "rendered",
    "spaced",
    "success",
    "rendered voice",
    "label",
    "leading tail",
  ])("credits only matching receipt portions (%s)", async (mode) => {
    const other = "!other:example.invalid";
    const group = mode === "group";
    const rendered = mode.startsWith("rendered");
    const label = mode === "label";
    const success = mode === "success";
    const spaced = mode === "spaced";
    const interrupted = mode === "leading tail";
    const text = interrupted
      ? "A B C D"
      : group
        ? "A"
        : rendered
          ? "**A**BC"
          : spaced || mode === "partial"
            ? "A B C"
            : "ABC";
    const partial = mode === "partial";
    const results = [
      {
        channel: "matrix",
        messageId: "one",
        roomId: rendered || label ? other : room.to,
        content: mode === "separate" ? "file" : "A",
      },
      {
        channel: "matrix",
        messageId: "two",
        roomId: group || partial || success || spaced ? other : room.to,
        content: mode === "separate" || label ? "AB" : spaced || interrupted ? " B" : "B",
      },
      ...(group || partial
        ? []
        : [
            {
              channel: "matrix",
              messageId: "three",
              roomId: rendered || success || spaced || label ? room.to : other,
              content: spaced || interrupted ? " C" : "C",
            },
          ]),
      ...(success
        ? [{ channel: "matrix", messageId: "four", roomId: other, content: "file" }]
        : []),
    ];
    const receipt = createMessageReceiptFromOutboundResults({ results, kind: "media" });
    if (mode === "rendered voice") {
      receipt.parts[0]!.kind = "voice";
    }
    if (!group) {
      for (const part of receipt.parts.slice(1, 3)) {
        part.kind = "text";
      }
    }
    fixtures.register({
      deliveryMode: "direct",
      sendPayloadGroupsMedia: true,
      deliveryCapabilities: { durableFinal: { payload: true } },
      sendText: async () => results[0]!,
      sendMedia: async () => results[0]!,
      sendPayload: async ({ onDeliveryResult }) => {
        for (const r of results) {
          await onDeliveryResult?.(r);
        }
        if (group || success) {
          return { ...results[0]!, receipt };
        }
        throw createChannelPartialDeliveryError(
          new PlatformMessageNotDispatchedError("declined", {
            retryable: true,
            cause: undefined,
          }),
          {
            visibleReplySent: true,
            receipt,
            content: interrupted ? "A B C" : partial ? "A B " : text,
            mediaProgress: { accepted: 1, attempted: partial || interrupted ? 1 : 2 },
          },
        );
      },
    });
    const delivered = vi.fn();
    await routePreparedReply({
      ...destination,
      assertCurrent: () => undefined,
      plan: prepare({
        text,
        mediaUrls: ["https://example.invalid/1.png", "https://example.invalid/2.png"],
      }),
      onFinalDelivery: delivered,
    });
    expect(delivered).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        mediaRoutes: [rendered || label ? undefined : room, undefined],
        ...(rendered || label
          ? { route: label ? room : undefined }
          : group
            ? {}
            : {
                status: "pending",
                captionRemainder: interrupted
                  ? "C D"
                  : partial
                    ? "B C"
                    : spaced || success
                      ? "B"
                      : "C",
              }),
      }),
    );
  });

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
