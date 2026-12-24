import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createMockSubsystemLogger } from "../../../test/helpers/mock-subsystem-logger.js";
import { createOperationalRunInstanceRef } from "../../agents/admitted-run-context.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { createMessageTool } from "../../agents/tools/message-tool-execution.js";
import {
  messageGatewayContext,
  stubMessageSecrets,
} from "../../agents/tools/message-tool-execution.test-support.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { buildConversationIdentity } from "../../config/sessions/conversation-identity.js";
import { registerConversationAddresses } from "../../config/sessions/conversation-registry.js";
import { deriveSessionMetaPatch } from "../../config/sessions/metadata.js";
import {
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { readTranscriptEventMessage } from "../../config/sessions/session-accessor.sqlite-read.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  claimAgentRunDelegatedAuthority,
  getActiveAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import { registerChannelRuntimeContext } from "../../infra/channel-runtime-context.js";
import { loadUnfinishedDeliveries } from "../../infra/outbound/delivery-queue-storage.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { addTestHook } from "../../plugins/hooks.test-helpers.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { createPluginRuntime } from "../../plugins/runtime/index.js";
import type { PluginHookHandlerMap } from "../../plugins/types.js";
import { onSessionTranscriptUpdate } from "../../sessions/transcript-events.js";
import { projectTranscriptForModel } from "../../shared/transcript-model-context.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { createTestRegistry } from "../../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { deliveryContextFromSession } from "../../utils/delivery-context.read.js";
import {
  mintMessageActionTurnCapability,
  revokeMessageActionTurnCapability,
} from "../message-action-turn-capability.js";
import { sendHandlers } from "./send.js";
import { createMessageMethodTestDriver } from "./send.test-support.js";

afterEach(() => {
  vi.restoreAllMocks();
  clearRuntimeConfigSnapshot();
  resetGlobalHookRunner();
  resetPluginRuntimeStateForTest();
});

it.each(["webchat", "telegram"] as const)("mirrors sends from %s", async (provider) => {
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
    const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
      pluginId: "telegram",
      artifactBasename: "channel-plugin-api.ts",
    });
    const telegram: ChannelPlugin = {
      ...telegramPlugin,
      actions: {
        ...telegramPlugin.actions!,
        handleAction: async ({ params }) => ({
          content: [],
          details: { ok: true, chatId: String(params.to).split(":").at(-1), messageId: "99" },
        }),
      },
    };
    const pluginRegistry = createTestRegistry([
      { pluginId: "whatsapp", plugin: whatsappPlugin, source: "test", origin: "bundled" },
      { pluginId: "telegram", plugin: telegram, source: "test", origin: "bundled" },
    ]);
    setActivePluginRegistry(pluginRegistry);
    const rewriteDraft: PluginHookHandlerMap["message_sending"] = (event) =>
      event.content.startsWith("WA-DRAFT-")
        ? { content: event.content.replace("DRAFT-", "") }
        : undefined;
    addTestHook({
      registry: pluginRegistry,
      pluginId: "whatsapp",
      hookName: "message_sending",
      handler: rewriteDraft,
    });
    initializeGlobalHookRunner(pluginRegistry);

    const deliveries: Array<{ to: string; text: string }> = [];
    const listenerLease = registerChannelRuntimeContext({
      channelRuntime: runtime.channel,
      channelId: "whatsapp",
      accountId: "default",
      capability: "connection-controller",
      context: {
        getActiveListener: () => ({
          sendMessage: async (to: string, text: string, media?: Buffer) => {
            if (text === "WA-MAIN") {
              expect(media?.toString()).toBe("fixture");
              expect
                .soft(await loadUnfinishedDeliveries())
                .toMatchObject(provider === "webchat" ? [{ channel: "whatsapp", to }] : []);
            }
            deliveries.push({ to, text });
            const messageId = `wamid-${deliveries.length}`;
            const remoteJid = to.replace(/^\+/, "") + "@s.whatsapp.net";
            const keys = [{ id: messageId, fromMe: true, remoteJid }];
            return { kind: "text" as const, messageId, keys, providerAccepted: true };
          },
          close: async () => {},
        }),
        getCurrentSock: () => null,
        getSelfIdentity: () => ({ e164: "+12025550100", jid: "12025550100@s.whatsapp.net" }),
      },
    });

    const logGateway = createMockSubsystemLogger("message");
    const handler = expectDefined(sendHandlers["message.action"], "message.action");
    const context = messageGatewayContext(() => cfg, handler, { dedupe: new Map(), logGateway });

    const operationalRunInstance = createOperationalRunInstanceRef(runId);
    const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
    const agentId = "main";
    const scope = { agentId, storePath };
    const run = { config: cfg, agentId, runId };
    const session = (key: string, id: string) => ({
      ...run,
      sessionId: id,
      agentSessionKey: key,
      runSessionKey: key,
    });
    const source = {
      currentChannelProvider: "whatsapp",
      currentChannelId: sourcePeer,
      currentChatType: "direct" as const,
    };
    const capability = mintMessageActionTurnCapability({
      agentId,
      runId,
      sessionKey: sourceSessionKey,
      sessionId,
      sourceReplySessionKey: sourceSessionKey,
      requesterAccountId: "default",
      requesterSenderId: sourcePeer,
      requesterSenderE164: sourcePeer,
      toolContext: {
        ...source,
        currentMessagingTarget: sourcePeer,
        currentSourceTurnId: sourceTurnId,
      },
    });
    const tool = createMessageTool({
      ...session(sourceSessionKey, sessionId),
      ...source,
      agentAccountId: "default",
      messageActionTurnCapability: capability,
    });
    const executeTool = (
      toolCallId: string,
      args: Record<string, unknown>,
      currentTool = tool,
      sessionKey = sourceSessionKey,
    ) =>
      withGatewayToolCallerIdentity(
        {
          agentId: "main",
          sessionKey,
          operationalRunInstance,
          gatewayContextResolver: () => context,
          receiptAuthority: () => {
            if (getActiveAgentRunDelegatedAuthority(operationalRunInstance) !== authority) {
              throw new Error("inactive run authority");
            }
          },
        },
        () => currentTool.execute(toolCallId, args),
      );
    const readAssistantMessages = async (sessionKey: string, id: string) =>
      (await loadTranscriptEvents({ agentId: "main", sessionKey, sessionId: id, storePath }))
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
        message: "WA-DRAFT-APPROVED-43",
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
        message: "WA-DRAFT-OTHER-99",
      });
      expect(deliveries).toEqual([
        { to: sourcePeer, text: "WA-HISTORY-42" },
        { to: sourcePeer, text: "WA-APPROVED-43" },
        { to: otherPeer, text: "WA-OTHER-99" },
      ]);

      const other = { ...scope, sessionKey: otherSessionKey };
      const otherEntry = expectDefined(await readSessionEntryReadOnlyInWorker(other), "other");
      expect(await readAssistantMessages(otherSessionKey, otherEntry.sessionId)).toMatchObject([
        { role: "assistant", content: [{ type: "text", text: "WA-OTHER-99" }] },
      ]);
      expect(logGateway.warn).not.toHaveBeenCalled();
      const terminal = { kind: "message-tool-source-reply", final: true, sourceTurnId };
      const reply = (text: string, toolCallId: string) => ({
        role: "assistant",
        content: [{ type: "text", text }],
        openclawDeliveryMirror: { ...terminal, toolCallId },
      });
      const kind = "message-tool-send";
      const sentRow = (channel: string, text: unknown, recipient?: string) => ({
        content: [{ type: "text", text }],
        openclawDeliveryMirror: { kind, channel, ...(recipient && { recipient }) },
      });
      expect(await readAssistantMessages(sourceSessionKey, sessionId)).toMatchObject([
        reply("WA-HISTORY-42", "call-wa-42"),
        reply("WA-APPROVED-43", "call-wa-43"),
        sentRow("whatsapp", "WA-OTHER-99", otherPeer),
      ]);

      cfg.session = { store: storePath };
      setRuntimeConfigSnapshot(cfg, cfg);
      const mainKey = "agent:main:main";
      const mainId = "webchat-main";
      const direct = { ...scope, sessionKey: mainKey };
      await replaceSessionEntry(direct, { sessionId: mainId, updatedAt: 1, chatType: "direct" });
      const toolContext = {
        currentChannelProvider: provider,
        currentChannelId: "123",
        currentChatType: "direct" as const,
      };
      const dashboard = mintMessageActionTurnCapability({
        agentId,
        runId,
        sessionId: mainId,
        sessionKey: mainKey,
        toolContext,
        requesterAccountId: "default",
        requesterSenderId: "123",
        assertDashboardReadCurrent: provider === "webchat" ? () => {} : undefined,
      });
      try {
        const live: unknown[] = [];
        let watching = mainKey;
        onTestFinished(
          onSessionTranscriptUpdate(({ target, message }) => {
            if (target.sessionKey === watching && message) {
              live.push(message);
            }
          }),
        );
        const webchat = createMessageTool({
          ...session(mainKey, mainId),
          ...toolContext,
          messageActionTurnCapability: dashboard,
        });
        const send = (id: string, args: Record<string, unknown>) =>
          executeTool(id, args, webchat, mainKey);
        await send("wa", {
          action: "send",
          channel: "whatsapp",
          target: otherPeer,
          message: "WA-DRAFT-MAIN",
          buffer: Buffer.from("fixture").toString("base64"),
          filename: "sample.txt",
        });
        expect(deliveries.slice(3)).toEqual([{ to: otherPeer, text: "WA-MAIN" }]);
        const channel = "telegram";
        const tg = { channel, message: "Bulletin" };
        const sent = await send("call-tg", { ...tg, action: "send", target: "456" });
        expect(sent.details).toMatchObject({ ok: true, chatId: "456", messageId: "99" });
        expect([...context.dedupe.keys()].some((key) => key.includes("call-tg"))).toBe(true);
        const targets = ["@daily_news", "@local_news"];
        const broadcast = { ...tg, action: "broadcast", targets };
        await send("news", broadcast);
        await send("news", broadcast);
        const own = provider === "telegram";
        const groupId = "-100123";
        const groupKey = "agent:main:telegram:group:" + groupId;
        const subject = own ? undefined : "Family Chat";
        const from = "telegram:group:" + groupId;
        const ctx = { Provider: channel, From: from, ChatType: "group", GroupSubject: subject };
        const group = { ...scope, sessionKey: groupKey };
        await replaceSessionEntry(group, {
          ...deriveSessionMetaPatch({ ctx, sessionKey: groupKey }),
          sessionId: "family",
          updatedAt: 1,
        });
        await send("group", { ...tg, action: "send", target: groupId });
        const peerId = "123";
        const contact = { channel, peerId, deliveryTarget: peerId, label: "Owner" };
        const owner = buildConversationIdentity({ ...contact, kind: "direct" });
        await registerConversationAddresses(scope, [expectDefined(owner, "owner")]);
        const driver = createMessageMethodTestDriver(() => sendHandlers);
        const params = { to: peerId, message: "outside" };
        const request = { action: "send", channel, agentId, sessionKey: mainKey, params };
        const outside = { ...request, idempotencyKey: "outside" };
        const { respond } = await driver.runMessageActionRequest(outside, {}, context);
        expect(respond.mock.calls[0]?.[0]).toBe(true);
        for (const rows of [live, await readAssistantMessages(mainKey, mainId)]) {
          expect(rows).toMatchObject([
            sentRow("whatsapp", expect.stringContaining("WA-MAIN"), otherPeer),
            sentRow(channel, tg.message),
            ...targets.map((to) => sentRow(channel, tg.message, to)),
            sentRow(channel, tg.message, subject),
          ]);
          if (!subject) {
            expect(rows.at(-1)).not.toHaveProperty("openclawDeliveryMirror.recipient");
          }
        }
        const dest = own ? group : direct;
        const { sessionKey } = dest;
        const id = own ? "family" : mainId;
        const target = own ? groupId : peerId;
        const internal = createMessageTool(session(sessionKey, id));
        const before = await readAssistantMessages(sessionKey, id);
        watching = sessionKey;
        live.length = 0;
        const event = { action: "send", channel, target, message: "event" };
        await executeTool("event", event, internal, sessionKey);
        await executeTool("event", event, internal, sessionKey);
        const saved = await readAssistantMessages(sessionKey, id);
        const marker = own ? { kind } : { kind, channel, recipient: "Owner" };
        for (const rows of [live, saved.slice(before.length)]) {
          expect(rows).toMatchObject([{ content: [{ text: "event" }] }]);
          expect(rows[0]).toHaveProperty("openclawDeliveryMirror", marker);
        }
        expect(projectTranscriptForModel(live)).toEqual([]);
        const entry = await readSessionEntryReadOnlyInWorker(dest);
        expect(deliveryContextFromSession(entry)?.to?.replace(/^telegram:/, "")).toBe(target);
      } finally {
        revokeMessageActionTurnCapability(dashboard);
      }
    } finally {
      listenerLease?.dispose();
      revokeMessageActionTurnCapability(capability);
      releaseAgentRunDelegatedAuthority(authority);
    }
  });
});
