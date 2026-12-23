import path from "node:path";
import { debuglog } from "node:util";
import { expect, it, vi } from "vitest";
import type { WhatsAppStructuredContactContext } from "../extensions/whatsapp/api.js";
import {
  buildWhatsAppInboundTransportContext,
  createTestWebInboundMessage,
  createWebOnMessageHandler,
  createWhatsAppReplyPlan,
} from "../extensions/whatsapp/test-api.js";
import { buildCurrentInboundPrompt } from "../src/agents/embedded-agent-runner/run/runtime-context-prompt.js";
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
import { buildInboundUserContext } from "../src/auto-reply/reply/inbound-meta.js";
import { enqueueFollowupRun, scheduleFollowupDrain } from "../src/auto-reply/reply/queue.js";
import {
  createQueueTestRun,
  createQueueSettings,
} from "../src/auto-reply/reply/queue.test-helpers.js";
import { consumePendingGroupHistory } from "../src/auto-reply/reply/queue/ambient-context.js";
import { clearFollowupQueue } from "../src/auto-reply/reply/queue/state.js";
import { bindQueuedGroupHistory } from "../src/auto-reply/reply/queue/types.js";
import { createMockTypingController } from "../src/auto-reply/reply/test-helpers.js";
import type { ReplyPayload } from "../src/auto-reply/types.js";
import type { OpenClawConfig } from "../src/config/types.openclaw.js";
import { getChildLogger } from "../src/logging.js";
import { buildChannelInboundEventContext } from "../src/plugin-sdk/channel-inbound.js";
import {
  captureActivePluginRegistrySnapshot,
  rollbackStagedPluginRegistry,
  stageActivePluginRegistry,
} from "../src/plugins/runtime.js";
import { resolveAgentRoute } from "../src/routing/resolve-route.js";
import { createOutboundTestPlugin, createTestRegistry } from "../src/test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../src/test-utils/openclaw-test-state.js";

it.each([
  "standalone",
  "late-mentioned-edit",
  "reprojected-revert",
  "first-part",
  "last-part",
  "contact-without-preview",
  "contact-last-without-preview",
  "quoted-contact",
  "revoked-contact",
  "newer-native-preview",
] as const)("keeps queued WhatsApp quote context current (%s)", async (kind) => {
  const multipleQuestions = kind === "standalone" || kind === "late-mentioned-edit";
  const isLastContact = kind === "contact-last-without-preview";
  const revokedContact = kind === "revoked-contact";
  const quotedContact = kind === "quoted-contact" || revokedContact;
  const isContact = kind === "contact-without-preview" || isLastContact || quotedContact;
  const nativePreviewIsNewer = kind === "newer-native-preview";
  const reprojectedRevert = kind === "reprojected-revert";
  const batched =
    kind === "first-part" ||
    kind === "last-part" ||
    (isContact && !quotedContact) ||
    reprojectedRevert;
  const contact: WhatsAppStructuredContactContext = {
    kind: "contact",
    total: 1,
    contacts: [{ name: "Dispatch Desk", phones: ["+12025550110", "+12025550120"] }],
  };
  if (kind === "quoted-contact") {
    contact.kind = "contacts";
    contact.contacts.push(
      ...Array.from({ length: 40 }, (_, index) => ({
        name: `Example shared contact ${index}`,
        phones: [`+120255501${30 + index}`],
      })),
    );
    contact.total = contact.contacts.length;
  }
  await withOpenClawTestState({ label: "wa-edited-quote" }, async () => {
    const group = "123@g.us";
    const cfg: OpenClawConfig = {
      channels: {
        whatsapp: {
          groupPolicy: "allowlist",
          groupAllowFrom: ["+111", "+222"],
          groups: { [group]: { requireMention: true } },
        },
      },
    };
    const backgroundTasks = new Set<Promise<unknown>>();
    const queued: ReturnType<typeof createQueueTestRun>[] = [];
    const projections: Array<() => ReturnType<typeof buildInboundUserContext>> = [];
    const requeues: Array<() => ReturnType<typeof createQueueTestRun>> = [];
    const handler = createWebOnMessageHandler({
      cfg,
      buildContext: buildChannelInboundEventContext,
      replyLogger: getChildLogger(),
      verbose: false,
      connectionId: "edited-quote",
      maxMediaBytes: 1024,
      groupHistoryLimit: 10,
      groupHistories: new Map(),
      groupMemberNames: new Map(),
      backgroundTasks,
      replyResolver: async () => undefined,
      dispatchReplyFromConfig: async ({ ctx, replyOptions }) => {
        const project = () =>
          buildInboundUserContext(ctx, undefined, undefined, replyOptions?.pendingGroupHistory);
        const enqueue = () => {
          const { text, pendingGroupHistory } = project();
          const run = createQueueTestRun(
            { prompt: ctx.RawBody!, currentInboundContext: { text } },
            { sessionKey: ctx.SessionKey! },
          );
          bindQueuedGroupHistory(run, pendingGroupHistory);
          expect(
            enqueueFollowupRun(
              run.run.sessionKey!,
              run,
              { mode: "followup", debounceMs: 0 },
              "none",
              undefined,
              false,
            ),
          ).toBe(true);
          return run;
        };
        projections.push(project);
        requeues.push(enqueue);
        queued.push(enqueue());
        return { queuedFinal: false, counts: { final: 0, block: 0, tool: 0 } };
      },
    });
    const inbound = (id: string, body: string, sender: string) =>
      createTestWebInboundMessage({
        event: { id },
        payload: { body },
        platform: {
          chatJid: group,
          senderJid: sender + "@s.whatsapp.net",
          selfJid: "123@s.whatsapp.net",
        },
        group: { mentions: { jids: body.includes("@123") ? ["123@s.whatsapp.net"] : [] } },
        admission: { conversation: { kind: "group", id: group }, sender: { id: "+" + sender } },
      });
    try {
      const note = inbound("note", isContact ? "<contact>" : "Delivery is Thursday", "111");
      if (isContact) {
        note.payload.channelStructuredContext = [
          { label: "WhatsApp contact", source: "whatsapp", type: "contact", payload: contact },
        ];
      }
      if (batched) {
        const parts = [
          {
            id: "note",
            body: note.payload.body,
            structuredContext: note.payload.channelStructuredContext,
          },
          { id: "dock", body: "Dock 7" },
        ];
        if (kind === "last-part" || isLastContact) {
          parts.reverse();
        }
        note.event.id = parts.at(-1)!.id;
        note.payload.body = parts.map((part) => part.body).join("\n");
        note.group!.batchedMessages = parts;
      }
      await handler(note);
      const edit = inbound("note", "Delivery is Friday", "111");
      edit.event.revision = "edit";
      const questionText = isContact
        ? "What name and numbers are on this card?"
        : "Which day is delivery?";
      const question = inbound("ask", "@123 " + questionText, "222");
      question.quote = {
        context: {
          id: "note",
          body: quotedContact
            ? "<contact>"
            : isContact
              ? "[quoted message unavailable]"
              : nativePreviewIsNewer
                ? "Delivery is Friday"
                : "Delivery is Thursday",
          sender: { jid: "111@s.whatsapp.net", label: "Alice" },
          ...(quotedContact ? { contact } : {}),
        },
      };
      await handler(question);
      if (revokedContact) {
        const revoke = inbound("note", "", "111");
        revoke.event.revision = "revoke";
        await handler(revoke);
      }
      if (multipleQuestions) {
        const secondQuestion = inbound("ask-again", "@123 Confirm the delivery day?", "222");
        secondQuestion.quote = question.quote;
        await handler(secondQuestion);
      }
      if (!isContact && !nativePreviewIsNewer) {
        await handler(edit);
      }
      expect(queued).toHaveLength(multipleQuestions ? 2 : 1);
      if (!isContact && !nativePreviewIsNewer) {
        for (const project of projections) {
          const { text } = project();
          expect(text).not.toContain("Thursday");
          expect(text.match(/Friday/g)).toHaveLength(1);
        }
      }
      if (reprojectedRevert) {
        clearFollowupQueue(queued[0]!.run.sessionKey!, "reset");
        queued[0] = requeues[0]!();
        const siblingEdit = inbound("dock", "Dock 9", "111");
        siblingEdit.event.revision = "edit";
        await handler(siblingEdit);
        const revert = inbound("note", "Delivery is Thursday", "111");
        revert.event.revision = "edit";
        await handler(revert);
      }
      const run = queued[0]!;
      const prompt = buildCurrentInboundPrompt({
        context: consumePendingGroupHistory(run),
        prompt: run.prompt,
      });
      expect(prompt).toContain(questionText);
      expect(prompt).toContain('"message_id":"note","sender_label":"Alice"');
      if (revokedContact) {
        for (const text of [prompt, ...projections.map((project) => project().text)]) {
          expect(text).not.toMatch(/Dispatch Desk|\+12025550110|\+12025550120/);
        }
      } else if (isContact) {
        if (quotedContact) {
          expect(prompt).toContain("Example shared contact 20");
          expect(prompt).toContain("+12025550150");
          expect(prompt).toMatch(
            /Reply target of current user message[^\n]*\n```json\n[^\n]*Dispatch Desk/,
          );
        }
        expect(prompt).toContain("Dispatch Desk");
        expect(prompt).toContain("+12025550110");
        expect(prompt).toContain("+12025550120");
      } else if (nativePreviewIsNewer) {
        expect(prompt).toContain("Delivery is Friday");
      } else if (reprojectedRevert) {
        expect(prompt).toContain('"body":"Delivery is Thursday"');
        expect(prompt).not.toContain("Friday");
      } else {
        expect(prompt).not.toContain("Thursday");
        expect(prompt.match(/Friday/g)).toHaveLength(1);
      }
      if (multipleQuestions) {
        if (kind === "late-mentioned-edit") {
          const lateEdit = inbound("note", "@123 Delivery is Saturday", "111");
          lateEdit.event.revision = "edit";
          lateEdit.wasMentioned = true;
          await handler(lateEdit);
          expect(queued).toHaveLength(2);
        }
        const second = queued[1]!;
        const secondPrompt = buildCurrentInboundPrompt({
          context: consumePendingGroupHistory(second),
          prompt: second.prompt,
        });
        expect(secondPrompt).toContain("Confirm the delivery day?");
        expect(secondPrompt).toContain('"message_id":"note","sender_label":"Alice"');
        expect(secondPrompt).not.toContain("Thursday");
        expect(
          secondPrompt.match(kind === "late-mentioned-edit" ? /Saturday/g : /Friday/g),
        ).toHaveLength(1);
      }
      if (isLastContact) {
        expect(prompt).toMatch(/#note[^\n]*Dock 7[^\n]*Dispatch Desk/);
        expect(prompt).not.toMatch(/#dock[^\n]*Dispatch Desk/);
        expect(prompt).not.toMatch(/#note[^\n]*\[reply target\]/);
      } else if (reprojectedRevert) {
        expect(prompt).toContain("Dock 9");
        expect(prompt).not.toContain("Dock 7");
      } else if (batched) {
        expect(prompt).toMatch(/#dock[^\n]*: Dock 7/);
        expect(prompt).not.toMatch(/#note[^\n]*Dock 7/);
        expect(prompt).not.toMatch(/#dock[^\n]*\[reply target\]/);
      }
    } finally {
      for (const run of queued) {
        clearFollowupQueue(run.run.sessionKey!, "reset");
      }
      await Promise.allSettled(backgroundTasks);
    }
  });
});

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
