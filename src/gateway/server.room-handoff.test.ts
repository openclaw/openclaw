import { expectDefined } from "@openclaw/normalization-core/expect";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { createOperationalRunInstanceRef } from "../agents/admitted-run-context.js";
import { deliverAgentCommandResult } from "../agents/command/delivery.js";
import type { AgentCommandOpts } from "../agents/command/types.js";
import { withGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { createMessageTool } from "../agents/tools/message-tool-execution.js";
import { registerMessageChannel } from "../agents/tools/message-tool-execution.test-support.js";
import type { ChannelPlugin } from "../channels/plugins/types.public.js";
import { captureRuntimeConfigAsyncReader, writeConfigFile } from "../config/config.js";
import {
  beginConversationDeliveryOperation,
  getConversationDeliveryOperation,
  markConversationDeliverySent,
} from "../config/sessions/conversation-delivery-store.js";
import {
  prepareConversationRegistryScope,
  resolveCurrentConversationByDelivery,
} from "../config/sessions/conversation-registry.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { stageSessionPendingInput } from "../config/sessions/session-accessor.pending-inputs.js";
import {
  claimAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
  validateAgentRunDelegatedAuthority,
} from "../infra/agent-run-registry.js";
import { PlatformMessageNotDispatchedError } from "../infra/outbound/deliver-types.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { createChannelTestPluginBase } from "../test-utils/channel-plugins.js";
import { createAgentPreacceptRefusal } from "./agent-turn/agent-admission-refusal.js";
import { waitForAgentJob } from "./agent-turn/agent-job.js";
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
        message: {
          actions: { allow: ["send", "send_and_run"] },
          crossContext: {
            marker: { enabled: true, prefix: "source-prefix: ", suffix: " :source-end" },
          },
        },
      },
    });
    kernel = await captureGatewayKernel(async () => {
      harness = await startGatewayServerHarness();
    });
  },
  cleanup: async () => harness?.close(),
});

it("completes a claimed handoff across a neutral config reload and source capability expiry without replaying it", async () => {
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
  const marked = (text: string) => "source-prefix: " + text + " :source-end";
  const rejectedText = "Reject this synthetic post.";
  let rejectedAttempts = 0;
  let lostAttempts = 0;
  const stoppedText = "Stop this destination after the post.";
  const lostText = "Lose this acknowledgment.";
  let multipleAccounts = false;
  let verified = true;
  let unavailable = false;
  const writes: Array<{ to: string; text: string }> = [];
  const { nextcloudTalkPlugin } = await loadBundledPluginFacade<{
    nextcloudTalkPlugin: ChannelPlugin;
  }>({
    pluginId: channel,
    artifactBasename: "api.js",
  });
  const plugin = {
    ...createChannelTestPluginBase({
      id: channel,
      capabilities: nextcloudTalkPlugin.capabilities,
      config: { listAccountIds: () => (multipleAccounts ? [accountId, "extra"] : [accountId]) },
    }),
    messaging: {
      ...nextcloudTalkPlugin.messaging,
      verifyRoomHandoffGroup: async ({ target: address }: { target: string }) => {
        if (unavailable) {
          throw new Error("Room lookup unavailable");
        }
        return address === origin || (address === target && verified);
      },
    },
    outbound: {
      deliveryMode: "direct" as const,
      sendText: async ({
        to,
        text,
        roomHandoff,
      }: {
        to: string;
        text: string;
        roomHandoff?: true;
      }) => {
        expect(roomHandoff).toBe(text === answer ? undefined : true);
        if (text === marked(lostText)) {
          lostAttempts += 1;
          throw new Error("connection closed after dispatch");
        }
        if (text === marked(rejectedText)) {
          rejectedAttempts += 1;
          throw new PlatformMessageNotDispatchedError("permanent fixture refusal", {
            cause: undefined,
            retryable: false,
          });
        }
        writes.push({ to, text });
        if (text === marked(stoppedText)) {
          sessionChanges.emit({ agentId, sessionKey: targetKey, factsInvalidated: true });
        }
        if (text === marked(question)) {
          expect(revokeMessageActionTurnCapability(token)).toBe(true);
          sessionChanges.emit({ all: true, scope: "config" });
        }
        return { channel, messageId: String(writes.length) };
      },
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
  const address = { channel, accountId, target };
  const initialBinding = await resolveCurrentConversationByDelivery(scope, address);
  const initialRoom = expectDefined(
    initialBinding.ambiguous ? undefined : initialBinding.conversation,
    "expected one unambiguous initial Talk room",
  );
  const operationId =
    "room-post-" + sha256Hex(JSON.stringify([agentId, sourceKey, sourceId, "agenda-1"]));
  await beginConversationDeliveryOperation(scope, {
    operationId,
    operationKind: "send",
    conversationRef: initialRoom.conversationRef,
    sourceSessionKey: sourceKey,
    message: question,
  });
  await markConversationDeliverySent(scope, operationId, "ordinary");
  const pending = createDeferred();
  const finish = createDeferred();
  let targetRunId: string | undefined;
  agentCommandMock.mockReset();
  agentCommandMock.mockImplementationOnce(async (input) => {
    const opts = input as AgentCommandOpts;
    targetRunId = opts.runId;
    expect(opts.sessionKey).toBe(targetKey);
    expect(writes).toEqual([{ to: target, text: marked(question) }]);
    expect(opts.message).toContain(question);
    expect(opts.message).not.toContain("source-prefix");
    await opts.onExecutionStarted?.();
    await expectDefined(opts.userTurnTranscriptRecorder, "target turn recorder").persistApproved();
    pending.resolve();
    await finish.promise;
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
  const mint = () =>
    mintMessageActionTurnCapability({
      agentId,
      sessionKey: sourceKey,
      sessionId: sourceId,
      runId: run.runId,
      requesterAccountId: accountId,
      toolContext: source,
    });
  let token = mint();
  const invoke = (message = question, requestId = "agenda-1") =>
    withGatewayToolCallerIdentity(
      {
        agentId,
        sessionKey: sourceKey,
        operationalRunInstance: run,
        gatewayContextResolver: () => context,
        assertToolAllowed: () => {},
        receiptAuthority: () => {
          if (!validateAgentRunDelegatedAuthority(grant)) {
            throw new Error("source ended");
          }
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
          action: "send",
          run: true,
          target,
          message,
          requestId,
        });
        return result.details;
      },
    );
  try {
    expect(await invoke()).toMatchObject({ post: "confirmed", turn: "accepted", final: "pending" });
    await pending.promise;
    expect(await invoke()).toMatchObject({ post: "not_attempted", turn: "not_started" });
    token = mint();
    expect(await invoke()).toMatchObject({ post: "confirmed", turn: "accepted", final: "pending" });
    expect(writes).toHaveLength(1);
    finish.resolve();
    await vi.waitFor(
      () =>
        expect(writes).toEqual([
          { to: target, text: marked(question) },
          { to: target, text: answer },
        ]),
      { timeout: 15_000 },
    );
    await expect(
      waitForAgentJob({
        runId: expectDefined(targetRunId, "admitted target run"),
        source: "agent",
        timeoutMs: 15_000,
      }),
    ).resolves.toMatchObject({ status: "ok" });
    expect(await resolveCurrentConversationByDelivery(scope, address)).toMatchObject({
      conversation: {
        conversationRef: initialRoom.conversationRef,
        sessionId: targetId,
        sessionKey: targetKey,
        target,
      },
    });

    expect(await invoke()).toEqual({
      requestId: "agenda-1",
      post: "confirmed",
      turn: "accepted",
      final: "delivered",
    });
    expect(await getConversationDeliveryOperation(scope, operationId)).toMatchObject({
      status: "sent",
      platformMessageId: "ordinary",
    });
    expect(await invoke("Different agenda", "agenda-1")).toMatchObject({
      reason: "request_id_conflict",
      post: "not_attempted",
      turn: "not_started",
      nextStep: expect.stringContaining("original target and text"),
    });
    multipleAccounts = true;
    expect(await invoke(question, "multiple")).toMatchObject({
      post: "not_attempted",
      turn: "not_started",
      reason: "room_single_account_required",
      nextStep: expect.stringContaining("ordinary send"),
    });
    multipleAccounts = false;
    unavailable = true;
    expect(await invoke(question, "unavailable")).toMatchObject({
      post: "not_attempted",
      turn: "not_started",
      reason: "room_lookup_unavailable",
      nextStep: expect.stringContaining("Retry later with the same request ID"),
    });
    unavailable = false;
    verified = false;
    expect(await invoke(question, "unverified")).toMatchObject({
      post: "not_attempted",
      turn: "not_started",
      reason: "room_group_unverified",
      nextStep: expect.stringContaining("operator to check the channel's API credentials"),
    });
    verified = true;
    const stopped = await invoke(stoppedText, "stopped");
    expect(stopped).toMatchObject({
      post: "confirmed",
      turn: "not_started",
      final: "not_started",
      reason: "admission_refused",
      nextStep: expect.stringContaining("visible"),
    });
    const stoppedPost =
      "room-post-" + sha256Hex(JSON.stringify([agentId, sourceKey, sourceId, "stopped"]));
    const stoppedRun =
      "room-run-" +
      sha256Hex(JSON.stringify([stoppedPost, initialRoom.conversationRef, targetKey, targetId]));
    const cancelled = expectDefined(
      await stageSessionPendingInput(
        { ...scope, sessionKey: targetKey, sessionId: targetId },
        {
          runId: stoppedRun,
          message: {
            role: "user",
            content: stoppedText,
            timestamp: Date.now(),
            idempotencyKey: stoppedRun + ":user",
          },
          assertCurrent: () => {},
        },
      ),
      "retained preaccept input",
    );
    cancelled.finish("cancelled", "policy-refused");
    await cancelled.settled?.();
    expect(await invoke(stoppedText, "stopped")).toEqual(stopped);
    const rejected = {
      post: "rejected",
      turn: "not_started",
      final: "not_started",
      nextStep: expect.stringContaining("bot can post"),
    };
    expect(await invoke(rejectedText, "rejected")).toMatchObject({
      ...rejected,
      reason: "post_rejected",
    });
    const refusedReplay = await invoke(rejectedText, "rejected");
    expect(refusedReplay).toMatchObject(rejected);
    expect(refusedReplay).toMatchObject({
      nextStep: expect.stringContaining("rejected or interrupted"),
    });
    expect(rejectedAttempts).toBe(1);
    const lost = {
      post: "unknown",
      turn: "not_started",
      nextStep: expect.stringContaining("Do not create a new ID"),
    };
    expect(await invoke(lostText, "lost")).toMatchObject(lost);
    expect(await invoke(lostText, "lost")).toMatchObject(lost);
    expect(lostAttempts).toBe(1);
    context.dedupe.clear();
    expect(await invoke()).toMatchObject({
      post: "confirmed",
      turn: "accepted",
      final: "unknown",
      reason: "final_unconfirmed",
      nextStep: expect.stringContaining("do not resend"),
    });
    expect(await invoke(stoppedText, "stopped")).toMatchObject({
      post: "confirmed",
      turn: "unknown",
      final: "unknown",
    });

    expect(agentCommandMock).toHaveBeenCalledTimes(1);
    expect(writes).toHaveLength(3);
  } finally {
    finish.resolve();
    revokeMessageActionTurnCapability(token);
    releaseAgentRunDelegatedAuthority(grant);
  }
});

it("does not publish a room refusal when preaccept cleanup fails", async () => {
  const refused = vi.fn();
  const emitAcceptance = vi.fn();
  const reject = createAgentPreacceptRefusal(
    { releaseUnacceptedReservation: () => false, io: { emitAcceptance } },
    async () => {
      throw new Error("cleanup failed");
    },
    refused,
  );
  await expect(
    reject({ code: "UNAVAILABLE", message: "unavailable" }, new Error("input failure")),
  ).rejects.toThrow("cleanup failed");
  expect(refused).not.toHaveBeenCalled();
  expect(emitAcceptance).toHaveBeenCalledOnce();
});
