import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import { createOperationalRunInstanceRef } from "../../agents/admitted-run-context.js";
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

    const deliveries: Array<{ to: string; text: string }> = [];
    const listenerLease = registerChannelRuntimeContext({
      channelRuntime: runtime.channel,
      channelId: "whatsapp",
      accountId: "default",
      capability: "connection-controller",
      context: {
        getActiveListener: () => ({
          sendMessage: async (to: string, text: string) => {
            deliveries.push({ to, text });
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
      },
    });
    const tool = createMessageTool({
      config: cfg,
      agentId: "main",
      agentSessionKey: sourceSessionKey,
      runSessionKey: sourceSessionKey,
      sessionId,
      runId,
      agentAccountId: "default",
      currentChannelProvider: "whatsapp",
      currentChannelId: sourcePeer,
      currentChatType: "direct",
      messageActionTurnCapability: capability,
    });
    const executeTool = (toolCallId: string, args: Record<string, unknown>) =>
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
        () => tool.execute(toolCallId, args),
      );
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
          openclawDeliveryMirror: { kind: "message-tool-send", channel: "whatsapp" },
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
    } finally {
      listenerLease?.dispose();
      revokeMessageActionTurnCapability(capability);
      releaseAgentRunDelegatedAuthority(authority);
    }
  });
});
