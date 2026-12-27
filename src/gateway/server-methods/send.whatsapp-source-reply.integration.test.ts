import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { Type } from "typebox";
import { afterEach, expect, it, vi } from "vitest";
import { createOperationalRunInstanceRef } from "../../agents/admitted-run-context.js";
import { installMessageToolTerminalHook } from "../../agents/embedded-agent-runner/run/message-tool-terminal.js";
import {
  createTerminalTestModel,
  terminalResponse,
  terminalToolCall,
} from "../../agents/embedded-agent-runner/run/message-tool-terminal.test-support.js";
import { Agent, type AgentTool } from "../../agents/runtime/index.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { createMessageTool } from "../../agents/tools/message-tool-execution.js";
import {
  registerMessageChannel,
  stubMessageSecrets,
} from "../../agents/tools/message-tool-execution.test-support.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import {
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { readTranscriptEventMessage } from "../../config/sessions/session-accessor.sqlite-read.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { sentPayloadScope } from "../../config/sessions/transcript-write-context.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  claimAgentRunDelegatedAuthority,
  getActiveAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import { registerChannelRuntimeContext } from "../../infra/channel-runtime-context.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { addTestHook } from "../../plugins/hooks.test-helpers.js";
import { getActivePluginRegistry, resetPluginRuntimeStateForTest } from "../../plugins/runtime.js";
import { createPluginRuntime } from "../../plugins/runtime/index.js";
import type { PluginHookHandlerMap } from "../../plugins/types.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createAgentRuntimeApprovalAuthorityValidator } from "../agent-runtime-approval-authority.js";
import {
  mintMessageActionTurnCapability,
  revokeMessageActionTurnCapability,
} from "../message-action-turn-capability.js";
import { createGatewayMethodRegistry } from "../methods/registry.js";
import { sendHandlers } from "./send.js";
import type { GatewayRequestContext } from "./types.js";

afterEach(() => {
  vi.restoreAllMocks();
  clearRuntimeConfigSnapshot();
  resetGlobalHookRunner();
  resetPluginRuntimeStateForTest();
});

it("mirrors a Gateway WhatsApp reply once and keeps a cross-chat send private", async () => {
  await withOpenClawTestState({ prefix: "whatsapp-source-reply-" }, async (state) => {
    const sourcePeer = "+12025550123";
    const otherPeer = "+12025550199";
    const sourceSessionKey = `agent:main:whatsapp:direct:${sourcePeer}`;
    const otherSessionKey = `agent:main:whatsapp:direct:${otherPeer}`;
    const sessionId = "whatsapp-source-session";
    const runId = "whatsapp-source-run";
    const sourceTurnId = "whatsapp-source-turn-1";
    const storePath = path.join(state.agentDir(), "openclaw-agent.sqlite");
    const cfg: OpenClawConfig = {
      agents: { defaults: { workspace: state.workspaceDir } },
      session: { store: storePath, dmScope: "per-channel-peer" },
      channels: { whatsapp: { enabled: true } },
    };
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg, cfg);
    await replaceSessionEntry(
      { agentId: "main", sessionKey: sourceSessionKey, storePath },
      { sessionId, updatedAt: 1, chatType: "direct" },
    );
    stubMessageSecrets();

    const [{ whatsappPlugin }, { setWhatsAppRuntime }] = await Promise.all([
      loadBundledPluginFacade<{ whatsappPlugin: ChannelPlugin }>({
        pluginId: "whatsapp",
        artifactBasename: "api.js",
      }),
      loadBundledPluginFacade<{
        setWhatsAppRuntime: (runtime: ReturnType<typeof createPluginRuntime>) => void;
      }>({ pluginId: "whatsapp", artifactBasename: "runtime-setter-api.js" }),
    ]);
    const runtime = createPluginRuntime();
    setWhatsAppRuntime(runtime);
    registerMessageChannel(whatsappPlugin, "bundled");
    const pluginRegistry = expectDefined(getActivePluginRegistry(), "active plugin registry");
    const rewriteDraft: PluginHookHandlerMap["message_sending"] = ({ content }) => ({
      content: content.replace("WA-DRAFT-", "WA-APPROVED-"),
    });
    addTestHook({
      registry: pluginRegistry,
      pluginId: "whatsapp",
      hookName: "message_sending",
      handler: rewriteDraft,
    });
    initializeGlobalHookRunner(pluginRegistry);

    const rotatedSessionId = "whatsapp-replacement-session";
    const deliveries: Array<{ to: string; text: string; quoteId?: string }> = [];
    const listenerLease = registerChannelRuntimeContext({
      channelRuntime: runtime.channel,
      channelId: "whatsapp",
      accountId: "default",
      capability: "connection-controller",
      context: {
        getActiveListener: () => ({
          sendMessage: async (
            to: string,
            text: string,
            _buffer?: Buffer,
            _mime?: string,
            options?: { quotedMessageKey?: { id: string } },
          ) => {
            const quoteId = options?.quotedMessageKey?.id;
            deliveries.push({ to, text, ...(quoteId ? { quoteId } : {}) });
            if (text === "quote-at-rotation") {
              await replaceSessionEntry(
                { agentId: "main", sessionKey: sourceSessionKey, storePath },
                { sessionId: rotatedSessionId, updatedAt: Date.now(), chatType: "direct" },
              );
            }
            const messageId = `wamid-${deliveries.length}`;
            return {
              kind: "text" as const,
              messageId,
              keys: [
                {
                  id: messageId,
                  fromMe: true,
                  remoteJid: `${to.replace(/^\+/, "")}@s.whatsapp.net`,
                },
              ],
              providerAccepted: true,
            };
          },
          close: async () => {},
        }),
        getCurrentSock: () => null,
        getSelfIdentity: () => ({ e164: "+12025550100", jid: "12025550100@s.whatsapp.net" }),
      },
    });

    const methods = createGatewayMethodRegistry(
      (["message.action", "send"] as const).map((name) => ({
        name,
        owner: { kind: "core", area: "message" },
        scope: "operator.write",
        handler: expectDefined(sendHandlers[name], `${name} handler`),
      })),
    );
    const warnLog = vi.fn();
    const context = {
      dedupe: new Map(),
      getRuntimeConfig: () => cfg,
      validateAgentRuntimeApprovalAuthority: createAgentRuntimeApprovalAuthorityValidator(),
      getGatewayMethodRegistry: () => methods,
      logGateway: { warn: warnLog },
      trackExecution: <T>(run: () => Promise<T>) => run(),
    } as unknown as GatewayRequestContext;

    const operationalRunInstance = createOperationalRunInstanceRef(runId);
    const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
    const capability = mintMessageActionTurnCapability({
      agentId: "main",
      runId,
      sessionKey: sourceSessionKey,
      sessionId,
      sourceReplySessionKey: sourceSessionKey,
      requesterAccountId: "default",
      requesterSenderId: sourcePeer,
      requesterSenderE164: sourcePeer,
      toolContext: {
        currentChannelProvider: "whatsapp",
        currentChannelId: sourcePeer,
        currentMessagingTarget: sourcePeer,
        currentChatType: "direct",
        currentSourceTurnId: sourceTurnId,
        currentMessageId: "wa-run",
      },
    });
    const owner = {
      config: cfg,
      agentId: "main",
      agentSessionKey: sourceSessionKey,
      runSessionKey: sourceSessionKey,
      sessionId,
      runId,
    };
    const tool = createMessageTool({
      ...owner,
      agentAccountId: "default",
      currentChannelProvider: "whatsapp",
      currentChannelId: sourcePeer,
      currentChatType: "direct",
      currentMessageId: "wa-run",
      messageActionTurnCapability: capability,
    });
    const executeTool = (toolCallId: string, args: Record<string, unknown>, sender = tool) =>
      withGatewayToolCallerIdentity(
        {
          agentId: "main",
          sessionKey: sourceSessionKey,
          operationalRunInstance,
          gatewayContextResolver: () => context,
          receiptAuthority: () => {
            if (getActiveAgentRunDelegatedAuthority(operationalRunInstance) !== authority) {
              throw new Error("inactive run authority");
            }
          },
        },
        () => sender.execute(toolCallId, args),
      );
    const runTurn = async (
      callId: string,
      args: Record<string, unknown>,
      { steer = false, route = true }: { steer?: boolean; route?: boolean },
    ) => {
      let answered: unknown;
      let steered = false;
      const messageTool: AgentTool = {
        ...tool,
        execute: async (id) => {
          const result = await executeTool(id, { action: "send", ...args });
          answered = result.details;
          return result;
        },
      };
      const readTool: AgentTool = {
        ...tool,
        name: "read",
        parameters: Type.Object({}),
        execute: async () => {
          steered = true;
          agent.steer({ role: "user", content: "What are the emails?", timestamp: 2 });
          return { content: [], details: {} };
        },
      };
      const steps = [
        ...(steer ? [[terminalToolCall("read", `${callId}-read`)]] : []),
        [terminalToolCall("message", callId, { action: "send", ...args })],
      ];
      let continued = false;
      const agent: Agent = new Agent({
        initialState: { model: createTerminalTestModel(), tools: [messageTool, readTool] },
        streamFn: () => {
          const calls = steps.shift();
          continued ||= !calls;
          return calls
            ? terminalResponse(calls, "toolUse")
            : terminalResponse([{ type: "text", text: "Document summary" }], "stop");
        },
      });
      installMessageToolTerminalHook({
        agent,
        sourceReplyDeliveryMode: "automatic",
        ...(route
          ? {
              config: cfg,
              currentProvider: "whatsapp",
              currentAccountId: "default",
              currentChannelId: sourcePeer,
              currentMessageId: "wa-run",
              sessionKey: sourceSessionKey,
            }
          : {}),
      });
      await agent.prompt("Summarize the document.");
      expect(steered).toBe(steer);
      return { continued, details: answered };
    };
    const readAssistantMessages = async (sessionKey: string, targetSessionId: string) =>
      (
        await loadTranscriptEvents({
          agentId: "main",
          sessionKey,
          sessionId: targetSessionId,
          storePath,
        })
      )
        .map(readTranscriptEventMessage)
        .filter((entry) => entry?.role === "assistant");

    try {
      const first = await executeTool("call-wa-42", { action: "send", message: "WA-HISTORY-42" });
      const replay = await executeTool("call-wa-42", { action: "send", message: "WA-HISTORY-42" });
      expect(first.details).toMatchObject({ via: "gateway" });
      expect(replay.details).toMatchObject({ via: "gateway" });
      expect(deliveries).toEqual([{ to: sourcePeer, text: "WA-HISTORY-42" }]);

      const rewritten = await executeTool("call-wa-43", {
        action: "send",
        message: "WA-DRAFT-43",
      });
      expect(rewritten.details).toMatchObject({ via: "gateway" });
      expect(rewritten.details).not.toHaveProperty("deliveredPayloads");
      expect(deliveries).toEqual([
        { to: sourcePeer, text: "WA-HISTORY-42" },
        { to: sourcePeer, text: "WA-APPROVED-43" },
      ]);

      await executeTool("call-wa-other", {
        action: "send",
        to: otherPeer,
        message: "WA-DRAFT-99",
      });
      expect(deliveries).toEqual([
        { to: sourcePeer, text: "WA-HISTORY-42" },
        { to: sourcePeer, text: "WA-APPROVED-43" },
        { to: otherPeer, text: "WA-APPROVED-99" },
      ]);

      const otherEntry = expectDefined(
        await readSessionEntryReadOnlyInWorker({
          agentId: "main",
          sessionKey: otherSessionKey,
          storePath,
        }),
        "cross-chat session entry",
      );
      expect(await readAssistantMessages(otherSessionKey, otherEntry.sessionId)).toMatchObject([
        { role: "assistant", content: [{ type: "text", text: "WA-APPROVED-99" }] },
      ]);
      expect(warnLog).not.toHaveBeenCalled();
      expect(await readAssistantMessages(sourceSessionKey, sessionId)).toMatchObject([
        {
          role: "assistant",
          content: [{ type: "text", text: "WA-HISTORY-42" }],
          openclawDeliveryMirror: {
            kind: "message-tool-source-reply",
            final: true,
            sourceTurnId,
            toolCallId: "call-wa-42",
          },
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "WA-APPROVED-43" }],
          openclawDeliveryMirror: {
            kind: "message-tool-source-reply",
            final: true,
            sourceTurnId,
            toolCallId: "call-wa-43",
          },
        },
        {
          content: [{ type: "text", text: "**To another chat · WhatsApp**\n\nWA-APPROVED-99" }],
          provenance: { kind: "internal_system", sourceTool: "message" },
          openclawDeliveryMirror: {
            kind: "message-tool-source-reply",
            final: false,
            toolCallId: "call-wa-other",
          },
        },
      ]);
      const parallel = ["a", "b"].map((id) =>
        executeTool(id, { action: "send", to: otherPeer, message: "WA-DRAFT-" + id }),
      );
      expect(sentPayloadScope.getStore()).toBeUndefined();
      await Promise.all(parallel);
      const rows = (await readAssistantMessages(sourceSessionKey, sessionId)).slice(3);
      expect(rows).toHaveLength(2);
      for (const text of ["WA-APPROVED-a", "WA-APPROVED-b"]) {
        expect(rows.map((row) => row?.content)).toContainEqual([
          { type: "text", text: `**To another chat · WhatsApp**\n\n${text}` },
        ]);
      }

      const web = createMessageTool({ ...owner, currentChannelProvider: "webchat" });
      const send = { action: "send", channel: "whatsapp", target: otherPeer };
      const file = { buffer: "aGk=", filename: "report.txt", mimeType: "text/plain" };
      await Promise.all([
        executeTool("web-text", { ...send, message: "WA-DRAFT-web" }, web),
        executeTool("web-file", { ...send, ...file }, web),
      ]);
      expect(await readAssistantMessages(otherSessionKey, otherEntry.sessionId)).toContainEqual(
        expect.objectContaining({ content: [{ type: "text", text: "WA-APPROVED-web" }] }),
      );
      const sent = (await readAssistantMessages(sourceSessionKey, sessionId)).slice(5);
      expect(sent).toHaveLength(2);
      for (const text of ["WA-APPROVED-web", "report.txt"]) {
        expect
          .soft(sent.map((row) => row?.content))
          .toContainEqual([{ type: "text", text: "**To another chat · WhatsApp**\n\n" + text }]);
      }

      const quote = { replyTo: "wa-steered" };
      const marked = {
        sourceReplyRoute: "current-source",
        messageDelivery: { sourceReplyDelivered: true },
      };
      for (const [message, args, options, continued, answersTurn, final] of [
        ["quote", quote, {}, false, false, false],
        ["quote-final", { ...quote, final: true }, {}, false, false, false],
        ["quote-steered", quote, { steer: true }, true, false, false],
        ["quote-progress", { ...quote, final: false }, {}, true, false, false],
        ["reply", { replyTo: "wa-run" }, {}, false, true, true],
        ["quote-elsewhere", { ...quote, to: otherPeer }, {}, true, false, undefined],
        ["quote-no-route", quote, { route: false }, true, false, false],
      ] as const) {
        const before = deliveries.length;
        const turn = await runTurn(message, { message, ...args }, options);
        expect(turn.continued, message).toBe(continued);
        if (answersTurn) {
          expect(turn.details, message).toMatchObject(marked);
        } else {
          expect(turn.details, message).not.toHaveProperty("sourceReplyRoute");
          expect(turn.details, message).not.toHaveProperty("messageDelivery.sourceReplyDelivered");
        }
        await executeTool(message, { action: "send", message, ...args });
        expect(deliveries.slice(before), message).toEqual([
          { to: "to" in args ? args.to : sourcePeer, text: message, quoteId: args.replyTo },
        ]);
        const saved = (await readAssistantMessages(sourceSessionKey, sessionId)).filter((entry) =>
          JSON.stringify(entry).includes(`"text":"${message}"`),
        );
        expect(saved, message).toMatchObject(
          final === undefined ? [] : [{ openclawDeliveryMirror: { final } }],
        );
      }

      await executeTool("quote-at-rotation", {
        action: "send",
        message: "quote-at-rotation",
        ...quote,
        final: true,
      });
      expect(deliveries.at(-1)).toEqual({
        to: sourcePeer,
        text: "quote-at-rotation",
        quoteId: quote.replyTo,
      });
      expect(warnLog).toHaveBeenCalledExactlyOnceWith(
        "Source reply was delivered but could not be saved to chat history.",
        { channel: "whatsapp", sessionKey: sourceSessionKey },
      );
      expect(await readAssistantMessages(sourceSessionKey, rotatedSessionId)).toEqual([]);
    } finally {
      listenerLease?.dispose();
      revokeMessageActionTurnCapability(capability);
      releaseAgentRunDelegatedAuthority(authority);
    }
  });
});
