import assert from "node:assert/strict";
import { createReadStream } from "node:fs";
import path from "node:path";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import { saveMediaStream } from "openclaw/plugin-sdk/media-store";
import {
  getReplyFromConfig,
  dispatchInboundMessageWithBufferedDispatcher,
} from "openclaw/plugin-sdk/reply-runtime";
import { getChildLogger } from "openclaw/plugin-sdk/runtime-env";
import {
  createInboundDecisionParams,
  buildIMessageInboundContext,
  resolveIMessageInboundDecision,
  stageIMessageAttachments,
  setIMessageRuntime,
} from "../../../../../../extensions/imessage/test-api.js";
import {
  createWebOnMessageHandler,
  createTestWebInboundMessage,
  setWhatsAppRuntime,
} from "../../../../../../extensions/whatsapp/test-api.js";

const root = process.env.OPENCLAW_DEV_SOURCE_ROOT;
assert(root, "The fixture runs with the prepared repo CLI");
const clip = path.join(root, "ui/src/e2e/fixtures/video-poster.mp4");
export default {
  id: "channel-video-ingress",
  register(api: OpenClawPluginApi) {
    api.registerGatewayMethod(
      "channel-video-ingress.receive",
      async ({ params, respond }) => {
        try {
          const cfg = api.config;
          const channel = params.channel;
          assert(channel === "whatsapp" || channel === "imessage");
          const portrait = channel === "whatsapp" && params.kind === "image";
          const caption = portrait
            ? "Portrait photo"
            : channel === "whatsapp"
              ? "Can you review this clip?"
              : "What is in this video?";
          if (channel === "whatsapp") {
            setWhatsAppRuntime(api.runtime);
            const mediaPath = portrait
              ? path.join(
                  root,
                  "extensions/whatsapp/src/auto-reply/monitor/fixtures/portrait-exif-6.jpg",
                )
              : clip;
            const mime = portrait ? "image/jpeg" : "video/mp4";
            const saved = await saveMediaStream(
              createReadStream(mediaPath),
              mime,
              "inbound",
              100_000,
              path.basename(mediaPath),
            );
            const tasks = new Set<Promise<unknown>>();
            const receive = createWebOnMessageHandler({
              cfg,
              verbose: false,
              connectionId: "fixture",
              maxMediaBytes: 100_000,
              groupHistoryLimit: 0,
              groupHistories: new Map(),
              groupMemberNames: new Map(),
              backgroundTasks: tasks,
              replyResolver: getReplyFromConfig,
              replyLogger: getChildLogger(),
              buildContext: api.runtime.channel.inbound.buildContext,
              dispatchReplyFromConfig: api.runtime.channel.reply.dispatchReplyFromConfig,
            });
            await receive(
              createTestWebInboundMessage({
                event: { id: portrait ? "wa-photo-1" : "wa-video-1" },
                payload: {
                  body: caption,
                  media: { path: saved.path, kind: portrait ? "image" : "video", type: mime },
                },
                platform: { senderName: "Sam", sender: { name: "Sam", e164: "+15551234567" } },
              }),
            );
            await Promise.all(tasks);
          } else {
            setIMessageRuntime(api.runtime);
            const input = createInboundDecisionParams({
              cfg,
              message: {
                text: caption,
                sender_name: "Sam",
                attachments: [{ original_path: clip, mime_type: "video/mp4" }],
              },
            });
            const decision = await resolveIMessageInboundDecision(input);
            assert(decision.kind === "dispatch");
            const media = await stageIMessageAttachments(input.message.attachments ?? [], {
              maxBytes: 100_000,
              allowedRoots: [path.dirname(clip)],
            });
            assert.equal(media.unavailableCount, 0);
            const { ctxPayload } = await buildIMessageInboundContext({
              ...input,
              decision,
              accountService: undefined,
              media: { facts: media.attachments },
              buildContext: api.runtime.channel.inbound.buildContext,
            });
            await dispatchInboundMessageWithBufferedDispatcher({
              ctx: ctxPayload,
              cfg,
              dispatcherOptions: { deliver: async () => {} },
              dispatchReplyFromConfig: api.runtime.channel.reply.dispatchReplyFromConfig,
            });
          }
          respond(true, { channel });
        } catch (error) {
          respond(false, undefined, { code: "UNAVAILABLE", message: String(error) });
        }
      },
      { scope: "operator.admin" },
    );
  },
};
