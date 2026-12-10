import path from "node:path";
import { debuglog } from "node:util";
import { expect, it, vi } from "vitest";
import {
  buildWhatsAppInboundTransportContext,
  createTestWebInboundMessage,
  createWhatsAppReplyPlan,
} from "../extensions/whatsapp/test-api.js";
import { accountFollowupTurn } from "../src/auto-reply/reply/agent-runner-result-accounting.js";
import {
  resolveFollowupDeliveryDecision,
  deliverFollowupDecision,
} from "../src/auto-reply/reply/followup-delivery.js";
import {
  createSettledExecution,
  createTurn,
} from "../src/auto-reply/reply/followup-delivery.test-helpers.js";
import { prepareQueuedOriginDelivery } from "../src/auto-reply/reply/get-reply-run-queue.js";
import { enqueueFollowupRun, scheduleFollowupDrain } from "../src/auto-reply/reply/queue.js";
import {
  createQueueTestRun,
  createQueueSettings,
} from "../src/auto-reply/reply/queue.test-helpers.js";
import { createMockTypingController } from "../src/auto-reply/reply/test-helpers.js";
import type { ReplyPayload } from "../src/auto-reply/types.js";
import type { OpenClawConfig } from "../src/config/types.openclaw.js";
import { getChildLogger } from "../src/logging.js";
import {
  captureActivePluginRegistrySnapshot,
  rollbackStagedPluginRegistry,
  stageActivePluginRegistry,
} from "../src/plugins/runtime.js";
import { resolveAgentRoute } from "../src/routing/resolve-route.js";
import { createOutboundTestPlugin, createTestRegistry } from "../src/test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../src/test-utils/openclaw-test-state.js";

it("applies the source quote mode to queued WhatsApp answers, never to a separate usage footer", async () => {
  await withOpenClawTestState({ label: "wa-queued-swipe" }, async (state) => {
    const cfg: OpenClawConfig = {
      channels: { whatsapp: {} },
      messages: { responseUsage: "tokens" },
    };
    const to = "+15551234567";
    const sends: Array<[string, string | null]> = [];
    const record = (kind: string, id?: string | null) => {
      sends.push([kind, id ?? null]);
      return { channel: "whatsapp", messageId: String(sends.length) };
    };
    const plugin = createOutboundTestPlugin({
      id: "whatsapp",
      outbound: {
        deliveryMode: "direct",
        sendText: async ({ text, replyToId }) => record(text, replyToId),
        sendMedia: async ({ mediaUrl, replyToId }) =>
          record(path.basename(mediaUrl ?? ""), replyToId),
      },
    });
    const previous = captureActivePluginRegistrySnapshot();
    stageActivePluginRegistry(
      createTestRegistry([{ pluginId: "whatsapp", source: "test", plugin }]),
      null,
      "default",
    );
    try {
      const route = resolveAgentRoute({
        cfg,
        channel: "whatsapp",
        peer: { kind: "direct", id: to },
      });
      const key = route.sessionKey;
      const queuedAnswer = async (
        id: string,
        payloads: ReplyPayload[],
        autoCompactionCount = 0,
        replyToMode?: "first" | "all",
        implicitCurrentMessage?: "deny",
      ) => {
        const msg = createTestWebInboundMessage({
          event: { id },
          admission: { account: { replyToMode } },
        });
        const plan = createWhatsAppReplyPlan({
          cfg,
          route,
          connectionId: "fixture",
          context: { Body: "Question", CommandAuthorized: false, ReplyToId: "older-bot-message" },
          conversationId: to,
          maxMediaBytes: 1024,
          deliverReply: vi.fn(),
          replyLogger: getChildLogger(),
          replyPipeline: {},
          replyResolver: vi.fn(),
          transport: buildWhatsAppInboundTransportContext(msg),
        });
        const run = createQueueTestRun(
          {
            ...prepareQueuedOriginDelivery(plan.replyOptions),
            prompt: "Question",
            messageId: msg.event.id,
            originatingChannel: "whatsapp",
            originatingTo: to,
            originatingChatType: "direct",
            originatingReplyToMode: replyToMode ?? "off",
            originatingReplyToId: "older-bot-message",
            originatingReplyThreading: { implicitCurrentMessage },
          },
          {
            config: cfg,
            verboseLevel: "on",
            messageProvider: "whatsapp",
            sessionKey: key,
            sessionFile: path.join(state.sessionsDir(), "queued.jsonl"),
            workspaceDir: state.workspaceDir,
            agentDir: state.agentDir(),
          },
        );
        expect(enqueueFollowupRun(key, run, createQueueSettings({ mode: "followup" }))).toBe(true);
        const done = Promise.withResolvers<void>();
        scheduleFollowupDrain(key, async (queued) => {
          try {
            const turn = createTurn({ config: cfg, queued });
            const execution = createSettledExecution();
            execution.outcome.autoCompactionCount = autoCompactionCount;
            execution.outcome.result.payloads = payloads;
            execution.outcome.result.meta.agentMeta = {
              sessionId: queued.run.sessionId,
              ...execution.outcome.resolved,
              usage: { input: 12, output: 3, cost: { total: 0 } },
            };
            const defaults = {
              defaultModel: queued.run.model,
              typing: createMockTypingController(),
              typingMode: "never" as const,
            };
            const accounting = await accountFollowupTurn({
              turn,
              defaults,
              execution: {
                execution,
                runStartedAt: Date.now(),
                sessionCtx: {},
                pendingToolTasks: new Set(),
                commentaryPayloadsEnabled: false,
                progress: { drain: async () => {} },
              },
            });
            const decision = await resolveFollowupDeliveryDecision({ turn, execution, accounting });
            expect(decision.kind).toBe("deliver");
            await deliverFollowupDecision({
              decision,
              turn,
              runId: turn.runId,
              defaults,
              runFollowup: vi.fn(),
            });
            done.resolve();
          } catch (error) {
            done.reject(error);
          }
        });
        await done.promise;
      };
      await queuedAnswer("text-question", [{ text: "First" }, { text: "Second" }]);
      const media = {
        mediaUrls: ["https://example.org/answer.png", "https://example.org/second.png"],
      };
      await queuedAnswer("media-question", [media]);
      await queuedAnswer("compacted-question", [media], 1);
      await queuedAnswer("first-mode", [media], 0, "first");
      await queuedAnswer("all-mode", [media], 0, "all");
      await queuedAnswer("soft-reset", [media], 0, "first", "deny");
      debuglog("whatsapp-quote")("writer targets: %j", sends);
      expect(sends, JSON.stringify(sends)).toEqual([
        ["First", "text-question"],
        ["Second\nUsage: 12 in / 3 out", null],
        ["answer.png", "media-question"],
        ["second.png", null],
        ["Usage: 12 in / 3 out", null],
        ["🧹 Auto-compaction complete.\nUsage: 12 in / 3 out", null],
        ["answer.png", "compacted-question"],
        ["second.png", null],
        ["answer.png", "first-mode"],
        ["second.png", null],
        ["Usage: 12 in / 3 out", null],
        ["answer.png", "all-mode"],
        ["second.png", "all-mode"],
        ["Usage: 12 in / 3 out", null],
        ["answer.png", null],
        ["second.png", null],
        ["Usage: 12 in / 3 out", null],
      ]);
    } finally {
      rollbackStagedPluginRegistry(previous);
    }
  });
});
