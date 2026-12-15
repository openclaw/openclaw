import path from "node:path";
import { assert, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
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

  const [one, two, three] = [
    "https://example.invalid/one.png",
    "https://example.invalid/two.png",
    "https://example.invalid/three.png",
  ] as const;
  const otherRoom = "!other:example.invalid";
  const message = (messageId: string, roomId: string = room.to) => ({
    channel: "matrix",
    messageId,
    roomId,
  });
  const refused = (retryable = true) =>
    new PlatformMessageNotDispatchedError("declined", { cause: new Error("offline"), retryable });
  async function routeFiles(text: string, mediaUrls: string[] = [one, two], caller = true) {
    const delivered = vi.fn<(delivery: FinalDelivery) => void>();
    const result = await routePreparedReply({
      ...destination,
      assertCurrent: caller ? () => undefined : undefined,
      plan: prepare({ text, mediaUrls }),
      onFinalDelivery: delivered,
    });
    return { result, delivered, delivery: delivered.mock.calls[0]?.[0] };
  }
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
    const files = mode === "throw" || mode === "permanent" ? [one, two, three] : [one, two];
    const sendMedia: NonNullable<ChannelOutboundAdapter["sendMedia"]> = async ({
      mediaUrl,
      onDeliveryResult,
    }) => {
      if (mode === "held") {
        throw refused();
      }
      if (mediaUrl === one) {
        if (mode === "file receipt only") {
          throw createChannelPartialDeliveryError(refused(), {
            visibleReplySent: true,
            content: "Res",
            mediaProgress: { accepted: 1, attempted: 1 },
            receipt: createMessageReceiptFromOutboundResults({
              results: [message("file")],
              kind: "media",
            }),
          });
        }
        if (mode === "conflicting first") {
          await onDeliveryResult?.(message("first", otherRoom));
        }
        return { channel: "matrix", messageId: "first", target: { kind: "room", id: room.to } };
      }
      if (mode === "connect") {
        throw Object.assign(new Error("connection refused"), {
          code: "ECONNREFUSED",
          syscall: "connect",
        });
      }
      if (mode.endsWith("progress")) {
        const result = { channel: "matrix", messageId: "second" };
        const progress = { ...result, raw: [{ roomId: otherRoom }] };
        await onDeliveryResult?.(progress);
        return mode === "conflicting progress" ? message("second") : result;
      }
      if (mode === "other room") {
        return { channel: "matrix", messageId: "second", target: { kind: "room", id: otherRoom } };
      }
      if (mode === "throw" || mode === "permanent") {
        throw refused(mode !== "permanent");
      }
      return { channel: "matrix", messageId: "", outcome: "not_sent" };
    };
    fixtures.register({
      deliveryMode: "direct",
      sendText: async () => ({ channel: "matrix", messageId: "caption" }),
      sendMedia: mode === "caption" ? undefined : sendMedia,
    });
    const { result, delivery } = await routeFiles("Results", files, false);
    if (mode === "permanent") {
      expect(result.error).toContain("declined");
    }
    if (mode === "held") {
      expect(result.queueCustody).toBe("held");
      expect(delivery).toEqual({ status: "pending", route: room });
    } else if (mode === "file receipt only") {
      expect(delivery).toMatchObject({
        status: "pending",
        route: undefined,
        mediaRoutes: [room, undefined],
        captionRemainder: "ults",
      });
    } else if (mode === "conflicting first") {
      expect(delivery).toMatchObject({ route: undefined, mediaRoutes: ["rejected", "rejected"] });
    } else {
      const routes: (typeof room | "rejected" | undefined)[] =
        mode === "caption" ? [] : [room, ...files.slice(1).map(() => undefined)];
      if (mode === "decline" || mode === "permanent" || mode === "conflicting progress") {
        routes[1] = "rejected";
      }
      expect(delivery).toMatchObject({ route: room, mediaRoutes: routes });
    }
  });

  type ExpectedRoute = typeof room | "rejected" | undefined;
  type Progress = { attempted?: number; permanent?: boolean; page?: boolean };
  it.each<[string, ExpectedRoute, ExpectedRoute[]?, Progress?]>([
    ["reorder", room, [undefined, room]],
    ["group", room, [room, undefined]],
    ["split-caption", undefined, [room]],
    ["text-progress", undefined],
    ["fallback", room, []],
    ["permanent-group", room, [room, "rejected", undefined], { permanent: true }],
    ["deferred-caption", undefined, [room, "rejected", undefined], { permanent: true }],
    ["opaque-group", "rejected", undefined, { permanent: true }],
    ["unknown-scope", "rejected", undefined, { permanent: true }],
    [
      "refused-album",
      room,
      [room, "rejected", "rejected"],
      { attempted: 3, permanent: true, page: true },
    ],
    [
      "refused-caption",
      "rejected",
      [room, undefined, undefined],
      { attempted: 1, permanent: true, page: true },
    ],
    ["receipt-other-room", undefined, [undefined, undefined]],
    ["gallery", room],
    ["single-other-room", undefined, [undefined, undefined]],
    ["accepted-caption", room, [room, undefined, undefined], { attempted: 3, page: true }],
    ["album-caption", undefined, [room, room]],
    ["no-caption-proof", undefined, [room, room], { page: true }],
    ["partial-caption", undefined, [room, undefined], { attempted: 1, page: true }],
    ["mixed-group", room, [room, undefined, undefined], { attempted: 3 }],
    ["interleaved-caption", room, [room, undefined, undefined], { attempted: 3, page: true }],
    ["no-id-other", undefined],
    ["no-id-matching", room],
  ])(
    "retains physical evidence after %s",
    async (mode, route, mediaRoutes, { attempted = 2, permanent = false, page = false } = {}) => {
      const accepted = { channel: "matrix", messageId: "first" };
      const album = mode === "album-caption" || mode === "no-caption-proof";
      const mixed = mode === "mixed-group" || mode === "interleaved-caption";
      const noId = mode.startsWith("no-id");
      const files = permanent || attempted === 3 ? [one, two, three] : [one, two];
      const caption = album ? "x".repeat(1200) : "Results";
      const partial = async (onDeliveryResult?: Report) => {
        const results = mixed
          ? [message("first"), message("second", otherRoom)]
          : album
            ? [accepted, { ...accepted, messageId: "second" }]
            : [accepted];
        for (const result of results) {
          await onDeliveryResult?.(result);
        }
        const receipt = createMessageReceiptFromOutboundResults({
          results: mode.endsWith("other-room") ? [message("first", otherRoom)] : results,
          kind: "media",
        });
        if (page) {
          const interleaved = mode === "interleaved-caption";
          const index = interleaved ? 1 : receipt.parts.length;
          if (interleaved) {
            receipt.parts[1]!.index = 2;
          }
          receipt.parts.splice(index, 0, {
            kind: "text",
            platformMessageId: "caption",
            index,
            ...(interleaved ? { raw: { messageId: "caption", roomId: room.to } } : {}),
          });
          receipt.platformMessageIds.splice(index, 0, "caption");
        }
        throw createChannelPartialDeliveryError(refused(!permanent), {
          messageIds: receipt.platformMessageIds,
          visibleReplySent: true,
          content:
            mode === "no-caption-proof"
              ? undefined
              : mode === "split-caption" || mode === "deferred-caption" || album
                ? ""
                : mode === "partial-caption"
                  ? "Res"
                  : caption,
          mediaProgress:
            mode === "unknown-scope" || mode === "gallery"
              ? undefined
              : { accepted: results.length, attempted },
          receipt: mode === "opaque-group" ? undefined : receipt,
        });
      };
      const sent: string[] = [];
      const single = mode === "split-caption" || mode === "single-other-room";
      const textOnly = noId || mode === "text-progress";
      fixtures.register({
        deliveryMode: "direct",
        sendPayloadGroupsMedia: true,
        deliveryCapabilities: { durableFinal: { payload: true } },
        sendText: async ({ onDeliveryResult }) => {
          if (noId) {
            return {
              channel: "matrix",
              messageId: "",
              target: { kind: "room", id: mode === "no-id-other" ? otherRoom : room.to },
            };
          }
          if (mode === "fallback") {
            await onDeliveryResult?.(accepted);
            throw refused();
          }
          const progress = { ...accepted, raw: [{ roomId: otherRoom }] };
          await onDeliveryResult?.(progress);
          return accepted;
        },
        sendPayload:
          single || textOnly || mode === "reorder" || mode === "fallback"
            ? undefined
            : async ({ onDeliveryResult }) => partial(onDeliveryResult),
        sendMedia:
          mode === "fallback"
            ? undefined
            : async ({ mediaUrl, onDeliveryResult }) => {
                sent.push(mediaUrl!);
                if (single) {
                  return partial(onDeliveryResult);
                }
                if (sent.length === 2) {
                  throw refused();
                }
                return accepted;
              },
      });
      const reordered = mode === "reorder";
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
        onTestFinished(resetGlobalHookRunner);
      }
      const { result, delivery } = await routeFiles(
        caption,
        textOnly ? [] : mode === "split-caption" ? [one] : files,
        false,
      );
      if (reordered) {
        expect(sent).toEqual(files.toReversed());
      }
      if (noId) {
        expect(result).toMatchObject({ delivered: false, ambiguous: true });
      }
      if (!textOnly) {
        expect(result.ok).toBe(false);
      }
      if (!mediaRoutes) {
        expect(delivery).toEqual(
          route === "rejected"
            ? { status: "rejected" }
            : route
              ? { status: "pending", route }
              : undefined,
        );
      } else {
        expect(delivery).toMatchObject({
          route,
          mediaRoutes,
          ...(mode === "partial-caption" ? { captionRemainder: "ults" } : {}),
        });
      }
    },
  );

  it.each<[string, string | undefined, string | undefined, ExpectedRoute, ExpectedRoute, string?]>([
    ["receipt only", room.to, undefined, room, room],
    ["caption elsewhere", room.to, otherRoom, room, undefined],
    ["prefix elsewhere", room.to, otherRoom, room, undefined],
    ["rendered prefix", room.to, room.to, room, undefined],
    ["photo elsewhere", otherRoom, room.to, undefined, room],
    ["returned receipt", room.to, otherRoom, room, undefined],
    ["conflicting receipt", otherRoom, room.to, "rejected", room],
    ["text only", undefined, room.to, undefined, room],
    ["caption first", undefined, room.to, undefined, undefined, "page"],
    ["same room spelling", otherRoom, otherRoom, undefined, undefined],
    ["native voice", otherRoom, room.to, undefined, room],
    ["embedded caption", otherRoom, room.to, undefined, undefined, "First"],
    ["continuation refused", room.to, undefined, room, undefined, "page"],
    ["continuation elsewhere", room.to, otherRoom, room, undefined, "page"],
  ])(
    "credits the recipient of each accepted part with %s",
    async (mode, photoRoom, captionRoom, fileRoute, route, captionRemainder) => {
      const content =
        mode === "embedded caption"
          ? "First"
          : mode.startsWith("continuation")
            ? "First "
            : undefined;
      const photo = { ...message("photo", photoRoom), content };
      const caption = message("caption", captionRoom);
      const results = [...(photoRoom ? [photo] : []), ...(captionRoom ? [caption] : [])];
      const receipt = createMessageReceiptFromOutboundResults({ results, kind: "text" });
      if (photoRoom) {
        receipt.parts[0]!.kind = mode === "native voice" ? "voice" : "media";
      }
      const partial = [
        "continuation refused",
        "rendered prefix",
        "caption first",
        "prefix elsewhere",
      ].includes(mode);
      const conflict = mode === "conflicting receipt";
      fixtures.register(
        {
          deliveryMode: "direct",
          sendPayloadGroupsMedia: mode !== "returned receipt" && !conflict,
          deliveryCapabilities: { durableFinal: { payload: true } },
          sendText: async () => caption,
          sendMedia: async ({ mediaUrl }) => {
            if (mediaUrl === two) {
              throw refused();
            }
            return { ...photo, receipt, roomId: conflict ? room.to : photo.roomId };
          },
          sendPayload: async ({ onDeliveryResult }) => {
            if (mode !== "receipt only") {
              for (const r of results) {
                const report =
                  mode === "same room spelling" && r === photo
                    ? { ...photo, roomId: "matrix:" + otherRoom }
                    : r;
                await onDeliveryResult?.(report);
              }
            }
            throw createChannelPartialDeliveryError(refused(), {
              visibleReplySent: true,
              receipt,
              content: partial ? "First " : "First page",
              mediaProgress: {
                accepted: photoRoom ? 1 : 0,
                attempted: mode === "caption first" ? 0 : partial ? 1 : 2,
              },
            });
          },
        },
        { messaging: { normalizeTarget: (raw) => raw.replace(/^matrix:/u, "") } },
      );
      const { result, delivered } = await routeFiles(
        mode === "rendered prefix" ? "**First** page" : "First page",
      );
      expect(result.ok).toBe(false);
      expect(delivered).toHaveBeenCalledExactlyOnceWith({
        status: "pending",
        route,
        ...(captionRemainder ? { captionRemainder } : {}),
        mediaRoutes: [fileRoute, undefined],
      });
    },
  );

  it.each<[string, string, string[], number[], string | undefined, string?]>([
    ["unknown final page", "ABC", ["A", "B", "C"], [], "C"],
    ["uncertain D", "ABCD", ["A", "B", "D"], [1], "BCD", "ABD"],
    ["repeat gap", "ABB", ["file", "A", "B"], [], "B", "AB"],
    ["mixed gap", "ABC", ["file", "A", "C"], [2], "BC", "AC"],
    ["embedded", "ABC", ["A", "B", "C"], [2], "C"],
    ["separate", "ABC", ["file", "AB", "C"], [2], "C"],
    ["partial", "A B C", ["A", "B"], [1], "B C", "A B "],
    ["rendered", "**A**BC", ["A", "B", "C"], [0], undefined],
    ["spaced", "A B C", ["A", " B", " C"], [1], "B"],
    ["rendered voice", "**A**BC", ["A", "B", "C"], [0], undefined],
    ["label", "ABC", ["A", "AB", "C"], [0], undefined],
    ["leading tail", "A B C D", ["A", " B", " C"], [2], "C D", "A B C"],
    ["missing words", "First middle last", ["First", " middle", "last"], [0, 2], "First last"],
    ["partial label", "ABC D", ["A", "AB", "C"], [1], "AB D", "ABC"],
    ["group", "A", ["A", "file"], [1], undefined],
    ["success", "ABC", ["A", "B", "C", "file"], [1, 3], "B"],
  ])(
    "credits only matching receipt portions (%s)",
    async (mode, text, chunks, misplaced, remainder, accepted) => {
      const success = mode === "group" || mode === "success";
      const results = chunks.map((content, i) => ({
        ...message(String(i + 1), misplaced.includes(i) ? otherRoom : room.to),
        ...((mode === "unknown final page" || mode === "uncertain D") && i === 2
          ? { roomId: undefined }
          : {}),
        content,
      }));
      const receipt = createMessageReceiptFromOutboundResults({ results, kind: "text" });
      receipt.parts[0]!.kind = mode === "rendered voice" ? "voice" : "media";
      if (success) {
        receipt.parts.at(-1)!.kind = "media";
      }
      recordSends(async (_, onDeliveryResult) => {
        for (const r of results) {
          await onDeliveryResult?.(r);
        }
        if (success) {
          return { ...results[0]!, receipt };
        }
        throw createChannelPartialDeliveryError(refused(), {
          visibleReplySent: true,
          receipt,
          content: accepted ?? text,
          mediaProgress: {
            accepted: 1,
            attempted: accepted ? 1 : 2,
            ...(mode === "uncertain D" || mode.endsWith("gap")
              ? {
                  captionPages: (mode === "uncertain D"
                    ? [true, true, false, true]
                    : [true, false, true]
                  ).map((sent) => ({ length: 1, accepted: sent })),
                }
              : {}),
          },
        });
      });
      const { delivered } = await routeFiles(text);
      expect(delivered).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          mediaRoutes: [misplaced.includes(0) ? undefined : room, undefined],
          ...(mode === "repeat gap" ? { captionRanges: [[1, 2]] } : {}),
          ...(mode === "missing words"
            ? {
                captionRanges: [
                  [0, 5],
                  [11, 15],
                ],
              }
            : {}),
          ...(remainder
            ? { status: "pending", captionRemainder: remainder }
            : { route: mode.startsWith("rendered") ? undefined : room }),
        }),
      );
    },
  );

  function sessionDelivery(
    followupWake?: Parameters<typeof createSessionEventReplyDelivery>[0]["options"]["followupWake"],
    ownsFollowup?: () => boolean,
  ) {
    setRuntimeConfigSnapshot({});
    onTestFinished(clearRuntimeConfigSnapshot);
    const scope = { sessionKey: "agent:main:matrix:direct:report", agentId: "main" };
    return createSessionEventReplyDelivery({
      ...scope,
      options: {
        ...scope,
        source: followupWake ? "exec" : "session",
        deliveryContext: room,
        followupWake,
      },
      ownsFollowup,
      signal: new AbortController().signal,
      target: () => undefined,
      route: () => room,
      prepareCurrent: async () => {},
      assertCurrent: () => {},
      assertEffectCurrent: () => {},
      sourceReplyDelivered: () => false,
    });
  }
  const words = ["alpha", "beta"];
  const threeWords = [...words, "gamma"];
  it.each<[string, string[], string, string]>([
    ["refused", words, "alpha beta", "beta"],
    ["leading space", ["alpha", " beta", " gamma"], "alpha beta gamma", "gamma"],
    ["elsewhere", words, "alpha beta", "alpha beta"],
    ["declined", words, "alpha beta", "beta"],
    ["middle", threeWords, "alpha beta gamma", "beta"],
    ["mixed", threeWords, "alpha beta gamma", "beta gamma"],
    ["gap", ["alpha", " beta ", "gamma"], "alpha beta gamma", "alpha gamma"],
    ["split success", words, "alpha beta", "beta"],
    ["all declined", ["alpha"], "alpha", "alpha"],
  ])("resumes fallback text (%s)", async (mode, chunks, text, remainder) => {
    const middle = mode === "middle" || mode === "mixed";
    const sent: string[] = [];
    fixtures.register({
      deliveryMode: "direct",
      textChunkLimit: 6,
      chunker: (value) => (value === text ? chunks : [value]),
      sendText: async ({ text: page }) => {
        sent.push(page);
        if (sent.length > chunks.length) {
          return message("recovered");
        }
        if (
          mode !== "split success" &&
          (mode === "gap" ? page !== chunks[1] : page === (middle ? chunks[1] : chunks.at(-1)))
        ) {
          if (middle || mode === "declined" || mode === "all declined" || mode === "gap") {
            return { channel: "matrix", messageId: "", outcome: "not_sent" };
          }
          throw refused();
        }
        return message(
          String(sent.length),
          mode === "elsewhere" ||
            (mode === "split success" && page === "beta") ||
            (mode === "mixed" && page === "gamma")
            ? otherRoom
            : room.to,
        );
      },
    });
    if (mode === "split success" || mode === "all declined") {
      await sessionDelivery().deliver({ text, mediaUrls: [one] }, "final");
      expect(sent).toEqual([...chunks, remainder]);
      return;
    }
    const { delivery } = await routeFiles(text, ["https://example.invalid/report.pdf"]);
    expect(sent).toEqual(chunks);
    expect(delivery).toMatchObject({
      status: "pending",
      route: room,
      mediaRoutes: [],
      captionRemainder: remainder,
    });
  });

  type Report = Parameters<NonNullable<ChannelOutboundAdapter["sendMedia"]>>[0]["onDeliveryResult"];
  function recordSends(
    send: (
      n: number,
      report: Report,
      file?: string,
    ) => ReturnType<NonNullable<ChannelOutboundAdapter["sendMedia"]>>,
    grouped = true,
  ) {
    const calls: { to: string; text: string; files: string[]; controls?: unknown }[] = [];
    fixtures.register(
      {
        deliveryMode: "direct",
        sendPayloadGroupsMedia: true,
        deliveryCapabilities: { durableFinal: { payload: true } },
        sendText: async ({ text, to }) => {
          calls.push({ to, text, files: [] });
          return message("retry");
        },
        sendMedia: ({ text, to, mediaUrl, onDeliveryResult }) =>
          send(
            calls.push({ to, text, files: mediaUrl ? [mediaUrl] : [] }),
            onDeliveryResult,
            mediaUrl,
          ),
        sendPayload: grouped
          ? ({ payload, to, onDeliveryResult }) =>
              send(
                calls.push({
                  to,
                  text: payload.text ?? "",
                  files: payload.mediaUrls ?? (payload.mediaUrl ? [payload.mediaUrl] : []),
                  controls: payload.channelData,
                }),
                onDeliveryResult,
              )
          : undefined,
      },
      {
        messaging: {
          hasStructuredReplyPayload: ({ payload }) => Boolean(payload.channelData?.matrix),
        },
      },
    );
    return calls;
  }
  it("keeps a partial caption with the queue that owns its send plan", async () => {
    const caption = vi.fn(async () => message("duplicate"));
    fixtures.register({
      deliveryMode: "direct",
      sendText: caption,
      sendMedia: async ({ onDeliveryResult, onPlatformSendDispatch }) => {
        await onPlatformSendDispatch?.();
        const file = message("file");
        await onDeliveryResult?.(file);
        throw createChannelPartialDeliveryError(refused(), {
          visibleReplySent: true,
          content: "",
          receipt: createMessageReceiptFromOutboundResults({ results: [file], kind: "media" }),
          mediaProgress: { accepted: 1, attempted: 1 },
        });
      },
    });
    const plugin = getActivePluginRegistry()?.channels.find(
      ({ plugin: entry }) => entry.id === "matrix",
    )?.plugin;
    assert(plugin);
    plugin.message = {
      id: "matrix",
      durableFinal: {
        capabilities: { text: true, media: true, reconcileUnknownSend: true },
        automaticUnknownSendReconciliation: true,
        reconcileUnknownSend: async () => ({
          status: "unresolved",
          error: "pending",
          retryable: true,
        }),
      },
    };
    const result = await routePreparedReply({
      ...destination,
      assertCurrent: () => {},
      plan: prepare({ text: "caption", mediaUrls: [one] }),
      onFinalDelivery: () => "recover",
    });
    expect(caption).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, delivered: true, queueCustody: "held" });
  });
  it("does not replay an unidentified file beside a known caption", async () => {
    const calls = recordSends(async () => {
      const rows = [message("unknown"), { ...message("caption-42"), content: "ABC" }];
      const receipt = createMessageReceiptFromOutboundResults({ results: rows, kind: "text" });
      receipt.parts[0]!.kind = "media";
      return { ...rows[1]!, receipt };
    }, false);
    await sessionDelivery().deliver({ text: "ABC", mediaUrls: [one] }, "final");
    expect(calls).toHaveLength(1);
  });
  it.each(["first only", "both", "neither"])(
    "checks independent retry placements (%s)",
    async (mode) => {
      const calls = recordSends(async (n) => {
        if (n === 1) {
          return message("elsewhere", otherRoom);
        }
        if (n === 2) {
          throw refused();
        }
        return mode === "both" || (mode === "first only" && n === 3)
          ? message(String(n))
          : { channel: "matrix", messageId: String(n) };
      }, false);
      const sent = sessionDelivery().deliver({ text: "ABC", mediaUrls: [one, two] }, "final");
      if (mode === "first only") {
        await expect(sent).rejects.toThrow();
      } else {
        await sent;
      }
      expect(calls.flatMap((call) => call.files)).toEqual([one, two, one, two]);
    },
  );
  it.each(["declined file", "unknown identity"])("respects a per-file %s", async (mode) => {
    const declined = mode === "declined file";
    const calls = recordSends(async (n, _, url) => {
      if (url === two) {
        return declined
          ? { channel: "matrix", messageId: "", outcome: "not_sent" }
          : message("unknown");
      }
      if (n === 3) {
        throw refused();
      }
      return message(String(n));
    }, false);
    await sessionDelivery().deliver(
      { text: "ABC", mediaUrls: declined ? [one, two, three] : [one, two] },
      "final",
    );
    expect(calls.flatMap((call) => call.files)).toEqual(
      declined ? [one, two, three, three] : [one, two],
    );
  });
  it.each<[string, string[], string?, string[]?, boolean?]>([
    ["block", [one], "B"],
    ["final", [one], "B"],
    ["returned success", [one], "B"],
    ["misplaced file", [one, two], "", [two]],
    ["only file misplaced", [one], "ABC", [one]],
    ["wrong twice", [one], "ABC", [one], true],
    ["wrong thread", [one], "ABC", [one], true],
    ["missing group", [one, two], "ABC", [one, two]],
    ["group", [one, two], "B", [two]],
    ["unplaced retry", [one, two], "ABC", [one, two], true],
    ["short retry", [one, two], "ABC", [one, two], true],
    ["ambiguous", [one]],
    ["refused", [one]],
  ])(
    "recovers missing parts through the session-event caller (%s)",
    async (mode, mediaUrls, text, files = [], unconfirmed = false) => {
      const misplaced = mode === "misplaced file";
      const lone = mode === "only file misplaced" || mode.startsWith("wrong");
      const missing = mode === "missing group" || mode.endsWith(" retry");
      const calls = recordSends(async (n, onDeliveryResult) => {
        if (n > 1) {
          if (missing) {
            const first = message("retry-one");
            const second =
              mode === "unplaced retry"
                ? { channel: "matrix", messageId: "retry-two" }
                : message("retry-two");
            return {
              ...first,
              receipt: createMessageReceiptFromOutboundResults({
                results: mode === "short retry" ? [first] : [first, second],
                kind: "media",
              }),
            };
          }
          if (mode === "wrong twice") {
            return message("again", otherRoom);
          }
          if (mode === "wrong thread") {
            return { ...message("again"), threadId: "777" };
          }
          return message("retry");
        }
        if (missing) {
          const first = message("first", otherRoom);
          await onDeliveryResult?.(first);
          throw createChannelPartialDeliveryError(refused(), {
            visibleReplySent: true,
            content: "ABC",
            receipt: createMessageReceiptFromOutboundResults({ results: [first], kind: "media" }),
            mediaProgress: { accepted: 1, attempted: 2 },
          });
        }
        if (lone) {
          return message("elsewhere", otherRoom);
        }
        const success = mode === "returned success" || misplaced;
        const results = misplaced
          ? [{ ...message("first"), content: "ABC" }, message("second", otherRoom)]
          : [
              message("file"),
              { ...message("first"), content: "A" },
              ...(success ? [{ ...message("middle", otherRoom), content: "B" }] : []),
              { ...message("last"), content: "C" },
            ];
        for (const item of results) {
          await onDeliveryResult?.(item);
        }
        const receipt = createMessageReceiptFromOutboundResults({
          results,
          kind: misplaced ? "media" : "text",
        });
        receipt.parts[0]!.kind = "media";
        if (success) {
          return { ...results[0]!, receipt };
        }
        throw createChannelPartialDeliveryError(
          mode === "ambiguous" ? new Error("outcome unknown") : refused(mode !== "refused"),
          {
            visibleReplySent: true,
            receipt,
            content: "AC",
            mediaProgress: {
              accepted: 1,
              attempted: mediaUrls.length,
              captionPages: [true, false, true].map((sent) => ({ length: 1, accepted: sent })),
            },
          },
        );
      });
      const delivery = sessionDelivery();
      const sent = delivery.deliver(
        { text: "ABC", mediaUrls },
        mode === "block" ? "block" : "final",
      );
      if (unconfirmed) {
        await expect(sent).rejects.toThrow("Check the original conversation before sending again");
      } else if (text === undefined) {
        await expect(sent).rejects.toThrow();
      } else {
        await sent;
      }
      expect(calls).toEqual([
        { to: room.to, text: "ABC", files: mediaUrls },
        ...(text === undefined ? [] : [{ to: room.to, text, files }]),
      ]);
      if (unconfirmed) {
        expect(delivery.delivered).toBe(false);
      }
    },
  );

  it("does not reapply the sending hook to a recovered footer", async () => {
    const calls = recordSends(async (_, onDeliveryResult) => {
      const rows = [
        { ...message("file"), content: "ABC" },
        { ...message("footer", otherRoom), content: "Reviewed" },
      ];
      for (const r of rows) {
        await onDeliveryResult?.(r);
      }
      const receipt = createMessageReceiptFromOutboundResults({ results: rows, kind: "text" });
      receipt.parts[0]!.kind = "media";
      return { ...rows[0]!, receipt };
    }, false);
    const registry = getActivePluginRegistry();
    assert(registry);
    const handler = vi.fn(({ content }: { content: string }) => ({
      content: content + " Reviewed",
    }));
    addTestHook({ registry, pluginId: "review", hookName: "message_sending", handler });
    initializeGlobalHookRunner(registry);
    onTestFinished(resetGlobalHookRunner);
    await sessionDelivery().deliver({ text: "ABC", mediaUrls: [one] }, "final");
    expect(calls.map((call) => call.text)).toEqual(["ABC Reviewed", "Reviewed"]);
    expect(handler).toHaveBeenCalledTimes(1);
  });
  it.each(["withheld", "unadopted", "preceding", "controls", "failed controls"])(
    "keeps partial recovery on the original route (%s)",
    async (mode) => {
      const controls = { matrix: { buttons: ["Continue"] } };
      const withheld = mode === "withheld";
      const plain = withheld || mode === "unadopted" || mode === "preceding";
      const failing = mode === "failed controls";
      const calls = recordSends(async (n, onDeliveryResult) => {
        if (n > 1) {
          if (failing) {
            throw new Error("retry outcome unknown");
          }
          return message("delivered");
        }
        const sent = message("file");
        await onDeliveryResult?.(sent);
        const receipt = createMessageReceiptFromOutboundResults({ results: [sent], kind: "media" });
        throw createChannelPartialDeliveryError(refused(), {
          visibleReplySent: true,
          content: plain ? "ABC" : "",
          receipt,
          mediaProgress: {
            accepted: 1,
            attempted: plain ? 2 : 1,
            ...(plain
              ? {}
              : {
                  pendingCaptionData: { matrix: { buttons: ["Not approved"] } },
                  captionPages: [{ length: 3, accepted: false }],
                }),
          },
        });
      });
      const wake = {
        ready: Promise.resolve(),
        start: () => (mode === "unadopted" ? undefined : async () => {}),
        release: () => {},
        withholdAnswer: withheld,
      };
      const finish = wake.start();
      const delivery = sessionDelivery(wake, () => Boolean(finish) && !wake.withholdAnswer);
      const payload = {
        text: "ABC",
        mediaUrls: plain || failing ? [one, two] : [one],
        ...(plain ? {} : { channelData: controls }),
      };
      if (mode === "preceding") {
        setReplyPayloadMetadata(payload, { precedingInputAnswer: true });
      }
      const failed = await delivery.deliver(payload, "final").then(
        () => false,
        () => true,
      );
      expect(calls.slice(1)).toEqual([
        {
          to: room.to,
          text: plain ? "" : "ABC",
          files: plain || failing ? [two] : [],
          controls: plain ? undefined : controls,
        },
      ]);
      expect(failed).toBe(failing);
      if (failing) {
        expect(delivery.finalParts?.[0]?.delivery).toEqual({ status: "routed" });
      } else if (!plain) {
        expect(delivery.finalParts?.[0]?.delivery).toMatchObject({
          status: "confirmed",
          route: room,
        });
      }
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
