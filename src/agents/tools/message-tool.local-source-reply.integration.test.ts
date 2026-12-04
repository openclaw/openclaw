// Prepared sends use the shipped Discord adapters with only network I/O substituted.
// Plugin-action fallbacks and the capture consumer are synthetic; source matching,
// transcript writes, accepted-turn publication and history reconciliation are real.
import path from "node:path";
import { afterEach, expect, it, onTestFinished, vi, type Mock } from "vitest";
import type { SourceReplyDeliveryMode } from "../../auto-reply/get-reply-options.types.js";
import { filterMessagingToolReplyPayload } from "../../auto-reply/reply/reply-payloads-dedupe.js";
import type { FinalizedMsgContext } from "../../auto-reply/templating.js";
import { mergeSessionTranscriptContext } from "../../channels/inbound-event/session-transcript-context.runtime.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import {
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
import {
  mintMessageActionTurnCapability,
  revokeMessageActionTurnCapability,
} from "../../gateway/message-action-turn-capability.js";
import { resetPluginRuntimeStateForTest } from "../../plugins/runtime.js";
import { createReplyOperation } from "../../sessions/session-controller.js";
import { persistUserTurnTranscript } from "../../sessions/user-turn-transcript.persistence.js";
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
import { buildEmbeddedRunBlockedResult } from "../embedded-agent-runner/run/blocked-run-result.js";
import {
  expectComplete,
  resolveTerminal,
  textAssistant,
} from "../embedded-agent-runner/run/terminal-resolution.test-support.js";
import {
  consumeEmbeddedToolReceipt,
  recordEmbeddedToolReceipt,
} from "../embedded-agent-runner/tool-send-receipts.js";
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
    handleAction: Mock<() => Promise<ReturnType<typeof jsonResult>>>;
    sendDiscord: ReturnType<typeof createDiscordSender>;
    capture: () => Promise<ReturnType<typeof createCommitTurn>>;
  }) => Promise<void>,
  options: { prepared?: boolean; finalByDefault?: boolean; preparedText?: string } = {},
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
        channels: { discord: { enabled: true } },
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
        outbound: options.prepared
          ? {
              ...discordPlugin.outbound,
              deliveryMode: "direct",
              sendPayload: (ctx) => sendPayload({ ...ctx, deps: { sendDiscord } }),
              sendText: (ctx) => sendText({ ...ctx, deps: { sendDiscord } }),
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
      await expectVisible(delivered, true); // The independent second post still says this.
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
      expect(
        buildEmbeddedRunBlockedResult({
          text: "Context overflow",
          errorKind: "context_overflow",
          errorMessage: "prompt too large",
          durationMs: 1,
          agentMeta: { sessionId, provider: "test", model: "test" },
          attempt: {
            terminal: { kind: "ok" },
            messagingToolSentTargets: ctx.state.messagingToolSentTargets,
            messagingToolSentTexts: ctx.state.messagingToolSentTexts,
            messagingToolSentMediaUrls: ctx.state.messagingToolSentMediaUrls,
          },
          replayInvalid: false,
        }),
      ).toMatchObject({
        didSendViaMessagingTool: false,
        messagingToolSentTargets: [],
        messagingToolSentTexts: [],
      });
      transport.preparedText = edited;
      await send("new", edited);
      await expectVisible(edited, true);
      operation.markSteeredInputAccepted({ inboundAudio: false });
      expect((await finish(edited)).sourceReplyDeliveryState).toBe("missing");
    },
    transport,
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
    stored: 0,
  },
])("does not complete the stored source turn for $name", async ({ args, receipt, stored }) => {
  await withLocalSource("automatic", async ({ tool, scope, handleAction }) => {
    handleAction.mockResolvedValue(jsonResult(receipt));
    await tool.execute("not-final", { action: "send", message: "60", final: true, ...args });
    const progress = { openclawDeliveryMirror: { final: false } };
    expect(await assistantMessages(scope)).toMatchObject(stored ? [progress] : []);
    await expectPendingHistory(scope, true);
  });
});
