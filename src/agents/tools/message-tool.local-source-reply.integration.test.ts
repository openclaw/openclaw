import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, onTestFinished, vi, type Mock } from "vitest";
import { replyJson, startJsonLoopback } from "../../../test/telegram-http.test-support.js";
import type { SourceReplyDeliveryMode } from "../../auto-reply/get-reply-options.types.js";
import { buildReplyPayloads } from "../../auto-reply/reply/agent-runner-payloads.js";
import { filterMessagingToolReplyPayload } from "../../auto-reply/reply/reply-payloads-dedupe.js";
import type { FinalizedMsgContext } from "../../auto-reply/templating.js";
import { mergeSessionTranscriptContext } from "../../channels/inbound-event/session-transcript-context.runtime.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { listConversations } from "../../config/sessions/conversation-registry.js";
import {
  loadSessionEntry,
  loadTranscriptEvents,
  replaceSessionEntry,
  type SessionTranscriptRuntimeTarget,
} from "../../config/sessions/session-accessor.js";
import {
  readTranscriptEventId,
  readTranscriptEventMessage,
} from "../../config/sessions/session-accessor.sqlite-read.js";
import { readActiveTranscriptEntryAnchorAsync } from "../../config/sessions/session-transcript-anchor-read.js";
import { readRecentUserAssistantTurnsForSession } from "../../config/sessions/transcript.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { projectPublicSessionItems } from "../../gateway/control-ui-public-session-project.js";
import {
  mintMessageActionTurnCapability,
  revokeMessageActionTurnCapability,
} from "../../gateway/message-action-turn-capability.js";
import { projectSessionDisplayMessage } from "../../gateway/session-display-projection.js";
import { readSessionHistorySnapshotAsync } from "../../gateway/session-history-state.js";
import * as actions from "../../infra/outbound/message-action-runner.js";
import * as logger from "../../logger.js";
import { buildOutboundMediaLoadOptions } from "../../media/load-options.js";
import * as webMedia from "../../media/web-media.js";
import {
  createMessageReceiptFromOutboundResults,
  sendDurableMessageBatch,
} from "../../plugin-sdk/channel-outbound.js";
import { createNoisyPngBuffer } from "../../plugin-sdk/test-helpers/image-fixtures.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { addTestHook } from "../../plugins/hooks.test-helpers.js";
import { getActivePluginRegistry, resetPluginRuntimeStateForTest } from "../../plugins/runtime.js";
import { createReplyOperation } from "../../sessions/session-controller.js";
import { onSessionTranscriptUpdate } from "../../sessions/transcript-events.js";
import { persistUserTurnTranscript } from "../../sessions/user-turn-transcript.persistence.js";
import { projectTranscriptForModel } from "../../shared/transcript-model-context.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { createChannelTestPluginBase } from "../../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { buildDeliveryResult } from "../command/delivery-result.js";
import { readEmbeddedMessageDeliveryFact } from "../embedded-agent-message-delivery.js";
import { isDeliveredMessagingToolResult } from "../embedded-agent-message-tool-source-reply.js";
import { visibleMessagingToolEvidence } from "../embedded-agent-messaging-evidence.js";
import {
  extractMessagingToolSend,
  extractMessagingToolSendResult,
} from "../embedded-agent-messaging-extraction.js";
import { buildEmbeddedAttemptToolRunContext } from "../embedded-agent-runner/run/attempt-tool-run-context.js";
import {
  expectComplete,
  resolveTerminal,
  textAssistant,
} from "../embedded-agent-runner/run/terminal-resolution.test-support.js";
import {
  consumeEmbeddedToolReceipt,
  recordEmbeddedToolReceipt,
} from "../embedded-agent-runner/tool-send-receipts.js";
import {
  createSubscribedSessionHarness,
  emitMessageStartAndEndForAssistantText,
  emitToolRun,
} from "../embedded-agent-subscribe.e2e-harness.js";
import { handleToolExecutionStart } from "../embedded-agent-subscribe.handlers.tools.start.js";
import {
  createTestContext,
  endTool,
} from "../embedded-agent-subscribe.handlers.tools.test-support.js";
import {
  drainPendingContextEngineTurnsBeforeRun,
  finalizeAcceptedContextEngineTurn,
} from "../harness/context-engine-turn-attempt.js";
import {
  createCommitTurn,
  createTurnEngine,
  createTurnLease,
} from "../harness/context-engine-turn.test-support.js";
import { createTelemetry, recordTelemetry } from "../harness/tool-result-facts.test-support.js";
import { SessionManager } from "../sessions/session-manager.js";
import { readToolResultDetails } from "../tool-result-error.js";
import { jsonResult } from "./common.js";
import { createMessageTool } from "./message-tool-execution.js";
import {
  registerMessageChannel,
  stubMessageSecrets,
} from "./message-tool-execution.test-support.js";

const sessionKey = "agent:main:discord:channel:12345";
const sessionId = "local-source-session";
const runId = "local-source-run";
const sourceTurnId = "local-source-turn";
const request = { sender: "User", messageId: "request-60", body: 'reply only "60"' };
const { discordPlugin } = await loadBundledPluginFacade<{ discordPlugin: ChannelPlugin }>({
  pluginId: "discord",
  artifactBasename: "api.ts",
});
const createDiscordSender = () =>
  vi.fn(async (_target: string, _text: string, _options?: unknown) => ({
    messageId: "answer-60",
    channelId: "12345",
  }));

async function assistantMessages(scope: SessionTranscriptRuntimeTarget) {
  return (await loadTranscriptEvents(scope))
    .map(readTranscriptEventMessage)
    .filter((msg) => msg?.role === "assistant");
}
async function expectPendingHistory(scope: SessionTranscriptRuntimeTarget, pending: boolean) {
  const ctx: FinalizedMsgContext = {
    Body: 'reply only "61"',
    CommandAuthorized: false,
    SessionTranscriptContext: { historyLimit: 10, historyKind: "recent" },
    InboundHistory: [request],
  };
  await mergeSessionTranscriptContext({ ...scope, ctx });
  expect(ctx.InboundHistory).toEqual(pending ? [request] : []);
}

afterEach(() => {
  vi.restoreAllMocks();
  clearRuntimeConfigSnapshot();
  resetPluginRuntimeStateForTest();
});

async function withLocalSource(
  mode: SourceReplyDeliveryMode,
  run: (fixture: {
    tool: ReturnType<typeof createMessageTool>;
    scope: SessionTranscriptRuntimeTarget;
    workspaceDir: string;
    handleAction: Mock<() => Promise<ReturnType<typeof jsonResult>>>;
    sendDiscord: ReturnType<typeof createDiscordSender>;
    capture: () => Promise<ReturnType<typeof createCommitTurn>>;
  }) => Promise<void>,
  options: {
    prepared?: boolean;
    coreMedia?: boolean;
    finalByDefault?: boolean;
    preparedText?: string;
    realDiscord?: boolean;
  } = {},
) {
  await withOpenClawTestState(
    { layout: "state-only", prefix: "local-source-reply-" },
    async (state) => {
      const storePath = path.join(state.sessionsDir(), "sessions.json");
      const scope = { agentId: "main", sessionKey, sessionId, storePath };
      const sessionEntry = { sessionId, updatedAt: 1, chatType: "channel" as const };
      const config: OpenClawConfig = {
        agents: { entries: { main: {} }, defaults: { workspace: state.workspaceDir } },
        session: { store: storePath },
        channels: {
          discord: options.realDiscord ? { enabled: true, token: "test" } : { enabled: true },
        },
      };
      setRuntimeConfigSnapshot(config);
      stubMessageSecrets();
      const handleAction = vi.fn(async () =>
        jsonResult({ ok: true, messageId: "answer-60", channelId: "12345" }),
      );
      const sendDiscord = createDiscordSender();
      const sendPayload = discordPlugin.outbound?.sendPayload;
      const sendText = discordPlugin.outbound?.sendText;
      const prepareSendPayload = discordPlugin.actions?.prepareSendPayload;
      if (!sendPayload || !sendText || !prepareSendPayload) {
        throw new Error("Missing shipped Discord preparation or outbound adapter");
      }
      registerMessageChannel({
        ...createChannelTestPluginBase({
          id: "discord",
          capabilities: { chatTypes: ["channel"] },
          config: { resolveAccount: () => ({ enabled: true }), isConfigured: () => true },
        }),
        actions: {
          describeMessageTool: () => ({ actions: ["send", "edit", "delete"] }),
          supportsAction: ({ action }) => ["send", "edit", "delete"].includes(action),
          resolveExecutionMode: () => "local",
          handleAction,
          prepareSendPayload: options.prepared
            ? async (ctx) => {
                const prepared = await prepareSendPayload(ctx);
                return options.preparedText === undefined
                  ? prepared
                  : { ...prepared, text: options.preparedText };
              }
            : undefined,
        },
        messaging: {
          normalizeTarget: (target) => target.replace(/^channel:/, ""),
          targetResolver: {
            looksLikeId: (target) => /^(?:channel:)?[0-9]+$/.test(target),
            hint: "<channel id>",
          },
        },
        outbound: options.coreMedia
          ? {
              deliveryMode: "direct",
              extractMarkdownImages: !options.prepared,
              sendText: async () => {
                if (!options.prepared) {
                  return { channel: "discord", messageId: "text" };
                }
                throw new Error("unexpected text-only send");
              },
              sendMedia: async (ctx) => ({
                channel: "discord",
                ...(await sendDiscord(ctx.to, ctx.text, ctx)),
              }),
            }
          : options.prepared
            ? {
                ...discordPlugin.outbound,
                deliveryMode: "direct",
                sendPayload: (ctx) =>
                  sendPayload(options.realDiscord ? ctx : { ...ctx, deps: { sendDiscord } }),
                sendText: (ctx) =>
                  sendText(options.realDiscord ? ctx : { ...ctx, deps: { sendDiscord } }),
              }
            : {
                deliveryMode: "direct",
                sendText: async () => {
                  throw new Error("unexpected core send");
                },
              },
      } satisfies ChannelPlugin);
      await replaceSessionEntry(scope, sessionEntry);
      const input = await persistUserTurnTranscript({
        ...scope,
        sessionEntry,
        logicalTurnId: sourceTurnId,
        input: {
          text: request.body,
          timestamp: 1,
          transport: { channel: "discord", messageId: request.messageId },
        },
      });
      if (!input?.admission) {
        throw new Error("missing real user admission");
      }
      const commitTurn = createCommitTurn();
      const lease = createTurnLease(createTurnEngine(commitTurn));
      const warn = vi.fn();
      await drainPendingContextEngineTurnsBeforeRun({ admission: input.admission, lease, warn });
      const source = {
        currentChannelProvider: "discord",
        currentChannelId: "12345",
        currentMessagingTarget: "12345",
        currentChatType: "channel" as const,
        currentMessageId: request.messageId,
        currentSourceTurnId: sourceTurnId,
      };
      const capability = mintMessageActionTurnCapability({
        agentId: "main",
        sessionKey,
        runId,
        requesterAccountId: "default",
        toolContext: source,
      });
      try {
        await run({
          scope,
          workspaceDir: state.workspaceDir,
          handleAction,
          sendDiscord,
          tool: createMessageTool({
            config,
            ...buildEmbeddedAttemptToolRunContext({
              messageToolFinalByDefault: options.finalByDefault,
            }),
            ...source,
            agentId: "main",
            agentSessionKey: sessionKey,
            runSessionKey: sessionKey,
            sessionId,
            runId,
            agentAccountId: "default",
            messageActionTurnCapability: capability,
            sourceReplyDeliveryMode: mode,
          }),
          capture: async () => {
            const events = await loadTranscriptEvents(scope);
            const terminalId = readTranscriptEventId(events.at(-1));
            const terminal =
              terminalId &&
              (await readActiveTranscriptEntryAnchorAsync({ ...scope, entryId: terminalId }));
            if (!terminal) {
              throw new Error("missing persisted terminal anchor");
            }
            await finalizeAcceptedContextEngineTurn({
              config,
              lease,
              warn,
              facts: {
                boundary: { admission: input.admission, terminal },
                sessionIdUsed: sessionId,
                sessionKey,
                promptError: false,
                aborted: false,
                yieldAborted: false,
              },
            });
            expect(warn).not.toHaveBeenCalled();
            return commitTurn;
          },
        });
      } finally {
        revokeMessageActionTurnCapability(capability);
      }
    },
  );
}

it.each(["automatic", "message_tool_only"] as const)(
  "persists and captures a local final source answer once in %s mode",
  async (mode) => {
    await withLocalSource(mode, async ({ tool, scope, handleAction, capture }) => {
      for (let replay = 0; replay < 2; replay++) {
        const result = await tool.execute("send-60", {
          action: "send",
          message: "60",
          final: true,
        });
        expect(result.details).toMatchObject({
          messageDelivery: {
            status: "settled",
            partialDelivery: false,
            sourceReplyDelivered: true,
          },
        });
      }
      expect(handleAction).toHaveBeenCalledTimes(2);
      const content = [{ type: "text", text: "60" }];
      expect(await assistantMessages(scope)).toMatchObject([
        {
          content,
          openclawDeliveryMirror: {
            kind: "message-tool-source-reply",
            final: true,
            sourceTurnId,
            toolCallId: "send-60",
          },
        },
      ]);
      const commitTurn = await capture();
      expect(commitTurn).toHaveBeenCalledOnce();
      expect(commitTurn.mock.calls[0]?.[0].messages).toMatchObject([
        { role: "user", content: request.body },
        { role: "assistant", content, openclawDeliveryMirror: { final: true } },
      ]);
      expect(
        await readRecentUserAssistantTurnsForSession({
          ...scope,
          includeMessageToolSourceReplies: true,
        }),
      ).toMatchObject([
        { role: "user", text: request.body, messageId: request.messageId },
        { role: "assistant", text: "60", isCompletedAnswer: true },
      ]);
      await expectPendingHistory(scope, false);
    });
  },
);

it.each([
  { complete: true },
  { final: true, complete: true },
  { final: true, finalByDefault: false, preparedText: "prepared 60", complete: true },
  { final: false, complete: false },
  { finalByDefault: false, complete: false },
])(
  "records a prepared Discord send ($final/$finalByDefault) as complete=$complete",
  async ({ final, finalByDefault, preparedText, complete }) => {
    await withLocalSource(
      "automatic",
      async ({ tool, scope, handleAction, sendDiscord, capture }) => {
        const text = preparedText ?? "60";
        const result = await tool.execute("send-60", {
          action: "send",
          message: "60",
          ...(final === undefined ? {} : { final }),
        });
        expect(result.details).toMatchObject({ via: "direct", deliveryStatus: "sent" });
        expect(sendDiscord).toHaveBeenCalledOnce();
        expect(sendDiscord.mock.lastCall?.slice(0, 2)).toEqual(["channel:12345", text]);
        expect(handleAction).not.toHaveBeenCalled();
        const content = [{ type: "text", text }];
        expect(await assistantMessages(scope)).toMatchObject([
          {
            content,
            openclawDeliveryMirror: { final: complete, sourceTurnId, toolCallId: "send-60" },
          },
        ]);
        if (complete) {
          const committed = await capture();
          expect(committed.mock.calls[0]?.[0].messages).toContainEqual(
            expect.objectContaining({ role: "assistant", content }),
          );
        } else {
          expect(result.details).not.toMatchObject({
            messageDelivery: { sourceReplyDelivered: true },
          });
        }
        await expectPendingHistory(scope, !complete);
      },
      { prepared: true, finalByDefault, preparedText },
    );
  },
);

it("uses only progress still visible on this input and route for the automatic final", async () => {
  const operation = createReplyOperation({ sessionKey, sessionId, resetTriggered: false });
  operation.attachBackend({ kind: "embedded", runId, cancel() {} });
  onTestFinished(() => operation.complete());
  const observedOperation = { ...operation };
  const channel = "discord",
    channelId = "12345",
    target = "channel:12345";
  const requested = "Before the hook.",
    delivered = "Checks passed.",
    edited = "Now running.";
  const transport = { prepared: true, preparedText: delivered };
  await withLocalSource(
    "automatic",
    async ({ tool, sendDiscord, handleAction }) => {
      const { ctx } = createTestContext();
      const native = createTelemetry();
      ctx.consumeToolSendReceipt = (id) => consumeEmbeddedToolReceipt(ctx, id);
      async function invoke(toolCallId: string, params: Record<string, unknown>) {
        const args = { channel, target, ...params };
        const call = { toolName: "message", toolCallId };
        await handleToolExecutionStart(ctx, { type: "tool_execution_start", ...call, args });
        const result = await tool.execute(toolCallId, args);
        const pending = extractMessagingToolSend("message", args);
        const facts = { toolName: "message", args, result };
        const delivery = readEmbeddedMessageDeliveryFact(
          readToolResultDetails(result)?.messageDelivery,
        );
        recordTelemetry({
          ...facts,
          telemetry: native,
          messagingDelivered: delivery
            ? delivery.status === "settled"
            : isDeliveredMessagingToolResult(facts),
          messagingTarget: pending ? extractMessagingToolSendResult(pending, result) : undefined,
        });
        recordEmbeddedToolReceipt(ctx, toolCallId, result.details, true);
        await endTool(ctx, { ...call, result: { details: {} } });
      }
      async function finish(
        answer: string,
        mode: SourceReplyDeliveryMode = "automatic",
        confirm = true,
        pending = false,
      ) {
        const { messagingToolSentTexts, messagingToolSentTargets } = ctx.state;
        const resolved = await resolveTerminal({
          assistant: textAssistant(answer),
          attemptOverrides: { messagingToolSentTexts, messagingToolSentTargets },
          finalAssistantVisibleText: answer,
          payloadsWithToolMedia: [{ text: answer }],
          sourceReplyDeliveryState: pending ? "pending" : "missing",
          runParams: {
            confirmSourceProgress: confirm || undefined,
            replyOperation: observedOperation,
            sourceReplyDeliveryMode: mode,
          },
        });
        expectComplete(resolved);
        return resolved.result;
      }
      async function expectVisible(text: string, visible: boolean, originatingTo = target) {
        const result = await finish(text);
        expect(result.sourceReplyDeliveryState).toBe(visible ? "delivered" : "missing");
        for (const { messagingToolSentTargets, messagingToolSentTexts: sentTexts } of [
          result,
          visibleMessagingToolEvidence(
            native.messagingToolSentTargets,
            native.messagingToolSentTexts,
          ),
        ]) {
          if (transport.preparedText !== edited) {
            expect(JSON.stringify({ messagingToolSentTargets, sentTexts })).not.toContain(edited);
          }
          const remaining = filterMessagingToolReplyPayload({
            payload: { text },
            messageProvider: channel,
            originatingTo,
            messagingToolSentTargets,
            sentTexts,
          });
          expect(remaining).toEqual(visible && originatingTo === target ? [] : [{ text }]);
        }
        return result;
      }
      async function mutate(
        action: "edit" | "delete",
        messageId: string,
        text?: string,
        physicalChannel = channelId,
      ) {
        handleAction.mockResolvedValueOnce(
          Object.assign(jsonResult({ ok: true }), {
            [Symbol.for("openclaw.messageAction.appliedMutation")]: {
              channelId: physicalChannel,
              messageId,
              text,
            },
          }),
        );
        await invoke(action + messageId, { action, messageId, message: text });
      }
      async function send(id: string, message: string) {
        sendDiscord.mockResolvedValueOnce({ channelId, messageId: id });
        await invoke(id, { action: "send", final: false, message });
        expect(sendDiscord.mock.lastCall?.slice(0, 2)).toEqual([target, transport.preparedText]);
      }
      await send("first", requested);
      expect(operation.sourceReplyDelivered).toBe(false);
      const result = await expectVisible(requested, false);
      expect(JSON.stringify(result)).not.toContain(delivered);
      expect(
        JSON.stringify(buildDeliveryResult({ result, meta: result.meta, payloads: [] })),
      ).not.toContain(delivered);
      await expectVisible(delivered + "\n", true);
      await expectVisible(delivered.toLowerCase(), false);
      await expectVisible(delivered, true, "channel:67890");
      for (const [mode, confirm, pending, expected] of [
        ["message_tool_only", true, false, "missing"],
        ["automatic", false, false, "missing"],
        ["automatic", true, true, "pending"],
      ] as const) {
        expect((await finish(delivered, mode, confirm, pending)).sourceReplyDeliveryState).toBe(
          expected,
        );
      }
      await send("second", delivered);
      await mutate("edit", "first", edited);
      await expectVisible(edited, true);
      await expectVisible(delivered, true);
      await mutate("delete", "second");
      await expectVisible(delivered, false);
      await mutate("edit", "first", edited);
      await expectVisible(edited, true);
      expect(JSON.stringify(native)).not.toContain(edited);
      await mutate("edit", "first", delivered);
      await expectVisible(edited, false);
      await mutate("edit", "first", edited);
      await mutate("delete", "first", undefined, "67890");
      await expectVisible(edited, true);
      handleAction.mockResolvedValueOnce(jsonResult({ ok: false, error: "not_found" }));
      await invoke("not-found", { action: "edit", messageId: "first", message: delivered });
      handleAction.mockRejectedValueOnce(new Error("write rejected"));
      await expect(invoke("rejected", { action: "delete", messageId: "first" })).rejects.toThrow(
        "write rejected",
      );
      await invoke("preview", { action: "delete", messageId: "first", dryRun: true });
      await expectVisible(edited, true);
      await mutate("delete", "first");
      await expectVisible(edited, false);
      transport.preparedText = edited;
      await send("new", edited);
      await expectVisible(edited, true);
      operation.markSteeredInputAccepted({ inboundAudio: false });
      expect((await finish(edited)).sourceReplyDeliveryState).toBe("missing");
    },
    transport,
  );
});

it.each([
  ["card", { message: "Draft" }, "Draft"],
  ["card", { media: "https://example.test/report.pdf", filename: "Card.pdf" }, ""],
  [
    "media",
    { media: "https://example.test/report.pdf", filename: "folder/Review.pdf" },
    "Review.pdf",
  ],
  ["text", { media: "https://example.test/report.pdf" }, ""],
] as const)(
  "shows only confirmed Discord content for a %s receipt: %j",
  async (kind, args, body) => {
    await withLocalSource(
      "automatic",
      async ({ tool, scope, sendDiscord }) => {
        const sent = { channelId: "99999", messageId: "sent" };
        const receipt = createMessageReceiptFromOutboundResults({
          results: [{ channel: "discord", ...sent }],
          kind,
        });
        const result = { ...sent, receipt };
        sendDiscord.mockResolvedValueOnce(result);
        await tool.execute("post", { action: "send", target: sent.channelId, ...args });
        expect(sendDiscord).toHaveBeenCalledOnce();
        const heading = "**To another chat · Discord**";
        expect(await assistantMessages(scope)).toMatchObject([
          { content: [{ text: body ? heading + "\n\n" + body : heading }] },
        ]);
      },
      { prepared: true, coreMedia: kind === "text" },
    );
  },
);

it("shows the uploaded filename from a Discord component card, not the source name", async () => {
  await withLocalSource(
    "automatic",
    async ({ scope, tool, sendDiscord, workspaceDir }) => {
      const { sendDiscordComponentMessage } = await loadBundledPluginFacade<{
        sendDiscordComponentMessage: (
          to: string,
          spec: unknown,
          options: unknown,
        ) => Promise<{ messageId: string; channelId: string }>;
      }>({ pluginId: "discord", artifactBasename: "runtime-api.ts" });
      const media = path.join(workspaceDir, "source.pdf");
      await fs.writeFile(media, "%PDF-1.7");
      const post = vi.fn(async () => ({ id: "sent", channel_id: "99999" }));
      sendDiscord.mockImplementationOnce((to, _text, options) =>
        sendDiscordComponentMessage(
          to,
          { container: {}, blocks: [{ type: "file", file: "attachment://report.pdf" }] },
          {
            ...(options as object),
            token: "test",
            rest: { get: async () => ({ type: 0 }), post },
            mediaLocalRoots: [workspaceDir],
          },
        ),
      );
      await tool.execute("post", { action: "send", target: "99999", media });
      expect(post).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.objectContaining({
            files: [expect.objectContaining({ name: "report.pdf" })],
          }),
        }),
      );
      expect(await assistantMessages(scope)).toMatchObject([
        { content: [{ text: "**To another chat · Discord**\n\nreport.pdf" }] },
      ]);
    },
    { prepared: true, coreMedia: true },
  );
});

it("keeps explicit Discord card text when a hook rewrites the message", async () => {
  await withLocalSource(
    "automatic",
    async ({ tool, scope }) => {
      const registry = getActivePluginRegistry()!;
      const inputs: string[] = [];
      addTestHook({
        registry,
        pluginId: "discord",
        hookName: "message_sending",
        handler: ({ content }: { content: string }) => {
          inputs.push(content);
          return { content: "Reviewed" };
        },
      });
      initializeGlobalHookRunner(registry);
      onTestFinished(resetGlobalHookRunner);
      const posts: unknown[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
        if (init?.method === "POST") {
          if (typeof init.body !== "string") {
            throw new Error("Expected a JSON card request");
          }
          posts.push(JSON.parse(init.body));
          return Response.json({ id: "sent", channel_id: "99999" });
        }
        return Response.json({ id: "99999", type: 0 });
      });
      await tool.execute("post", {
        action: "send",
        target: "99999",
        message: "Draft",
        components: { text: "Choose" },
      });
      expect.soft(inputs).toEqual(["Draft"]);
      expect.soft(posts).toMatchObject([{ components: [{ components: [{ content: "Choose" }] }] }]);
      expect(await assistantMessages(scope)).toMatchObject([
        { content: [{ text: "**To another chat · Discord**\n\nChoose" }] },
      ]);
    },
    { prepared: true, realDiscord: true },
  );
});

it("keeps uploaded filenames across a multipart Discord component card send", async () => {
  await withLocalSource(
    "automatic",
    async ({ scope, tool, workspaceDir }) => {
      const sourcePdf = path.join(workspaceDir, "source.pdf");
      const secondPng = path.join(workspaceDir, "second.png");
      await fs.writeFile(sourcePdf, "%PDF-1.7");
      await fs.writeFile(secondPng, createNoisyPngBuffer(8, 8));
      const uploadedNames: string[] = [];
      let nextId = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if ((init?.method ?? "GET").toUpperCase() === "GET") {
          return Response.json({ id: "99999", type: 0 });
        }
        expect(url).toContain("/channels/99999/messages");
        expect(init?.body).toBeInstanceOf(FormData);
        const form = init?.body as FormData;
        for (const value of form.values()) {
          if (value instanceof File) {
            uploadedNames.push(value.name);
          }
        }
        nextId += 1;
        return Response.json({ id: `sent-${nextId}`, channel_id: "99999" });
      });
      await tool.execute("post", {
        action: "send",
        target: "99999",
        components: { container: {}, blocks: [{ type: "file", file: "attachment://report.pdf" }] },
        mediaUrls: [sourcePdf, secondPng],
      });
      expect(uploadedNames).toEqual(["report.pdf", "second.png"]);
      expect(await assistantMessages(scope)).toMatchObject([
        { content: [{ text: "**To another chat · Discord**\n\nreport.pdf, second.png" }] },
      ]);
    },
    { prepared: true, realDiscord: true },
  );
});

const chartMarkdown = "![chart](https://example.test/chart.png)";
it.each([
  ["12345", "Update " + chartMarkdown],
  ["12345", chartMarkdown],
  ["99999", "Update " + chartMarkdown],
])("saves a plugin image send to %s: %s", async (target, message) => {
  await withLocalSource(
    "automatic",
    async ({ scope, tool, handleAction, sendDiscord }) => {
      handleAction.mockImplementationOnce(async () => {
        const result = await sendDurableMessageBatch({
          cfg: { session: { store: scope.storePath } },
          channel: "discord",
          to: target,
          payloads: [{ text: message }],
          durability: "required",
        });
        expect(result.status).toBe("sent");
        return jsonResult({ ok: true, messageId: "sent", channelId: target });
      });
      await tool.execute("image", { action: "send", target, message, final: true });
      expect(sendDiscord.mock.lastCall?.[2]).toMatchObject({
        mediaUrl: "https://example.test/chart.png",
      });
      const text =
        target === "12345" ? message : "**To another chat · Discord**\n\nUpdate\nchart.png";
      expect(await assistantMessages(scope)).toMatchObject([{ content: [{ text }] }]);
    },
    { coreMedia: true },
  );
});

it("does not persist a failed prepared send or complete its source", async () => {
  await withLocalSource(
    "automatic",
    async ({ tool, scope, sendDiscord }) => {
      sendDiscord.mockRejectedValue(new Error("transport unavailable"));
      await expect(tool.execute("failed", { action: "send", message: "60" })).rejects.toThrow(
        "transport unavailable",
      );
      expect(sendDiscord).toHaveBeenCalledOnce();
      expect(await assistantMessages(scope)).toEqual([]);
      await expectPendingHistory(scope, true);
    },
    { prepared: true },
  );
});

it.each([
  {
    name: "progress",
    args: { final: false },
    receipt: { ok: true, messageId: "progress", channelId: "12345" },
    stored: 1,
  },
  {
    name: "dry run",
    args: { dryRun: true },
    receipt: { ok: true, messageId: "unused" },
    stored: 0,
  },
  { name: "failed send", receipt: { ok: false, messageId: "attempt" }, stored: 0 },
  {
    name: "partial send",
    receipt: { ok: false, sentBeforeError: true, messageId: "part" },
    stored: 0,
  },
  { name: "suppressed send", receipt: { status: "suppressed" }, stored: 0 },
  {
    name: "different recipient",
    receipt: { ok: true, messageId: "elsewhere", channelId: "99999" },
    stored: 1,
  },
])("does not complete the stored source turn for $name", async ({ args, receipt, stored }) => {
  await withLocalSource("automatic", async ({ tool, scope, handleAction }) => {
    handleAction.mockResolvedValue(jsonResult(receipt));
    await tool.execute("not-final", { action: "send", message: "60", final: true, ...args });
    const progress = {
      openclawDeliveryMirror: {
        kind: "message-tool-source-reply",
        final: false,
        toolCallId: "not-final",
      },
    };
    expect(await assistantMessages(scope)).toMatchObject(stored ? [progress] : []);
    await expectPendingHistory(scope, true);
  });
});

it("awaits the session owner's receipt append and follows the latest parent", async () => {
  await withLocalSource("automatic", async ({ tool, scope, handleAction }) => {
    handleAction.mockResolvedValue(jsonResult({ ok: true, messageId: "sent", channelId: "99999" }));
    const writer = await SessionManager.openAsync(scope);
    const append = vi.spyOn(SessionManager.prototype, "appendMessageAsync");
    let committed: string | undefined;
    let parent: string | undefined;
    append.mockImplementationOnce(async function (this: SessionManager, message, options) {
      append.mockRestore();
      parent = await writer.appendMessageAsync(textAssistant("Progress"));
      committed = await this.appendMessageAsync(message, options);
      return committed;
    });
    await tool.execute("note", { action: "send", target: "99999", message: "sent" });
    expect(committed).toBeTruthy();
    const reopened = await SessionManager.openAsync(scope);
    expect(reopened.getEntry(committed!)).toMatchObject({
      parentId: parent,
      message: { role: "assistant" },
    });
  });
});

it("saves a private receipt with a large pending background result", async () => {
  await withLocalSource("automatic", async ({ tool, scope, handleAction }) => {
    const writer = await SessionManager.openAsync(scope);
    const pending = {
      ...textAssistant("x".repeat(65 * 1024)),
      provider: "openclaw",
      model: "automation-result",
      excludeFromContext: true,
      openclawModelPlacement: "pending",
    };
    await writer.appendMessageAsync(pending);
    handleAction.mockResolvedValue(jsonResult({ ok: true, messageId: "sent", channelId: "99999" }));
    await tool.execute("note", { action: "send", target: "99999", message: "sent" });
    const rows = await assistantMessages(scope);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({
      content: [{ text: "**To another chat · Discord**\n\nsent" }],
    });
  });
});

it("keeps the send result when the private row write fails", async () => {
  await withLocalSource("automatic", async ({ tool, scope, handleAction }) => {
    const receipt = { ok: true, messageId: "sent", channelId: "99999" };
    handleAction.mockResolvedValue(jsonResult(receipt));
    const warning = vi.spyOn(logger, "logWarn").mockImplementation(() => {});
    vi.spyOn(SessionManager.prototype, "appendMessageAsync").mockRejectedValueOnce(
      new Error("Private note for Ivan at 99999"),
    );
    const result = await tool.execute("note", { action: "send", target: "99999", message: "sent" });
    expect(result.details).toMatchObject(receipt);
    expect(handleAction).toHaveBeenCalledOnce();
    expect(await assistantMessages(scope)).toEqual([]);
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      "[message] Sent, but could not save the private transcript row.",
    );
  });
});

it.each([
  ["native", "Ivan id:456", "Ivan"],
  ["native-doc", "Ivan id:456", "Ivan"],
  ["remote-doc", "Ivan id:456", "Ivan"],
  ["unnamed-doc", "Ivan id:456", "Ivan"],
  ["voice-fallback", "Ivan id:456", "Ivan"],
  ["no-reply", "Ivan id:456", "Ivan"],
  ["album", "Ivan id:456", "Ivan"],
  ["unknown", "Ivan id:456", "Ivan"],
  ["webchat", "Ivan (@ivan) id:456", "Ivan"],
  ["titled", "Ivan id:456", "Ivan"],
  ["telegram", "Ivan id:456", "another chat"],
  ["completion", "Ivan id:456", "Ivan"],
  ["whitespace", "Ivan \n  Lee id:456", "Ivan Lee"],
  [
    "markdown",
    "*Ivan* [x](https://example.com)",
    String.raw`\*Ivan\* &#91;x\]&#40;https\:\/\/example\.com\)`,
  ],
] as const)("records a private Telegram send from %s", async (origin, name, recipient) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const storePath = path.join(state.agentDir(), "openclaw-agent.sqlite");
    const native = origin === "native";
    const nativeDoc = origin === "native-doc";
    const remote = origin === "remote-doc" || origin === "unnamed-doc";
    const voice = origin === "voice-fallback";
    const nativeMedia = nativeDoc || remote || voice;
    const noReply = origin === "no-reply";
    const album = origin === "album";
    let posted = "";
    const telegram = { enabled: true, apiRoot: "http://127.0.0.1:1", botToken: "123:test" };
    if (native || nativeMedia || album) {
      const api = await startJsonLoopback((body, res) => {
        posted = body;
        if (voice && !res.req.url?.endsWith("/sendMessage")) {
          const reason = res.req.url?.endsWith("/sendVoice")
            ? "VOICE_MESSAGES_FORBIDDEN"
            : "DOCUMENT_INVALID";
          return replyJson(
            res,
            { ok: false, error_code: 400, description: "Bad Request: " + reason },
            400,
          );
        }
        const first = {
          message_id: 1,
          chat: { id: 456 },
          ...(remote
            ? {
                document: {
                  file_id: "doc",
                  file_name: origin === "remote-doc" ? "report.pdf" : undefined,
                },
              }
            : {}),
        };
        replyJson(res, { ok: true, result: album ? [first, { ...first, message_id: 2 }] : first });
      });
      onTestFinished(api.close);
      telegram.apiRoot = api.url;
    }
    const cfg: OpenClawConfig = {
      agents: { defaults: { workspace: state.workspaceDir } },
      session: { store: storePath, dmScope: "main" },
      channels: { telegram },
    };
    setRuntimeConfigSnapshot(cfg);
    stubMessageSecrets();
    const key = "agent:main:main";
    const scope = { agentId: "main", sessionKey: key, storePath, sessionId };
    const channel = "telegram";
    const accountId = "default";
    const label = origin === "titled" ? "Release reviewer" : undefined;
    const seed = async (to: string, contact: string) =>
      replaceSessionEntry(scope, {
        sessionId,
        label,
        updatedAt: Date.now(),
        chatType: "direct",
        delivery: {
          kind: "external",
          context: { channel, accountId, to },
          route: { channel, accountId, target: { to } },
          origin: {
            provider: channel,
            accountId,
            chatType: "direct",
            from: to,
            to,
            label: contact,
          },
        },
      });
    await seed("telegram:456", name);
    if (origin === "telegram") {
      await seed("telegram:123", "Anna id:123");
    }
    const target = { ...scope, sessionEntry: loadSessionEntry(scope)! };
    const privateTurn = origin === "completion";
    const run = privateTurn ? "announce:worker" : "send-run";
    const child = {
      kind: "inter_session" as const,
      sourceTool: "subagent_announce",
      sourceSessionKey: "agent:main:subagent:worker",
    };
    const inputProvenance = privateTurn ? child : undefined;
    if (privateTurn) {
      const manager = await SessionManager.openAsync(target, state.workspaceDir);
      const input = { display: false, provenance: child, idempotencyKey: run + ":user" };
      const content = "Private result";
      await manager.appendMessageAsync({ role: "user", content, timestamp: 1, ...input });
    }
    const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
      pluginId: channel,
      artifactBasename: "channel-plugin-api.ts",
    });
    registerMessageChannel({
      ...telegramPlugin,
      outbound: {
        ...(album || nativeMedia ? telegramPlugin.outbound : {}),
        deliveryMode: "direct",
      },
      actions: {
        describeMessageTool: () => ({ actions: ["send"] }),
        prepareSendPayload: album ? async ({ payload }) => payload : undefined,
        handleAction:
          native || nativeMedia
            ? telegramPlugin.actions!.handleAction
            : async () => jsonResult({ ok: true, chatId: "456", messageId: "sent" }),
      },
    });
    const tool = createMessageTool({
      config: cfg,
      agentId: "main",
      agentSessionKey: key,
      runSessionKey: key,
      sessionId,
      runId: run,
      inputProvenance,
      currentChannelProvider: origin === "telegram" ? "telegram" : "webchat",
      currentChannelId: origin === "telegram" ? "123" : undefined,
    });
    const live: unknown[] = [];
    const eventRunIds: (string | undefined)[] = [];
    onTestFinished(
      onSessionTranscriptUpdate(({ target: owner, message, runId: eventRunId }) => {
        if (owner.sessionKey === key && message) {
          eventRunIds.push(eventRunId);
          live.push(message);
        }
      }),
    );
    const media = "https://example.test/reports/report.pdf?download=1";
    if (native) {
      const registry = getActivePluginRegistry()!;
      addTestHook({
        registry,
        pluginId: channel,
        hookName: "message_sending",
        handler: () => ({ content: "Approved" }),
      });
      initializeGlobalHookRunner(registry);
      onTestFinished(resetGlobalHookRunner);
    }
    if (origin === "unknown") {
      const runAction = actions.runMessageAction;
      vi.spyOn(actions, "runMessageAction").mockImplementationOnce(async (params) => ({
        ...(await runAction(params)),
        deliveredPayloads: undefined,
      }));
    }
    const photos = ["first.png", "second.png"];
    const mediaUrls = photos.map((photo) => path.join(state.workspaceDir, photo));
    const sourcePdf = path.join(state.workspaceDir, "source.pdf");
    if (album) {
      await Promise.all(mediaUrls.map((file) => fs.writeFile(file, createNoisyPngBuffer(16, 16))));
    }
    if (nativeDoc) {
      await fs.writeFile(sourcePdf, "%PDF-1.7");
    }
    if (voice) {
      vi.spyOn(webMedia, "loadWebMedia").mockResolvedValueOnce({
        buffer: Buffer.from("OggS\0\x02voice-note"),
        fileName: "note.ogg",
        contentType: "audio/ogg",
        kind: "audio",
      });
    }
    if (remote) {
      vi.spyOn(webMedia, "loadWebMedia").mockResolvedValueOnce({
        buffer: Buffer.from("%PDF-1.7"),
        contentType: "application/pdf",
        kind: "document",
      });
    }
    const args = voice
      ? { media: "https://example.test/note.ogg", asVoice: true, message: "Spoken answer" }
      : remote
        ? { media: "https://example.test/source.pdf", message: "Report" }
        : album
          ? { mediaUrls }
          : nativeDoc
            ? { media: sourcePdf, filename: "report.pdf" }
            : privateTurn
              ? { media }
              : { message: noReply ? "Ticket ready\nNO_REPLY" : native ? "Draft" : "Private note" };
    const result = await tool.execute("note", { action: "send", channel, target: "456", ...args });
    const history = (await readSessionHistorySnapshotAsync({ target })).history.messages;
    if (native) {
      expect(JSON.parse(posted)).toMatchObject({ text: "Approved" });
    }
    if (album || nativeDoc) {
      expect([...posted.matchAll(/filename="?([\w.-]+)"?\r?\n/g)].map((match) => match[1])).toEqual(
        album ? photos : ["source.pdf"],
      );
    }
    if (voice) {
      expect(result.details).toMatchObject({ mediaDelivered: 0 });
      expect(JSON.parse(posted)).toMatchObject({ text: "Spoken answer" });
    }
    if (remote) {
      expect(posted).toContain("%PDF-1.7");
    }
    const body = voice
      ? "Spoken answer"
      : remote
        ? origin === "remote-doc"
          ? "Report\nreport.pdf"
          : "Report"
        : album
          ? photos.join(", ")
          : nativeDoc
            ? "source.pdf"
            : noReply
              ? "Ticket ready\nNO_REPLY"
              : privateTurn
                ? "report.pdf"
                : native
                  ? "Approved"
                  : "Private note";
    const heading = `**To ${recipient} · Telegram**`;
    const text = origin === "unknown" ? heading : `${heading}\n\n${body}`;
    for (const rows of [live, history]) {
      expect(rows).toMatchObject([
        {
          role: "assistant",
          content: [{ text }],
          provenance: { kind: "internal_system", sourceTool: "message" },
        },
      ]);
      expect(rows[0]).toHaveProperty("openclawDeliveryMirror", {
        kind: "message-tool-source-reply",
        final: false,
        toolCallId: "note",
      });
    }
    if (label) {
      expect(await listConversations(scope)).toMatchObject([{ label }]);
    }
    const stored = await assistantMessages(target);
    expect(stored[0]).toHaveProperty("__openclaw.runId", run);
    expect(history[0]).not.toHaveProperty("__openclaw.runId");
    expect(eventRunIds).toEqual([undefined]);
    if (noReply) {
      expect(projectSessionDisplayMessage(stored[0])).toEqual({ role: "assistant", text });
    }
    expect(projectPublicSessionItems(stored)).toEqual([]);
    expect(projectTranscriptForModel(stored)).toEqual([]);
  });
});

const sentMediaDigestsKey = Symbol.for("openclaw.messageDelivery.sentMediaDigests");
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

function loadSentMedia(
  sendDiscord: ReturnType<typeof createDiscordSender>,
  maxBytes?: number,
  loaded?: (buffer: Buffer) => Promise<void>,
) {
  sendDiscord.mockImplementation(async (_target, _text, options) => {
    const { mediaUrl, ...access } = options as { mediaUrl: string } & NonNullable<
      Parameters<typeof buildOutboundMediaLoadOptions>[0]
    >;
    const media = await webMedia.loadWebMedia(
      mediaUrl,
      buildOutboundMediaLoadOptions({ ...access, maxBytes }),
    );
    await loaded?.(media.buffer);
    return { messageId: "answer-60", channelId: "12345" };
  });
}

it.each([
  { change: "rewritten", streaming: false, arrives: true },
  { change: "rewritten", streaming: true, arrives: true },
  { change: "unchanged", streaming: false, arrives: false },
  { change: "unchanged", streaming: true, arrives: false },
  { change: "optimized", streaming: false, arrives: false },
  { change: "deleted", streaming: false, arrives: false },
  { change: "resized", streaming: false, arrives: true },
  ...(process.platform === "win32" ? [] : [{ change: "piped", streaming: false, arrives: false }]),
])(
  "delivers a repeated $change file from the final answer: $arrives (streaming=$streaming)",
  async ({ change, streaming, arrives }) => {
    await withLocalSource(
      "automatic",
      async ({ tool, scope, workspaceDir, sendDiscord }) => {
        const image = change === "optimized";
        const file = path.join(workspaceDir, image ? "report.png" : "report.txt");
        const first = image ? createNoisyPngBuffer(256, 256) : Buffer.from("first version\n");
        await fs.mkdir(workspaceDir, { recursive: true });
        await fs.writeFile(file, first);
        const uploads: Buffer[] = [];
        loadSentMedia(sendDiscord, image ? 60_000 : undefined, async (buffer) => {
          uploads.push(buffer);
        });

        const text = "Here is the report.";
        const args = { action: "send", channel: "discord", target: "channel:12345" };
        const params = { ...args, message: text, media: file, final: false };
        const result = await tool.execute("send-file", params);
        expect(uploads).toHaveLength(1);
        expect(uploads[0]?.equals(first)).toBe(!image);

        const onBlockReply = vi.fn();
        const { emit, subscription } = createSubscribedSessionHarness({
          runId,
          currentChannelId: "12345",
          currentMessagingTarget: "12345",
          messageChannel: "discord",
          ...(streaming ? { onBlockReply, blockReplyBreak: "message_end" as const } : {}),
        });
        emitToolRun({
          emit,
          toolName: "message",
          toolCallId: "send-file",
          args: params,
          isError: false,
          result,
        });
        await vi.waitFor(() =>
          expect(subscription.getMessagingToolSentTargets()).toMatchObject([
            { mediaUrls: expect.arrayContaining([file]) },
          ]),
        );

        if (change === "rewritten") {
          await fs.writeFile(file, "third version\n");
        } else if (change === "resized") {
          await fs.writeFile(file, "a much longer version\n");
        } else if (change === "deleted" || change === "piped") {
          await fs.rm(file);
        }
        if (change === "piped") {
          execFileSync("mkfifo", [file]);
        }
        const finalText = change === "piped" ? "The report is done." : text;
        emitMessageStartAndEndForAssistantText({ emit, text: finalText });
        await subscription.waitForPendingEvents();
        expect(onBlockReply).not.toHaveBeenCalled();

        const { replyPayloads } = await buildReplyPayloads({
          payloads: [{ text: finalText, mediaUrls: [file] }],
          blockStreamingEnabled: streaming,
          blockReplyPipeline: null,
          replyToMode: "off",
          messageProvider: "discord",
          originatingTo: "channel:12345",
          messagingToolSentTexts: subscription.getMessagingToolSentTexts(),
          messagingToolSentMediaUrls: subscription.getMessagingToolSentMediaUrls(),
          messagingToolSentTargets: subscription.getMessagingToolSentTargets(),
        });
        expect(replyPayloads.flatMap((payload) => payload.mediaUrls ?? [])).toEqual(
          arrives ? [file] : [],
        );
        if (change === "piped") {
          expect(replyPayloads.map((payload) => payload.text)).toEqual([finalText]);
        }

        for (const saved of [
          JSON.stringify(result),
          JSON.stringify(structuredClone(result)),
          JSON.stringify(subscription.getMessagingToolSentTargets()),
          JSON.stringify(await loadTranscriptEvents(scope)),
        ]) {
          expect(saved).not.toContain(sha256(first));
        }
      },
      { prepared: true, coreMedia: true },
    );
  },
);

it("keeps the contents of two parallel sends of one path apart", async () => {
  await withLocalSource(
    "automatic",
    async ({ tool, workspaceDir, sendDiscord }) => {
      const file = path.join(workspaceDir, "report.txt");
      await fs.mkdir(workspaceDir, { recursive: true });
      await fs.writeFile(file, "first version\n");
      const firstLoaded = Promise.withResolvers<void>();
      const secondLoaded = Promise.withResolvers<void>();
      loadSentMedia(sendDiscord, undefined, async (buffer) => {
        if (buffer.toString() === "first version\n") {
          firstLoaded.resolve();
          await secondLoaded.promise;
        } else {
          secondLoaded.resolve();
        }
      });
      const send = (id: string) =>
        tool.execute(id, { action: "send", message: id, media: file, final: false });
      const first = send("first");
      await firstLoaded.promise;
      await fs.writeFile(file, "second version\n");
      const results = await Promise.all([first, send("second")]);
      const digests = results.map((result) => {
        const delivery = readToolResultDetails(result)?.messageDelivery as Record<
          symbol,
          ReadonlyMap<string, string> | undefined
        >;
        return delivery[sentMediaDigestsKey]?.get(file);
      });
      expect(digests[0]).toBeDefined();
      expect(digests[0]).not.toContain(sha256("second version\n"));
      expect(digests[1]).toBe(`15:${sha256("second version\n")}`);
    },
    { prepared: true, coreMedia: true },
  );
});

const textBlock = { blocks: [{ type: "text", text: "Block." }] };

it.each([
  { name: "one delivered file", sends: [["media"]], settled: true },
  { name: "two delivered files", sends: [["media"], ["media"]], settled: true },
  {
    name: "a refused file whose caption and block arrive",
    sends: [["text"]],
    block: true,
    settled: false,
  },
  { name: "a file the channel replaces with text", sends: [["text"]], settled: false },
  { name: "a file without a receipt", sends: [[]], settled: false },
  {
    name: "two files of which only the first arrives",
    sends: [["media", "media"], ["text"]],
    settled: false,
  },
  {
    name: "a file sent as a buffer that never arrives",
    sends: [["text"]],
    buffer: true,
    settled: false,
  },
] as { name: string; sends: string[][]; settled: boolean; block?: true; buffer?: true }[])(
  "settles the final answer after $name: $settled",
  async ({ sends, settled, block, buffer }) => {
    await withLocalSource(
      "automatic",
      async ({ tool, workspaceDir, sendDiscord }) => {
        await fs.mkdir(workspaceDir, { recursive: true });
        const files = sends.map((_, index) => path.join(workspaceDir, `report-${index}.txt`));
        await Promise.all(files.map((file) => fs.writeFile(file, `contents of ${file}\n`)));
        loadSentMedia(sendDiscord);
        const load = sendDiscord.getMockImplementation()!;
        const pending = [...sends];
        sendDiscord.mockImplementation(async (...args) => {
          const sent = await load(...args);
          const parts = pending
            .shift()!
            .map((kind, index) => ({ platformMessageId: `${kind}-${index}`, kind, index }));
          const platformMessageIds = parts.map((part) => part.platformMessageId);
          return parts.length
            ? { ...sent, receipt: { parts, platformMessageIds, sentAt: 1 } }
            : sent;
        });
        const params = {
          action: "send",
          channel: "discord",
          target: "channel:12345",
          message: "Caption.",
          final: false,
          ...(block ? { presentation: textBlock } : {}),
          ...(buffer
            ? { buffer: Buffer.from("contents\n").toString("base64"), filename: "report.txt" }
            : { mediaUrls: files }),
        };
        const result = await tool.execute("send-file", params);
        expect(pending).toEqual([]);
        const { emit, subscription } = createSubscribedSessionHarness({
          runId,
          currentChannelId: "12345",
          currentMessagingTarget: "12345",
          messageChannel: "discord",
        });
        emitToolRun({
          emit,
          toolName: "message",
          toolCallId: "send-file",
          args: params,
          isError: false,
          result,
        });
        await vi.waitFor(() => expect(subscription.getMessagingToolSentTargets()).toHaveLength(1));
        const messagingToolSentTargets = subscription.getMessagingToolSentTargets();

        const onDeliveredTerminalDuplicate = vi.fn();
        await buildReplyPayloads({
          payloads: [{ mediaUrls: files }],
          blockStreamingEnabled: false,
          blockReplyPipeline: null,
          replyToMode: "off",
          messageProvider: "discord",
          originatingTo: "channel:12345",
          messagingToolSentTexts: subscription.getMessagingToolSentTexts(),
          messagingToolSentMediaUrls: subscription.getMessagingToolSentMediaUrls(),
          messagingToolSentTargets,
          onDeliveredTerminalDuplicate,
        });
        expect(onDeliveredTerminalDuplicate).toHaveBeenCalledTimes(settled ? 1 : 0);
        expect(messagingToolSentTargets[0]?.allMediaDelivered ?? false).toBe(settled);
      },
      { prepared: true, coreMedia: true },
    );
  },
);
