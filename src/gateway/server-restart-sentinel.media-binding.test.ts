import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { setImmediate as nextMacrotask } from "node:timers/promises";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import MarkdownIt from "markdown-it";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSolidPngBuffer } from "../../test/helpers/image-fixtures.js";
import type { AgentGeneratedAttachment } from "../agents/generated-attachments.js";
import { resetGeneratedMediaTaskActivityForTests } from "../agents/media-generation-activity.test-support.js";
import {
  setSubagentAnnounceDeliveryDepsForTest,
  type SubagentAnnounceDeliveryTestDeps,
} from "../agents/subagents/announce/subagent-announce-overrides.test-support.js";
import { extractStoredAssistantText } from "../agents/tools/chat-history-text.js";
import * as background from "../agents/tools/media-generate-background-shared.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import * as messageRuntime from "../channels/message/runtime.js";
import type { ChannelOutboundAdapter } from "../channels/plugins/types.public.js";
import { captureRuntimeConfigAsyncReader } from "../config/io.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  appendTranscriptMessage,
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../config/sessions/session-accessor.js";
import { rotateAgentEventLifecycleGeneration } from "../infra/agent-events.js";
import { inspectDeliveryQueueReceipt } from "../infra/delivery-queue-sqlite.js";
import { deliverOutboundPayloads } from "../infra/outbound/deliver.js";
import { OUTBOUND_DELIVERY_PREPARATION_QUEUE_NAME } from "../infra/outbound/delivery-queue-namespaces.js";
import { withStableDeliveryPreparation } from "../infra/outbound/delivery-queue-preparation.js";
import { drainPendingDeliveriesCore } from "../infra/outbound/delivery-queue-recovery.js";
import { loadUnfinishedDelivery } from "../infra/outbound/delivery-queue-storage.js";
import { drainPendingSessionDelivery } from "../infra/session-delivery-queue-recovery.js";
import * as queue from "../infra/session-delivery-queue-storage.js";
import { SessionDeliveryAcknowledgementFinalizeError } from "../infra/session-delivery-queue.records.js";
import { MediaFetchError } from "../media/fetch.js";
import { SaveMediaSourceError } from "../media/store.shared.js";
import { ensureGlobalHookRunner, resetGlobalHookRunner } from "../plugins/hook-runner-global.js";
import type { PluginHookHandlerMap } from "../plugins/hook-types.js";
import { addTestHook } from "../plugins/hooks.test-helpers.js";
import { withPluginRuntimeRegistryScope } from "../plugins/runtime/gateway-request-scope.js";
import { chatRef } from "../sessions/chat-ref.js";
import { beginSessionEffect } from "../sessions/session-controller.lifecycle.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { createOutboundTestPlugin, createTestRegistry } from "../test-utils/channel-plugins.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { renderPublicSessionDocument } from "./control-ui-public-session-render.js";
import { deliverQueuedSessionDelivery } from "./server-restart-sentinel.js";

afterEach(() => {
  setSubagentAnnounceDeliveryDepsForTest();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetGeneratedMediaTaskActivityForTests();
  resetGlobalHookRunner();
});

async function withMediaSession(
  run: (fixture: Awaited<ReturnType<typeof createMediaFixture>>) => Promise<void>,
  channel: "discord" | "slack" | "webchat" = "discord",
  options: Parameters<typeof createMediaFixture>[2] = {},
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
  channel: "discord" | "slack" | "webchat",
  options: {
    originatingTurn?: boolean;
    accountId?: string;
    kind?: "image" | "video";
    mediaMaxMb?: number;
  },
) {
  const config = {
    agents: { ownership: "explicit" as const, entries: { main: {} } },
    ...(options.mediaMaxMb !== undefined
      ? { channels: { [channel]: { mediaMaxMb: options.mediaMaxMb } } }
      : {}),
  };
  await state.writeConfig(config);
  await captureRuntimeConfigAsyncReader()();
  const scope = {
    agentId: "main",
    sessionKey: `agent:main:${channel === "webchat" ? "" : `${channel}:channel:`}media-binding`,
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
  const kind = options.kind ?? "image";
  const lifecycle = background.createMediaGenerationTaskLifecycle(kind);
  const handle = await lifecycle.createTaskRun({
    sessionKey: scope.sessionKey,
    requesterAgentId: "main",
    prompt: "synthetic lighthouse",
    requesterOrigin:
      channel === "webchat"
        ? { channel: "webchat" }
        : { channel, to: "channel:media-binding", accountId: options.accountId },
  });
  assert(handle, "Expected admitted media operation");
  const mediaPath = state.statePath(
    "media",
    kind === "video" ? "lighthouse.mp4" : "lighthouse.png",
  );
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
  const attachments = [
    { type: kind, path: mediaPath, mimeType: kind === "video" ? "video/mp4" : "image/png" },
  ];
  const wake = (additionalAttachments: AgentGeneratedAttachment[] = []) =>
    lifecycle.wakeTaskCompletion({
      handle,
      status: "ok",
      statusLabel: "completed",
      result: "generated lighthouse",
      attachments: [...attachments, ...additionalAttachments],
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
  it("omits provider locations from size-rejection warnings", () =>
    withMediaSession(
      async ({ send, wake, pending, drain, log }) => {
        const url =
          "https://media.example.test/private-video/opaque-file.mp4?X-Amz-Signature=synthetic-signature";
        send.mockResolvedValue({
          status: "failed",
          error: new MediaFetchError(
            "max_bytes",
            `Failed to fetch media from ${url}: payload exceeds maxBytes 4`,
            { cause: SaveMediaSourceError.tooLarge(4) },
          ),
        });
        expect(await wake([{ type: "video", url }])).toEqual({ status: "queued" });
        const [entry] = await pending();
        assert(entry, "Expected queued video completion");
        await drain(entry.id);
        expect(await pending()).toEqual([]);
        const warnings = log.warn.mock.calls.flat().join("\n");
        for (const privateValue of ["media.example.test", "private-video", "synthetic-signature"]) {
          expect(warnings).not.toContain(privateValue);
        }
        expect(warnings).toContain("too large");
      },
      "slack",
      { kind: "video" },
    ));

  it.each([
    { name: "default-sized video", sizeMb: 6, rejected: false },
    { name: "oversized video", sizeMb: 17, rejected: true },
    { name: "video above the source read ceiling", sizeMb: 25, rejected: true, capMb: 16 },
    { name: "legacy queued oversized video", sizeMb: 17, rejected: true, legacy: true },
    { name: "video with failed preparation", sizeMb: 6, rejected: false, failedPreparation: true },
  ])("settles a Slack $name without competing retries", (testCase) => {
    const { sizeMb, rejected, legacy, capMb, failedPreparation } = testCase;
    return withMediaSession(
      async ({ state, scope, original, mediaPath, send, wake, pending, drain, queueContext }) => {
        send.mockRestore();
        const attempt = vi.spyOn(messageRuntime, "sendDurableMessageBatchCore");
        const received: number[] = [];
        const sendMedia = vi.fn<NonNullable<ChannelOutboundAdapter["sendMedia"]>>(
          async ({ mediaUrl, onPlatformSendDispatch }) => {
            assert(mediaUrl, "Expected staged video");
            await onPlatformSendDispatch?.();
            received.push((await fs.readFile(mediaUrl)).length);
            return { channel: "slack", messageId: "video-message" };
          },
        );
        const plugin = createOutboundTestPlugin({
          id: "slack",
          outbound: { deliveryMode: "direct", sendText: vi.fn(), sendMedia },
        });
        plugin.capabilities.mediaMaxMb = { outbound: "media-kind" };
        const registry = createTestRegistry([{ pluginId: plugin.id, plugin, source: "test" }]);
        const reply = rejected
          ? "I could not upload this video because it exceeds the size limit."
          : "Your video was delivered.";
        const callGateway = vi.fn<SubagentAnnounceDeliveryTestDeps["callGateway"]>(async () => {
          await appendTranscriptMessage(
            { ...scope, sessionId: original.sessionId },
            { message: { role: "assistant", content: [{ type: "text", text: reply }] } },
          );
          return {
            result: {
              payloads: [{ text: reply }],
              deliveryStatus: { status: "sent", resultCount: 1 },
            },
          };
        });
        setSubagentAnnounceDeliveryDepsForTest({ callGateway });
        if (legacy) {
          const enqueue = queue.enqueueClaimedSessionDelivery;
          vi.spyOn(queue, "enqueueClaimedSessionDelivery").mockImplementationOnce(
            (payload, leaseMs, context) => {
              assert(payload.kind === "agentTurn");
              const { requesterBinding: _binding, ...stored } = payload;
              return enqueue(stored, leaseMs, context);
            },
          );
        }
        await fs.mkdir(state.statePath("media"), { recursive: true });
        const bytes = Buffer.alloc(sizeMb * 1024 * 1024);
        Buffer.from("0000001c6674797069736f6d0000020069736f6d69736f326d703431", "hex").copy(bytes);
        await fs.writeFile(mediaPath, bytes);
        const additionalAttachments: AgentGeneratedAttachment[] = rejected
          ? [
              {
                type: "video",
                url: "https://example.test/video.mp4?api_key=synthetic-private-key",
              },
            ]
          : [];
        await withPluginRuntimeRegistryScope(registry, async () => {
          expect(await wake(additionalAttachments)).toEqual({ status: "queued" });
          const [entry] = await pending();
          assert(entry, "Expected queued video completion");
          const deliveryIntentId = `generated-media-delivery:v1:${entry.id}`;
          const preparationReceipt = () =>
            inspectDeliveryQueueReceipt(
              OUTBOUND_DELIVERY_PREPARATION_QUEUE_NAME,
              deliveryIntentId,
              true,
              { stateDir: state.stateDir, workerContext: queueContext },
            );
          if (failedPreparation) {
            await expect(
              withStableDeliveryPreparation({
                id: deliveryIntentId,
                stateDir: state.stateDir,
                run: async (owner) => {
                  await owner.beforeFirstModifier();
                  await owner.markPrepared();
                  throw SaveMediaSourceError.tooLarge(5 * 1024 * 1024);
                },
              }),
            ).rejects.toMatchObject({ code: "too-large" });
          }
          const failedFence = failedPreparation ? await preparationReceipt() : undefined;
          if (legacy) {
            expect(entry).not.toHaveProperty("requesterBinding");
          }
          await drain(entry.id);
          expect(await pending()).toEqual([]);
          await drain(entry.id);
          if (failedPreparation) {
            expect(attempt).not.toHaveBeenCalled();
            expect(received).toEqual([]);
            expect(callGateway).not.toHaveBeenCalled();
            expect(await preparationReceipt()).toEqual(failedFence);
            expect(failedFence).toMatchObject({ status: "failed" });
            const messages = (
              await loadTranscriptEvents({
                ...scope,
                sessionId: original.sessionId,
              })
            )
              .map((event) => asOptionalRecord(asOptionalRecord(event)?.message))
              .filter(Boolean);
            expect(messages).toHaveLength(1);
            expect(messages[0]).toMatchObject({
              display: false,
              openclawDelivery: { mediaUrls: [mediaPath] },
            });
            expect(messages.map(extractStoredAssistantText).filter(Boolean)).toEqual([]);
            expect(await fs.readFile(mediaPath)).toEqual(bytes);
            return;
          }
          expect.soft(attempt).toHaveBeenCalledOnce();
          expect(received).toEqual(rejected ? [] : [bytes.length]);
          expect(await wake(additionalAttachments)).toEqual({ status: "delivered" });
          expect(callGateway).toHaveBeenCalledOnce();
          expect(callGateway.mock.calls[0]?.[0]).toMatchObject({
            params: {
              internalEvents: [
                expect.objectContaining({
                  status: "ok",
                  mediaUrls: undefined,
                  attachments: undefined,
                }),
              ],
            },
          });
          if (rejected) {
            const request = JSON.stringify(callGateway.mock.calls[0]?.[0]);
            const events = await loadTranscriptEvents({
              ...scope,
              sessionId: original.sessionId,
            });
            const visibleReplies = events
              .map((event) => asOptionalRecord(asOptionalRecord(event)?.message))
              .map(extractStoredAssistantText)
              .filter(Boolean);
            expect(visibleReplies).toEqual([reply]);
            const uploadAttempt = attempt.mock.results[0];
            assert(uploadAttempt?.type === "return");
            const rejectedUpload = await uploadAttempt.value;
            assert(rejectedUpload.status === "failed");
            assert(rejectedUpload.error instanceof Error);
            expect(request).not.toContain(rejectedUpload.error.message);
            expect(request).not.toContain(mediaPath);
            expect(request).toContain("16MB limit");
            expect(request).not.toContain("channels.slack.mediaMaxMb");
            expect(request).not.toContain("The host sends its files");
            expect(request).not.toContain("synthetic-private-key");
          }
          expect(await fs.stat(mediaPath)).toMatchObject({ size: bytes.length });
        });
      },
      "slack",
      { kind: "video", accountId: "videos", mediaMaxMb: capMb },
    );
  });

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
  const largeMp4 = () => largeFile("0000001c6674797069736f6d0000020069736f6d69736f326d703431");
  const overDownloadLimit = (contentType: string) => () =>
    new Response("x", { headers: { "content-type": contentType, "content-length": "200000000" } });
  it.each([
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
    ({ respond, query, mimeType = "video/mp4", shown }) =>
      withMediaSession(async ({ scope, original, queueContext, pending, drain }) => {
        const url = `https://93.184.216.34/video.mp4${query}`;
        vi.stubGlobal(
          "fetch",
          vi.fn(async () => respond()),
        );
        const { id } = await queue.enqueueClaimedSessionDelivery(
          {
            kind: "agentTurn",
            sessionKey: scope.sessionKey,
            messageId: "large-hosted-video",
            route: { channel: "webchat", to: scope.sessionKey, chatType: "direct" },
            inputProvenance: {
              kind: "inter_session",
              sourceChannel: "internal",
              sourceTool: "video_generate",
            },
            sourceReplyDeliveryMode: "automatic",
            expectedMediaUrls: [url],
            expectedMediaAttachments: { [url]: { type: "video", url, mimeType } },
            suppressTextDelivery: true,
          },
          0,
          queueContext,
        );
        await drain(id);

        const events = await loadTranscriptEvents({ ...scope, sessionId: original.sessionId });
        const transcript = JSON.stringify(events);
        const link = /\[Open video\]\(<[^>]*>\)/u.exec(transcript)?.[0];
        expect(link ? new MarkdownIt().render(JSON.parse(`"${link}"`)) : undefined).toBe(
          shown ? `<p><a href="${url.replaceAll("&", "&amp;")}">Open video</a></p>\n` : undefined,
        );
        expect(transcript.includes("93.184.216.34")).toBe(shown);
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
        expect(publicPage.includes('<span class="attachment">Video</span>')).toBe(shown);
        expect(await pending()).toHaveLength(shown ? 0 : 1);
      }, "webchat"),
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
