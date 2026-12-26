import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { setImmediate as nextMacrotask } from "node:timers/promises";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import MarkdownIt from "markdown-it";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSolidPngBuffer } from "../../test/helpers/image-fixtures.js";
import type { AgentGeneratedAttachment } from "../agents/generated-attachments.js";
import { resetGeneratedMediaTaskActivityForTests } from "../agents/media-generation-activity.test-support.js";
import * as background from "../agents/tools/media-generate-background-shared.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import * as messageRuntime from "../channels/message/runtime.js";
import type { ChannelOutboundAdapter } from "../channels/plugins/types.public.js";
import { captureRuntimeConfigAsyncReader } from "../config/io.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { loadTranscriptEvents, replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { rotateAgentEventLifecycleGeneration } from "../infra/agent-events.js";
import { deliverOutboundPayloads } from "../infra/outbound/deliver.js";
import { drainPendingDeliveriesCore } from "../infra/outbound/delivery-queue-recovery.js";
import { loadUnfinishedDelivery } from "../infra/outbound/delivery-queue-storage.js";
import { drainPendingSessionDelivery } from "../infra/session-delivery-queue-recovery.js";
import * as queue from "../infra/session-delivery-queue-storage.js";
import { SessionDeliveryAcknowledgementFinalizeError } from "../infra/session-delivery-queue.records.js";
import { ensureGlobalHookRunner, resetGlobalHookRunner } from "../plugins/hook-runner-global.js";
import type { PluginHookHandlerMap } from "../plugins/hook-types.js";
import { addTestHook } from "../plugins/hooks.test-helpers.js";
import { withPluginRuntimeRegistryScope } from "../plugins/runtime/gateway-request-scope.js";
import { chatRef } from "../sessions/chat-ref.js";
import { beginSessionEffect } from "../sessions/session-controller.lifecycle.js";
import { readAssistantDisplayContent } from "../shared/assistant-display-content.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { createOutboundTestPlugin, createTestRegistry } from "../test-utils/channel-plugins.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { renderPublicSessionDocument } from "./control-ui-public-session-render.js";
import { deliverQueuedSessionDelivery } from "./server-restart-sentinel.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetGeneratedMediaTaskActivityForTests();
  resetGlobalHookRunner();
});

type MediaSessionOptions = {
  originatingTurn?: boolean;
  accountId?: string;
  mediaKind?: "image" | "video";
};

async function withMediaSession(
  run: (fixture: Awaited<ReturnType<typeof createMediaFixture>>) => Promise<void>,
  channel: "discord" | "webchat" = "discord",
  options: MediaSessionOptions = {},
) {
  await withOpenClawTestState({ prefix: "media-queue-binding-" }, async (state) => {
    const fixture = await createMediaFixture(state, channel, options);
    try {
      await run(fixture);
    } finally {
      fixture.dispose();
    }
  });
}

async function createMediaFixture(
  state: OpenClawTestState,
  channel: "discord" | "webchat",
  options: MediaSessionOptions,
) {
  const config = { agents: { ownership: "explicit" as const, entries: { main: {} } } };
  await state.writeConfig(config);
  await captureRuntimeConfigAsyncReader()();
  const scope = {
    agentId: "main",
    sessionKey: `agent:main:${channel === "webchat" ? "" : "discord:channel:"}media-binding`,
    storePath: state.statePath("agents", "main", "sessions", "sessions.json"),
  };
  const original = {
    sessionId: "original-requester",
    lifecycleRevision: "original-lifecycle",
  };
  const binding = { ...scope, ...original };
  await replaceSessionEntry(scope, { ...original, updatedAt: 1 });
  const acquire = () =>
    beginSessionEffect({
      scope: scope.storePath,
      identities: [scope.sessionKey, "original-requester"],
      assertAllowed: () => {},
    });
  const originatingTurn = options.originatingTurn ? await acquire() : undefined;
  const lifecycle = background.createMediaGenerationTaskLifecycle(options.mediaKind ?? "image");
  const handle = await lifecycle.createTaskRun({
    sessionKey: scope.sessionKey,
    requesterAgentId: "main",
    prompt: "synthetic lighthouse",
    requesterOrigin:
      channel === "webchat"
        ? { channel: "webchat" }
        : { channel: "discord", to: "channel:media-binding", accountId: options.accountId },
  });
  assert(handle, "Expected admitted media operation");
  const mediaPath = state.statePath("media", "lighthouse.png");
  const queueContext = captureOpenClawStateWorkerContext();
  const send = vi.spyOn(messageRuntime, "sendDurableMessageBatchCore").mockResolvedValue({
    status: "sent",
    results: [{ channel: "discord", messageId: "media-message" }],
  } as Awaited<ReturnType<typeof messageRuntime.sendDurableMessageBatchCore>>);
  const systemWake = vi.spyOn(sessionEvents, "enqueueSessionEventForHost");
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const drainOnce = (id: string) =>
    drainPendingSessionDelivery({
      id,
      queueContext,
      log,
      logLabel: "media binding proof",
      bypassBackoff: true,
      deliver: (entry) => deliverQueuedSessionDelivery({ entry, queueContext, deps: {} }),
    });
  const drain = drainOnce;
  const attachments = [{ type: "image" as const, path: mediaPath, mimeType: "image/png" }];
  const wake = (completionAttachments: AgentGeneratedAttachment[] = attachments) =>
    lifecycle.wakeTaskCompletion({
      handle,
      status: "ok",
      statusLabel: "completed",
      result: "generated lighthouse",
      attachments: completionAttachments,
    });
  return {
    state,
    dispose: () => {
      originatingTurn?.release();
      lifecycle.failTaskRun({ handle });
    },
    scope,
    binding,
    original,
    config,
    queueContext,
    mediaPath,
    log,
    send,
    systemWake,
    drain,
    wake,
    acquire,
    originatingTurn,
    pending: () => queue.loadPendingSessionDeliveries(queueContext),
  };
}

describe("original requester media handoff", () => {
  it.each(["rewrite", "cancel", "empty", "no-hook", "legacy", "platform-ack-loss"] as const)(
    "prepares queued generated images before the adapter: %s",
    (mode) =>
      withMediaSession(
        async ({
          state,
          scope,
          config,
          queueContext,
          mediaPath,
          log,
          wake,
          pending,
          drain,
          send,
        }) => {
          send.mockRestore();
          const originalImage = createSolidPngBuffer(1, 1, { r: 255, g: 255, b: 255 });
          const preparedImage = createSolidPngBuffer(1, 1, { r: 0, g: 0, b: 0 });
          const replacementPath = state.statePath("media", "prepared.png");
          await fs.mkdir(state.statePath("media"), { recursive: true });
          await fs.writeFile(mediaPath, originalImage);
          await fs.writeFile(replacementPath, preparedImage);
          const delivered: Array<{ to: string; text: string; image: Buffer }> = [];
          const sendMedia: NonNullable<ChannelOutboundAdapter["sendMedia"]> = async ({
            to,
            text,
            mediaUrl,
            onPlatformSendDispatch,
          }) => {
            assert(mediaUrl, "Expected an image at the adapter");
            const image = await fs.readFile(mediaUrl);
            await onPlatformSendDispatch?.();
            delivered.push({ to, text, image });
            if (mode === "platform-ack-loss") {
              throw Object.assign(new Error("socket reset after image acceptance"), {
                code: "ECONNRESET",
              });
            }
            return { channel: "discord", messageId: "prepared-image" };
          };
          const sendText = vi.fn<NonNullable<ChannelOutboundAdapter["sendText"]>>();
          const plugin = createOutboundTestPlugin({
            id: "discord",
            outbound: { deliveryMode: "direct", sendText, sendMedia },
          });
          const registry = createTestRegistry([{ pluginId: plugin.id, plugin, source: "test" }]);
          const hook = vi.fn<PluginHookHandlerMap["reply_payload_sending"]>((event) => {
            if (mode === "cancel") {
              return { cancel: true };
            }
            if (mode === "empty") {
              return { payload: {} };
            }
            return {
              payload: {
                ...event.payload,
                text: "Prepared image",
                mediaUrls: [replacementPath],
              },
            };
          });
          if (mode !== "no-hook") {
            addTestHook({
              registry,
              pluginId: plugin.id,
              hookName: "reply_payload_sending",
              handler: hook,
            });
          }
          ensureGlobalHookRunner();
          await withPluginRuntimeRegistryScope(registry, async () => {
            if (mode === "legacy") {
              await queue.enqueueClaimedSessionDelivery(
                {
                  kind: "agentTurn",
                  sessionKey: scope.sessionKey,
                  messageId: "legacy-generated-image",
                  route: {
                    channel: "discord",
                    to: "channel:media-binding",
                    accountId: "images",
                    chatType: "channel",
                  },
                  inputProvenance: {
                    kind: "inter_session",
                    sourceChannel: "internal",
                    sourceTool: "image_generate",
                  },
                  sourceReplyDeliveryMode: "automatic",
                  expectedMediaUrls: [mediaPath],
                  suppressTextDelivery: true,
                },
                0,
                queueContext,
              );
            } else {
              expect(await wake()).toEqual({ status: "queued" });
            }
            const [entry] = await pending();
            assert(entry, "Expected queued media completion");
            if (mode === "legacy") {
              expect(entry).not.toHaveProperty("requesterBinding");
            }
            if (mode === "rewrite") {
              vi.spyOn(queue, "markSessionDeliverySettlement").mockRejectedValueOnce(
                new SessionDeliveryAcknowledgementFinalizeError(entry.id),
              );
            }
            await drain(entry.id);
            const expectedDeliveries =
              mode === "cancel" || mode === "empty"
                ? []
                : [
                    {
                      to: "channel:media-binding",
                      text: mode === "no-hook" ? "" : "Prepared image",
                      image: mode === "no-hook" ? originalImage : preparedImage,
                    },
                  ];
            expect(delivered).toEqual(expectedDeliveries);
            expect(sendText).not.toHaveBeenCalled();
            if (mode !== "no-hook") {
              expect(hook).toHaveBeenCalledWith(
                expect.objectContaining({
                  kind: "final",
                  channel: "discord",
                  sessionKey: scope.sessionKey,
                  payload: expect.objectContaining({ mediaUrls: [mediaPath] }),
                }),
                expect.objectContaining({
                  channelId: "discord",
                  accountId: "images",
                  conversationId: "channel:media-binding",
                  sessionKey: scope.sessionKey,
                }),
              );
            }
            if (mode === "rewrite" || mode === "platform-ack-loss") {
              expect(await pending()).toMatchObject([
                { id: entry.id, deliveryStartedAt: expect.any(Number) },
              ]);
              await drain(entry.id);
            }
            if (mode === "platform-ack-loss") {
              const deliveryIntentId = `generated-media-delivery:v1:${entry.id}`;
              const outboundContext = { stateDir: state.stateDir, workerContext: queueContext };
              expect(
                await loadUnfinishedDelivery(deliveryIntentId, state.stateDir, outboundContext),
              ).toMatchObject({ recoveryState: "unknown_after_send" });
              await drainPendingDeliveriesCore(
                {
                  cfg: config,
                  deliver: deliverOutboundPayloads,
                  stateDir: state.stateDir,
                  log,
                  drainKey: "generated-image-ack-loss",
                  logLabel: "generated image recovery",
                  selectEntry: (outbound) => ({
                    match: outbound.id === deliveryIntentId,
                    bypassBackoff: true,
                  }),
                },
                undefined,
                outboundContext,
              );
              expect(
                await loadUnfinishedDelivery(deliveryIntentId, state.stateDir, outboundContext),
              ).toBeNull();
              await drain(entry.id);
            }
            expect(await pending()).toEqual([]);
            await drain(entry.id);
            expect(delivered).toEqual(expectedDeliveries);
            expect(hook).toHaveBeenCalledTimes(mode === "no-hook" ? 0 : 1);
          });
        },
        "discord",
        { accountId: "images" },
      ),
  );

  const largeFile = (header: string) => {
    const bytes = new Uint8Array(16 * 1024 * 1024 + 1);
    bytes.set(Buffer.from(header, "hex"));
    return new Response(bytes, { headers: { "content-type": "video/mp4" } });
  };
  const mp4Header = "0000001c6674797069736f6d0000020069736f6d69736f326d703431";
  const largeMp4 = () => largeFile(mp4Header);
  const smallMp4 = () =>
    new Response(Buffer.from(mp4Header, "hex"), { headers: { "content-type": "video/mp4" } });
  const stalledVideo = () => {
    throw new Error("video response is still stalled");
  };
  const overDownloadLimit = (contentType: string) => () =>
    new Response("x", { headers: { "content-type": contentType, "content-length": "200000000" } });
  it.each([
    {
      name: "returned as a link after an idle stall",
      respond: stalledVideo,
      query: "?signature=a_b&copy;=1&sect=2",
      delivery: "link" as const,
      shown: true,
      fetchCount: 0,
      replay: true,
    },
    {
      name: "returned as a link with an API key",
      respond: stalledVideo,
      query: "?api_key=private",
      delivery: "link" as const,
      shown: false,
      fetchCount: 0,
    },
    {
      name: "returned as a link with embedded credentials",
      respond: stalledVideo,
      query: "",
      sourceUrl: "https://user:password@93.184.216.34/video.mp4",
      delivery: "link" as const,
      shown: false,
      fetchCount: 0,
    },
    {
      name: "returned as a link after the requester was replaced",
      respond: stalledVideo,
      query: "",
      delivery: "link" as const,
      shown: false,
      fetchCount: 0,
      replaceRequester: true,
    },
    {
      name: "without link intent",
      respond: smallMp4,
      query: "",
      shown: false,
      downloaded: "video" as const,
    },
    {
      name: "without link intent that still stalls",
      respond: stalledVideo,
      query: "",
      shown: false,
    },
    {
      name: "marked as an image with link intent",
      respond: () =>
        new Response(new Uint8Array(createSolidPngBuffer(1, 1, { r: 255, g: 255, b: 255 })), {
          headers: { "content-type": "image/png" },
        }),
      query: "",
      delivery: "link" as const,
      attachmentType: "image" as const,
      mimeType: "image/png",
      shown: false,
      downloaded: "image" as const,
    },
    {
      name: "over the chat limit",
      respond: largeMp4,
      query: "?signature=a_b&copy;=1&sect=2",
      shown: true,
    },
    {
      name: "over the download limit",
      respond: overDownloadLimit("video/mp4"),
      query: "",
      shown: true,
    },
    {
      name: "without a type over the download limit",
      respond: overDownloadLimit("application/octet-stream"),
      query: "",
      mimeType: "application/octet-stream",
      shown: true,
    },
    {
      name: "that is an image",
      respond: () => largeFile("89504e470d0a1a0a0000000d49484452000000010000000108020000"),
      query: "",
      shown: false,
    },
    {
      name: "that is a ZIP file over the download limit",
      respond: overDownloadLimit("application/zip"),
      query: "",
      shown: false,
    },
    { name: "with a key in its link", respond: largeMp4, query: "?api_key=private", shown: false },
    {
      name: "behind a sign-in",
      respond: () =>
        new Response("no", { status: 401, headers: { "content-length": "200000000" } }),
      query: "",
      shown: false,
    },
  ])(
    "handles a hosted video $name in web chat",
    ({
      respond,
      query,
      sourceUrl,
      mimeType = "video/mp4",
      attachmentType,
      delivery,
      shown,
      downloaded,
      fetchCount = 1,
      replay = false,
      replaceRequester = false,
    }) =>
      withMediaSession(
        async ({ scope, original, binding, wake, pending, drain, send, systemWake }) => {
          const url = sourceUrl ?? `https://93.184.216.34/video.mp4${query}`;
          const fetch = vi.fn(async () => respond());
          vi.stubGlobal("fetch", fetch);
          const attachment: AgentGeneratedAttachment = {
            type: attachmentType ?? "video",
            url,
            mimeType,
            ...(delivery ? { delivery } : {}),
          };
          expect(await wake([attachment])).toEqual({ status: "queued" });
          const [entry] = await pending();
          assert(entry, "Expected queued video completion");
          expect(entry).toMatchObject({
            requesterBinding: binding,
            expectedMediaUrls: [url],
            expectedMediaAttachments: { [url]: attachment },
          });
          if (replaceRequester) {
            await replaceSessionEntry(scope, {
              sessionId: "replacement-requester",
              lifecycleRevision: "replacement-lifecycle",
              updatedAt: 2,
            });
          }
          if (replay) {
            vi.spyOn(queue, "markSessionDeliverySettlement").mockRejectedValueOnce(
              new SessionDeliveryAcknowledgementFinalizeError(entry.id),
            );
          }
          await drain(entry.id);

          const events = await loadTranscriptEvents({ ...scope, sessionId: original.sessionId });
          const transcript = JSON.stringify(events);
          const link = /\[Open video\]\(<[^>]*>\)/u.exec(transcript)?.[0];
          expect(link ? new MarkdownIt().render(JSON.parse(`"${link}"`)) : undefined).toBe(
            shown ? `<p><a href="${url.replaceAll("&", "&amp;")}">Open video</a></p>\n` : undefined,
          );
          expect(transcript.includes("93.184.216.34")).toBe(shown);
          const mediaBlocks = events
            .flatMap((event) => readAssistantDisplayContent(asOptionalRecord(event)?.message))
            .filter((block) => block.type === "video" || block.type === "image");
          expect(mediaBlocks).toEqual(
            downloaded ? [expect.objectContaining({ type: downloaded })] : [],
          );
          const publicPage = renderPublicSessionDocument({
            messages: events.map((event) => asOptionalRecord(event)?.message),
            title: "Public",
            truncated: false,
            latestUrl: "/latest",
            canonicalUrl: "https://example.test/public",
            cardUrl: "https://example.test/card.png",
            assetBasePath: "",
          });
          expect(publicPage).not.toContain("93.184.216.34");
          expect(publicPage).not.toContain("signature=a_b");
          if (!downloaded) {
            expect(publicPage.includes('<span class="attachment">Video</span>')).toBe(shown);
          }
          if (replay) {
            expect(await pending()).toMatchObject([
              {
                id: entry.id,
                preparedMediaBlocks: {
                  [url]: [
                    {
                      type: "text",
                      text: expect.stringContaining("[Open video]"),
                      publicAttachmentName: "Video",
                    },
                  ],
                },
              },
            ]);
            await drain(entry.id);
            expect(await loadTranscriptEvents({ ...scope, sessionId: original.sessionId })).toEqual(
              events,
            );
          }
          const settled = shown || downloaded || replaceRequester;
          expect(await pending()).toHaveLength(settled ? 0 : 1);
          if (settled) {
            await drain(entry.id);
            expect(await loadTranscriptEvents({ ...scope, sessionId: original.sessionId })).toEqual(
              events,
            );
          }
          expect(fetch).toHaveBeenCalledTimes(fetchCount);
          expect(send).not.toHaveBeenCalled();
          expect(systemWake).not.toHaveBeenCalled();
          if (replaceRequester) {
            expect(
              await loadTranscriptEvents({ ...scope, sessionId: "replacement-requester" }),
            ).toEqual([]);
          }
        },
        "webchat",
        { mediaKind: "video" },
      ),
  );

  it.each(["link", "unmarked", "mixed", "non-video", "unsafe"] as const)(
    "preserves queued external media delivery intent: %s",
    (mode) =>
      withMediaSession(
        async ({ wake, pending, drain, send, binding }) => {
          const url =
            mode === "unsafe"
              ? "https://93.184.216.34/video.mp4?api_key=private"
              : "https://93.184.216.34/video.mp4?signature=a_b&copy;=1";
          const first = "https://93.184.216.34/first.mp4";
          const second = "https://93.184.216.34/second.mp4";
          const last = "https://93.184.216.34/last.mp4";
          const attachment: AgentGeneratedAttachment = {
            type: mode === "non-video" ? "image" : "video",
            url,
            ...(mode === "unmarked" ? {} : { delivery: "link" as const }),
          };
          const attachments: AgentGeneratedAttachment[] =
            mode === "mixed" || mode === "unsafe" || mode === "unmarked"
              ? [
                  { type: "video", url: first },
                  { type: "video", url: second },
                  attachment,
                  { type: "video", url: last },
                ]
              : [attachment];
          expect(await wake(attachments)).toEqual({ status: "queued" });
          const [entry] = await pending();
          assert(entry, "Expected queued external video completion");
          await drain(entry.id);
          if (mode === "unsafe") {
            expect(send).not.toHaveBeenCalled();
            expect(await pending()).toMatchObject([{ id: entry.id }]);
            expect((await pending())[0]).not.toHaveProperty("deliveryStartedAt");
            return;
          }
          const link = {
            text: "[Open video](<https://93.184.216.34/video.mp4?signature=a_b\\&copy;=1>)",
          };
          const payloads =
            mode === "mixed"
              ? [{ mediaUrls: [first, second] }, link, { mediaUrls: [last] }]
              : mode === "unmarked"
                ? [{ mediaUrls: [first, second, url, last] }]
                : mode === "non-video"
                  ? [{ mediaUrls: [url] }]
                  : [link];
          expect(send).toHaveBeenCalledOnce();
          expect(send.mock.calls[0]?.[0]).toMatchObject({
            channel: "discord",
            to: "channel:media-binding",
          });
          expect(send.mock.calls[0]?.[0].payloads).toEqual(payloads);
          expect(send.mock.calls[0]?.[3]).toEqual(chatRef(binding));
          expect(await pending()).toEqual([]);
          await drain(entry.id);
          expect(send).toHaveBeenCalledOnce();
        },
        "discord",
        { mediaKind: "video" },
      ),
  );

  it.each([
    "current",
    "replaced-after",
    "rotated-after",
    "store-after",
    "replaced-at-enqueue",
    "store-at-enqueue",
    "generation-at-enqueue",
  ] as const)("keeps successful queue admission bound to the requester: %s", (change) =>
    withMediaSession(async (fixture) => {
      const { state, wake, scope, queueContext, send, systemWake, drain } = fixture;
      const mutate = async () => {
        if (change === "generation-at-enqueue") {
          rotateAgentEventLifecycleGeneration();
        } else if (change.startsWith("store")) {
          const replacementStore = state.statePath("replacement", "sessions.json");
          await replaceSessionEntry(
            { ...scope, storePath: replacementStore },
            { ...fixture.original, updatedAt: 2 },
          );
          setRuntimeConfigSnapshot({
            ...fixture.config,
            session: { store: replacementStore },
          });
        } else {
          await replaceSessionEntry(scope, {
            sessionId: change.startsWith("replaced")
              ? "replacement-requester"
              : "original-requester",
            lifecycleRevision: "replacement-lifecycle",
            updatedAt: 2,
          });
        }
      };
      const enqueueOriginal = queue.enqueueClaimedSessionDelivery;
      const enqueue = vi.spyOn(queue, "enqueueClaimedSessionDelivery");
      if (change.endsWith("at-enqueue")) {
        enqueue.mockImplementationOnce(async (...args) => {
          await mutate();
          return enqueueOriginal(...args);
        });
      }
      const result = await wake();
      const entries = await queue.loadPendingSessionDeliveries(queueContext);
      if (change.endsWith("at-enqueue")) {
        expect(result).toEqual({ status: "permanent_failure" });
        expect(enqueue).toHaveBeenCalledTimes(1);
        expect(entries).toEqual([]);
      } else {
        expect(result).toEqual({ status: "queued" });
        expect(entries).toHaveLength(1);
        const entry = entries[0]!;
        expect(entry).toMatchObject({ requesterBinding: fixture.binding });
        if (change.endsWith("after")) {
          await mutate();
        }
        await drain(entry.id);
        expect(await queue.loadPendingSessionDeliveries(queueContext)).toEqual([]);
        if (change === "current") {
          expect(send.mock.calls[0]?.[3]).toEqual(chatRef(fixture.binding));
        }
      }
      const deliveryCount = change === "current" ? 1 : 0;
      expect(send).toHaveBeenCalledTimes(deliveryCount);
      expect(systemWake).not.toHaveBeenCalled();
      expect(await loadTranscriptEvents({ ...scope, sessionId: "replacement-requester" })).toEqual(
        [],
      );
    }),
  );

  it("sends produced media to an external route while a later unrelated turn holds the session", () =>
    withMediaSession(async ({ wake, acquire, pending, drain, send }) => {
      const laterTurn = await acquire();
      try {
        expect(await wake()).toEqual({ status: "queued" });
        const [entry] = await pending();
        assert(entry, "Expected queued media completion");
        await drain(entry.id);
        expect(send).toHaveBeenCalledOnce();
        expect(await pending()).toEqual([]);
      } finally {
        laterTurn.release();
      }
    }));

  it("keeps media queued while the originating turn is still settling", () =>
    withMediaSession(
      async ({ wake, originatingTurn, pending, drain, send }) => {
        assert(originatingTurn, "Expected originating turn");
        let settled = false;
        const woken = wake().finally(() => {
          settled = true;
        });
        for (let tick = 0; tick < 5; tick += 1) {
          await nextMacrotask();
        }
        expect(settled).toBe(false);
        expect(await pending()).toEqual([]);
        originatingTurn.release();
        expect(await woken).toEqual({ status: "queued" });
        const [entry] = await pending();
        assert(entry, "Expected queued media completion");
        await drain(entry.id);
        expect(send).toHaveBeenCalledOnce();
      },
      "discord",
      { originatingTurn: true },
    ));
});
