// Prepared sends use the shipped Discord adapters with only network I/O substituted.
// Plugin-action fallbacks and the capture consumer are synthetic; source matching,
// transcript writes, accepted-turn publication and history reconciliation are real.
import path from "node:path";
import { afterEach, expect, it, vi, type Mock } from "vitest";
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

function historyContext(): FinalizedMsgContext {
  return {
    Body: 'reply only "61"',
    CommandAuthorized: false,
    SessionTranscriptContext: { historyLimit: 10, historyKind: "recent" },
    InboundHistory: [request],
  };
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
    scope: { agentId: string; sessionKey: string; sessionId: string; storePath: string };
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
          ...(options.prepared
            ? {
                prepareSendPayload:
                  options.preparedText === undefined
                    ? prepareSendPayload
                    : async (ctx) => ({
                        ...(await prepareSendPayload(ctx)),
                        text: options.preparedText,
                      }),
              }
            : {}),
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
      const messages = (await loadTranscriptEvents(scope)).map(readTranscriptEventMessage);
      const answers = messages.filter((message) => message?.role === "assistant");
      expect(answers).toHaveLength(1);
      expect(answers[0]).toMatchObject({
        content: [{ type: "text", text: "60" }],
        openclawDeliveryMirror: {
          kind: "message-tool-source-reply",
          final: true,
          sourceTurnId,
          toolCallId: "send-60",
        },
      });
      const commitTurn = await capture();
      expect(commitTurn).toHaveBeenCalledOnce();
      expect(commitTurn.mock.calls[0]?.[0].messages).toMatchObject([
        { role: "user", content: request.body },
        {
          role: "assistant",
          content: [{ type: "text", text: "60" }],
          openclawDeliveryMirror: { final: true },
        },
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
      const ctx = historyContext();
      await mergeSessionTranscriptContext({ ...scope, ctx });
      expect(ctx.InboundHistory).toEqual([]);
    });
  },
);

it.each([
  { final: undefined, finalByDefault: undefined, preparedText: undefined },
  { final: true, finalByDefault: undefined, preparedText: undefined },
  { final: true, finalByDefault: false, preparedText: "prepared 60" },
])(
  "records a shipped Discord core send ($final/$finalByDefault)",
  async ({ final, finalByDefault, preparedText }) => {
    await withLocalSource(
      "automatic",
      async ({ tool, scope, handleAction, sendDiscord, capture }) => {
        const deliveredText = preparedText ?? "60";
        const result = await tool.execute("send-60", {
          action: "send",
          message: "60",
          ...(final === undefined ? {} : { final }),
        });
        expect(result.details).toMatchObject({ via: "direct", deliveryStatus: "sent" });
        expect(sendDiscord).toHaveBeenCalledOnce();
        expect(sendDiscord.mock.calls[0]?.slice(0, 2)).toEqual(["channel:12345", deliveredText]);
        expect(handleAction).not.toHaveBeenCalled();
        const answers = (await loadTranscriptEvents(scope))
          .map(readTranscriptEventMessage)
          .filter((message) => message?.role === "assistant");
        expect(answers).toHaveLength(1);
        expect(answers[0]).toMatchObject({
          content: [{ type: "text", text: deliveredText }],
          openclawDeliveryMirror: { final: true, sourceTurnId, toolCallId: "send-60" },
        });
        const committed = await capture();
        expect(committed.mock.calls[0]?.[0].messages).toContainEqual(
          expect.objectContaining({
            role: "assistant",
            content: [{ type: "text", text: deliveredText }],
          }),
        );
        const ctx = historyContext();
        await mergeSessionTranscriptContext({ ...scope, ctx });
        expect(ctx.InboundHistory).toEqual([]);
      },
      { prepared: true, finalByDefault, preparedText },
    );
  },
);

it.each([
  { final: false, finalByDefault: undefined },
  { final: undefined, finalByDefault: false },
])(
  "does not complete a prepared progress send ($final/$finalByDefault)",
  async ({ final, finalByDefault }) => {
    await withLocalSource(
      "automatic",
      async ({ tool, scope, sendDiscord }) => {
        const result = await tool.execute("progress", {
          action: "send",
          message: "60",
          ...(final === undefined ? {} : { final }),
        });
        expect(sendDiscord).toHaveBeenCalledOnce();
        expect(result.details).not.toMatchObject({
          messageDelivery: { sourceReplyDelivered: true },
        });
        const answers = (await loadTranscriptEvents(scope))
          .map(readTranscriptEventMessage)
          .filter((message) => message?.role === "assistant");
        expect(answers).toHaveLength(1);
        expect(answers[0]).toMatchObject({
          openclawDeliveryMirror: { final: false, sourceTurnId },
        });
        const ctx = historyContext();
        await mergeSessionTranscriptContext({ ...scope, ctx });
        expect(ctx.InboundHistory).toEqual([request]);
      },
      { prepared: true, finalByDefault },
    );
  },
);

it("confirms only the current input's matching automatic final after settled source progress", async () => {
  const operation = createReplyOperation({ sessionKey, sessionId, resetTriggered: false });
  operation.attachBackend({ kind: "embedded", runId, cancel() {} });
  try {
    const text = "Checks passed.";
    const transport = { prepared: true, preparedText: text };
    const { ctx } = createTestContext();
    const finish = async (
      answer: string,
      options: { mode?: SourceReplyDeliveryMode; pending?: boolean; observed?: boolean } = {},
    ) => {
      const resolved = await resolveTerminal({
        assistant: textAssistant(answer),
        attemptOverrides: {
          messagingToolSentTexts: ctx.state.messagingToolSentTexts,
          messagingToolSentTargets: ctx.state.messagingToolSentTargets,
        },
        finalAssistantVisibleText: answer,
        payloadsWithToolMedia: [{ text: answer }],
        sourceReplyDeliveryState: options.pending ? "pending" : "missing",
        runParams: {
          confirmSourceProgress: options.observed ? undefined : true,
          replyOperation: operation,
          sourceReplyDeliveryMode: options.mode ?? "automatic",
        },
      });
      expectComplete(resolved);
      return resolved.result;
    };
    await withLocalSource(
      "automatic",
      async ({ tool, sendDiscord }) => {
        const args = {
          action: "send",
          target: "channel:12345",
          channel: "discord",
          final: false,
          message: "Before the hook.",
        };
        const first = await tool.execute("progress", args);
        recordEmbeddedToolReceipt(ctx, "progress", first.details, true);
        ctx.consumeToolSendReceipt = (id) => consumeEmbeddedToolReceipt(ctx, id);
        const call = { toolName: "message", toolCallId: "progress" };
        await handleToolExecutionStart(ctx, { type: "tool_execution_start", ...call, args });
        await endTool(ctx, { ...call, result: { details: {} } });
        expect(sendDiscord.mock.calls[0]?.slice(0, 2)).toEqual(["channel:12345", text]);
        expect(operation.sourceReplyDelivered).toBe(false);
        const requested = await finish(args.message);
        expect(requested.sourceReplyDeliveryState).toBe("missing");
        const publicResult = buildDeliveryResult({
          result: requested,
          meta: requested.meta,
          payloads: [],
        });
        expect(JSON.stringify(requested)).not.toContain(text);
        expect(JSON.stringify(publicResult)).not.toContain(text);
        for (const [answer, target, expected] of [
          [args.message, args.target, [{ text: args.message }]],
          [`${text}\n`, args.target, []],
          [text, "channel:67890", [{ text }]],
        ] as const) {
          expect(
            filterMessagingToolReplyPayload({
              payload: { text: answer },
              messageProvider: args.channel,
              originatingTo: target,
              messagingToolSentTargets: requested.messagingToolSentTargets,
              sentTexts: requested.messagingToolSentTexts,
            }),
          ).toEqual(expected);
        }
        expect((await finish(text, { mode: "message_tool_only" })).sourceReplyDeliveryState).toBe(
          "missing",
        );
        expect((await finish(text, { observed: true })).sourceReplyDeliveryState).toBe("missing");
        expect((await finish(text, { pending: true })).sourceReplyDeliveryState).toBe("pending");
        transport.preparedText = "Done.";
        await tool.execute("progress-2", { action: "send", final: false, message: "Done." });
        expect(sendDiscord.mock.calls[1]?.slice(0, 2)).toEqual(["channel:12345", "Done."]);
        expect((await finish("Done.")).sourceReplyDeliveryState).toBe("delivered");
        expect((await finish(`${text}\n`)).sourceReplyDeliveryState).toBe("delivered");
        operation.markSteeredInputAccepted({ inboundAudio: false });
        expect((await finish(text)).sourceReplyDeliveryState).toBe("missing");
      },
      transport,
    );
  } finally {
    operation.complete();
  }
});

it("counts only surviving progress posts for final confirmation and duplicate filtering", async () => {
  const operation = createReplyOperation({ sessionKey, sessionId, resetTriggered: false });
  operation.attachBackend({ kind: "embedded", runId, cancel() {} });
  try {
    await withLocalSource(
      "automatic",
      async ({ tool, sendDiscord, handleAction }) => {
        const { ctx } = createTestContext();
        ctx.consumeToolSendReceipt = (id) => consumeEmbeddedToolReceipt(ctx, id);
        const target = "channel:12345";
        const text = "Checks passed.";
        async function invoke(toolCallId: string, params: Record<string, unknown>) {
          const args = { channel: "discord", target, ...params };
          const call = { toolName: "message", toolCallId };
          await handleToolExecutionStart(ctx, { type: "tool_execution_start", ...call, args });
          const result = await tool.execute(toolCallId, args);
          recordEmbeddedToolReceipt(ctx, toolCallId, result.details, true);
          await endTool(ctx, { ...call, result: { details: {} } });
        }
        const expectVisible = async (finalText: string, visible: boolean) => {
          const resolved = await resolveTerminal({
            assistant: textAssistant(finalText),
            attemptOverrides: {
              messagingToolSentTexts: ctx.state.messagingToolSentTexts,
              messagingToolSentTargets: ctx.state.messagingToolSentTargets,
            },
            finalAssistantVisibleText: finalText,
            payloadsWithToolMedia: [{ text: finalText }],
            sourceReplyDeliveryState: "missing",
            runParams: {
              confirmSourceProgress: true,
              replyOperation: operation,
              sourceReplyDeliveryMode: "automatic",
            },
          });
          expectComplete(resolved);
          expect(
            JSON.stringify({
              targets: resolved.result.messagingToolSentTargets,
              texts: resolved.result.messagingToolSentTexts,
            }),
          ).not.toContain(editText);
          const remaining = filterMessagingToolReplyPayload({
            payload: { text: finalText },
            messageProvider: "discord",
            originatingTo: target,
            messagingToolSentTargets: resolved.result.messagingToolSentTargets,
            sentTexts: resolved.result.messagingToolSentTexts,
          });
          expect([resolved.result.sourceReplyDeliveryState, remaining]).toEqual(
            visible ? ["delivered", []] : ["missing", [{ text: finalText }]],
          );
        };
        for (const messageId of ["first", "second"]) {
          sendDiscord.mockResolvedValueOnce({ channelId: "12345", messageId });
          await invoke(messageId, { action: "send", message: text, final: false });
        }
        const editText = "Now running checks.";
        async function mutate(
          action: "edit" | "delete",
          messageId: string,
          replacement?: string,
          channelId = "12345",
        ) {
          // The provider returns its applied physical post separately from the public ok receipt.
          const result = Object.assign(jsonResult({ ok: true }), {
            [Symbol.for("openclaw.messageAction.appliedMutation")]: {
              channelId,
              messageId,
              text: replacement,
            },
          });
          handleAction.mockResolvedValueOnce(result);
          await invoke(action + messageId, {
            action,
            messageId,
            ...(replacement && { message: replacement }),
          });
        }
        await mutate("edit", "first", editText);
        await expectVisible(editText, true);
        await expectVisible(text, true); // The independent second post still says this.
        await mutate("delete", "second");
        await expectVisible(text, false);
        await mutate("edit", "first", editText); // A settled no-op does not erase a visible post.
        await expectVisible(editText, true);
        await mutate("edit", "first", text);
        await expectVisible(editText, false);
        await mutate("delete", "first", undefined, "67890");
        await expectVisible(text, true);
        handleAction.mockResolvedValueOnce(jsonResult({ ok: false, error: "not_found" }));
        await invoke("not-found", { action: "edit", messageId: "first", message: editText });
        handleAction.mockRejectedValueOnce(new Error("write rejected"));
        await expect(invoke("rejected", { action: "delete", messageId: "first" })).rejects.toThrow(
          "write rejected",
        );
        await invoke("preview", { action: "delete", messageId: "first", dryRun: true });
        await expectVisible(text, true);
        await mutate("delete", "first");
        await expectVisible(text, false);
      },
      { prepared: true },
    );
  } finally {
    operation.complete();
  }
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
      expect(
        (await loadTranscriptEvents(scope))
          .map(readTranscriptEventMessage)
          .filter((message) => message?.role === "assistant"),
      ).toEqual([]);
      const ctx = historyContext();
      await mergeSessionTranscriptContext({ ...scope, ctx });
      expect(ctx.InboundHistory).toEqual([request]);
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
    const answers = (await loadTranscriptEvents(scope))
      .map(readTranscriptEventMessage)
      .filter((message) => message?.role === "assistant");
    expect(answers).toHaveLength(stored);
    if (stored) {
      expect(answers[0]).toMatchObject({ openclawDeliveryMirror: { final: false } });
    }
    const ctx = historyContext();
    await mergeSessionTranscriptContext({ ...scope, ctx });
    expect(ctx.InboundHistory).toEqual([request]);
  });
});
