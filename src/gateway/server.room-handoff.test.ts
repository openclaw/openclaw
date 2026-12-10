// Only the model and the channel transport are substitutes. Bindings, Gateway permissions,
// target input admission, the queue, and automatic final delivery are production owners.
import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import { createOperationalRunInstanceRef } from "../agents/admitted-run-context.js";
import { deliverAgentCommandResult } from "../agents/command/delivery.js";
import type { AgentCommandOpts } from "../agents/command/types.js";
import { withGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { createMessageTool } from "../agents/tools/message-tool-execution.js";
import { registerMessageChannel } from "../agents/tools/message-tool-execution.test-support.js";
import { captureRuntimeConfigAsyncReader, writeConfigFile } from "../config/config.js";
import { prepareConversationRegistryScope } from "../config/sessions/conversation-registry.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import {
  claimAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
  validateAgentRunDelegatedAuthority,
} from "../infra/agent-run-registry.js";
import { createChannelTestPluginBase } from "../test-utils/channel-plugins.js";
import {
  mintMessageActionTurnCapability,
  revokeMessageActionTurnCapability,
} from "./message-action-turn-capability.js";
import { captureGatewayKernel } from "./server.capture-kernel.test-support.js";
import { startGatewayServerHarness, type GatewayServerHarness } from "./server.e2e-ws-harness.js";
import {
  agentCommandMock,
  installGatewayTestHooks,
  prepareGatewayReplyRuntimeForTest,
} from "./test-helpers.js";

let harness: GatewayServerHarness;
let kernel: Awaited<ReturnType<typeof captureGatewayKernel>>;
installGatewayTestHooks({
  scope: "suite",
  setup: async () => {
    const cfg = await captureRuntimeConfigAsyncReader()();
    await writeConfigFile({
      ...cfg,
      tools: {
        ...cfg.tools,
        sessions: { visibility: "all" },
        message: { actions: { allow: ["send", "send_and_run"] } },
      },
    });
    kernel = await captureGatewayKernel(async () => {
      harness = await startGatewayServerHarness();
    });
  },
  cleanup: async () => harness?.close(),
});

it("posts once, admits one distinct target input and automatically delivers its deterministic final to that room", async () => {
  const agentId = "main",
    channel = "nextcloud-talk",
    accountId = "default";
  const target = "nextcloud-talk:reviewroom",
    origin = "nextcloud-talk:originroom";
  const sourceKey = "agent:main:nextcloud-talk:group:originroom",
    targetKey = "agent:main:nextcloud-talk:group:reviewroom";
  const sourceId = "sender-window",
    targetId = "receiver-window";
  const question = "Review the synthetic agenda.",
    answer = "The fixture agenda is ready.";
  const writes: Array<{ to: string; text: string }> = [];
  const plugin = {
    ...createChannelTestPluginBase({
      id: channel,
      capabilities: { chatTypes: ["group"], roomHandoff: true },
    }),
    outbound: {
      deliveryMode: "direct" as const,
      sendText: async ({ to, text }: { to: string; text: string }) => {
        writes.push({ to, text });
        return { channel, messageId: String(writes.length) };
      },
    },
    messaging: {
      normalizeTarget: (value: string) =>
        value.startsWith(channel + ":") ? value : channel + ":" + value,
      targetResolver: { looksLikeId: () => true },
    },
  };
  registerMessageChannel(plugin);
  await prepareGatewayReplyRuntimeForTest();
  const context = kernel.gatewayRequestContext,
    cfg = context.getRuntimeConfig();
  const scope = await prepareConversationRegistryScope({ agentId, config: cfg });
  for (const [sessionKey, sessionId, to] of [
    [sourceKey, sourceId, origin],
    [targetKey, targetId, target],
  ] as const) {
    await replaceSessionEntry(
      { ...scope, sessionKey },
      {
        sessionId,
        updatedAt: 1,
        chatType: "group",
        delivery: {
          kind: "external",
          route: { channel, accountId, target: { to } },
          context: { channel, accountId, to },
          origin: { provider: channel, accountId, chatType: "group", to },
        },
      },
    );
  }
  agentCommandMock.mockReset();
  agentCommandMock.mockImplementationOnce(async (input) => {
    const opts = input as AgentCommandOpts;
    expect(opts.sessionKey).toBe(targetKey);
    expect(writes).toEqual([{ to: target, text: question }]);
    expect(opts.message).toContain(question);
    await opts.onExecutionStarted?.();
    await expectDefined(opts.userTurnTranscriptRecorder, "target turn recorder").persistApproved();
    return await deliverAgentCommandResult({
      cfg,
      opts,
      deps: {},
      runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
      outboundSession: { key: targetKey, agentId },
      sessionEntry: undefined,
      preparedPlugin: plugin,
      payloads: [{ text: answer }],
      result: { payloads: [{ text: answer }], meta: { durationMs: 1 } },
    });
  });
  const run = createOperationalRunInstanceRef("source-room-handoff");
  const grant = claimAgentRunDelegatedAuthority(run);
  const source = {
    currentChannelProvider: channel,
    currentChannelId: origin,
    currentChatType: "group" as const,
  };
  const token = mintMessageActionTurnCapability({
    agentId,
    sessionKey: sourceKey,
    sessionId: sourceId,
    runId: run.runId,
    requesterAccountId: accountId,
    toolContext: source,
  });
  const invoke = () =>
    withGatewayToolCallerIdentity(
      {
        agentId,
        sessionKey: sourceKey,
        operationalRunInstance: run,
        gatewayContextResolver: () => context,
        assertToolAllowed: () => {},
        receiptAuthority: () => {
          if (!validateAgentRunDelegatedAuthority(grant)) throw Error("source ended");
        },
      },
      async () => {
        const result = await createMessageTool({
          ...source,
          agentId,
          agentSessionKey: sourceKey,
          sessionId: sourceId,
          runId: run.runId,
          config: cfg,
          agentAccountId: accountId,
          messageActionTurnCapability: token,
        }).execute("room-call", {
          action: "send_and_run",
          target,
          message: question,
          requestId: "agenda-1",
        });
        return result.details;
      },
    );
  try {
    expect(await invoke()).toMatchObject({ post: "confirmed", turn: "accepted", final: "pending" });
    await vi.waitFor(
      () =>
        expect(writes).toEqual([
          { to: target, text: question },
          { to: target, text: answer },
        ]),
      { timeout: 15_000 },
    );
    await expect
      .poll(invoke, { timeout: 15_000 })
      .toMatchObject({ post: "confirmed", turn: "accepted", final: "delivered" });
    expect(agentCommandMock).toHaveBeenCalledTimes(1);
    expect(writes).toHaveLength(2);
  } finally {
    revokeMessageActionTurnCapability(token);
    releaseAgentRunDelegatedAuthority(grant);
  }
});
