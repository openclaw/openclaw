import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayClientRequestError } from "../../../packages/gateway-client/src/request-error.js";
import {
  ErrorCodes,
  GatewayErrorDetailCodes,
} from "../../../packages/gateway-protocol/src/gateway-error-details.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { projectEmbeddedMessageDeliveryFact } from "../../agents/embedded-agent-message-delivery.js";
import { jsonResult } from "../../agents/tools/common.js";
import { createMessageTool } from "../../agents/tools/message-tool-execution.js";
import { prepareMessageActionAccount } from "../../agents/tools/message-tool-scheduled-execution.js";
import { chunkText } from "../../auto-reply/chunk.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import { formatMessageCliText } from "../../commands/message-format.js";
import type { OpenClawConfig } from "../../config/config.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import {
  mintMessageActionTurnCapability,
  revokeMessageActionTurnCapability,
} from "../../gateway/message-action-turn-capability.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import {
  createChannelTestPluginBase,
  createOutboundTestPlugin,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { createTempHomeEnv, type TempHomeEnv } from "../../test-utils/temp-home.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../../utils/message-channel.js";
import {
  resolveMessageActionOutcome,
  type MessageActionInput,
  type MessageActionResult,
} from "./message-action-contracts.js";
import { MessageActionDeniedError } from "./message-action-denial.js";
import { runMessageAction } from "./message-action-runner.js";
import { workspaceConfig, workspaceTestPlugin } from "./message-action-runner.test-support.js";
import type { OutboundGatewayRequest } from "./message-gateway-options.js";

const channel = "broadcast-test";
const gateway = {
  clientName: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
  mode: GATEWAY_CLIENT_MODES.BACKEND,
};
const notAttempted = { ok: false, attempted: false };
const stoppedAfterFirst = [
  { to: "first", ok: true },
  { to: "second", ...notAttempted },
  { to: "third", ...notAttempted },
];
function setPlugin(plugin: ChannelPlugin) {
  setActivePluginRegistry(createTestRegistry([{ pluginId: plugin.id, plugin, source: "test" }]));
}
function registerPlugin(outbound: ChannelPlugin["outbound"], actions?: ChannelPlugin["actions"]) {
  const plugin: ChannelPlugin = {
    ...createChannelTestPluginBase({ id: channel }),
    messaging: { targetResolver: { looksLikeId: () => true } },
    outbound,
    actions,
  };
  setPlugin(plugin);
}
type Actions = NonNullable<ChannelPlugin["actions"]>;
function registerNative(
  handleAction: Actions["handleAction"],
  actions: Partial<Omit<Actions, "describeMessageTool" | "handleAction">> = {},
) {
  registerPlugin(
    {
      deliveryMode: "direct",
      sendText: async () => {
        throw new Error("native action bypassed");
      },
    },
    {
      describeMessageTool: () => ({ actions: ["send"] }),
      supportsAction: ({ action }) => action === "send",
      handleAction,
      ...actions,
    },
  );
}
function broadcast(input: Omit<Partial<MessageActionInput>, "cfg" | "action">) {
  return runMessageAction({
    cfg: {},
    action: "broadcast",
    ...input,
    params: { channel, targets: ["first", "second", "third"], message: "hello", ...input.params },
  });
}
function expectResults(result: MessageActionResult, results: Record<string, unknown>[]) {
  expect(result).toMatchObject({ kind: "broadcast", payload: { results } });
  if (result.kind !== "broadcast") {
    throw new Error("Expected broadcast result");
  }
  return result.payload.results;
}
function cancellationGate(sentBeforeError?: true) {
  const entered = createDeferred();
  const release = createDeferred();
  const gate = {
    current: true,
    assertCurrent: () => {
      if (!gate.current) {
        throw Object.assign(new Error("current action canceled"), {
          name: "AbortError",
          ...(sentBeforeError ? { sentBeforeError } : {}),
        });
      }
    },
    async wait() {
      entered.resolve();
      await release.promise;
    },
    async cancel() {
      await entered.promise;
      gate.current = false;
      release.resolve();
    },
  };
  return gate;
}
async function canceledBroadcast(
  gate: ReturnType<typeof cancellationGate>,
  input: Parameters<typeof broadcast>[0],
) {
  const pending = broadcast({ ...input, assertDirectAdapterHandoff: gate.assertCurrent });
  await gate.cancel();
  return pending;
}

describe("broadcast send outcomes through native actions", () => {
  const messageToolConfig: OpenClawConfig = {};
  let tempHome: TempHomeEnv;
  beforeAll(async () => {
    tempHome = await createTempHomeEnv("openclaw-broadcast-outcomes-");
    setRuntimeConfigSnapshot(messageToolConfig);
  });
  afterEach(resetPluginRuntimeStateForTest);
  afterAll(async () => {
    await tempHome.restore();
    clearRuntimeConfigSnapshot();
  });

  it.each([
    {
      targets: ["queued", "also-queued"],
      summary: "0/2 succeeded, 2 pending, 0 failed",
      ok: true,
      partial: false,
    },
    {
      targets: ["held", "sent"],
      summary: "1/2 succeeded, 1 pending, 0 failed",
      ok: true,
      partial: true,
    },
    {
      targets: ["queued", "sent"],
      summary: "1/2 succeeded, 1 pending, 0 failed",
      ok: true,
      partial: true,
    },
    {
      targets: ["queued", "sent", "failed"],
      summary: "1/3 succeeded, 1 pending, 1 failed",
      ok: false,
      partial: true,
    },
  ])("preserves pending delivery for $targets", async ({ targets, summary, ok, partial }) => {
    registerPlugin({ deliveryMode: "gateway" });
    const result = await broadcast({
      params: { targets },
      gateway: {
        ...gateway,
        request: async <T>(request: OutboundGatewayRequest): Promise<T> => {
          const params = request.params;
          const to = params && typeof params === "object" && "to" in params ? params.to : undefined;
          if (to === "sent") {
            return { messageId: "confirmed-send" } as T;
          }
          throw new GatewayClientRequestError({
            code: ErrorCodes.UNAVAILABLE,
            message:
              to === "failed" ? "provider rejected the message" : "Connection is reconnecting",
            ...(to === "failed"
              ? {}
              : to === "held"
                ? { details: { reason: "REVIEW_PENDING", reviewId: "a".repeat(64) } }
                : { details: { code: GatewayErrorDetailCodes.OUTBOUND_DELIVERY_QUEUED } }),
          });
        },
      },
    });
    expect(result.kind).toBe("broadcast");
    if (result.kind !== "broadcast") {
      throw new Error("Expected broadcast result");
    }
    const rows = result.payload.results;
    expect(rows[0]).toMatchObject({
      ok: true,
      payload: {
        status: targets[0] === "held" ? "review_pending" : "delivery_queued",
        delivered: false,
      },
    });
    expect(rows[0]?.result).toBeUndefined();
    expect(resolveMessageActionOutcome(result).ok).toBe(ok);
    const output = formatMessageCliText(result).join("\n");
    expect(output).toContain(summary);
    expect(output).toContain("Do not resend");
    expect(output).not.toContain("Broadcast complete");
    if (!ok) {
      expect(output).toContain("provider rejected the message");
    }
    if (partial) {
      expect(projectEmbeddedMessageDeliveryFact(result)).toMatchObject({
        status: "settled",
        partialDelivery: true,
      });
    } else {
      expect(projectEmbeddedMessageDeliveryFact(result)).toBeUndefined();
    }
  });

  it.each([
    { name: "partial send", sentBeforeError: true, error: "current action canceled" },
    { name: "policy denial", sentBeforeError: undefined, error: "target policy denied" },
  ] as const)("keeps completed results on cancellation during a $name", async (scenario) => {
    const gate = cancellationGate(scenario.sentBeforeError);
    const handled: string[] = [],
      dispatched: string[] = [],
      denied: string[] = [];
    registerNative(async ({ params, assertDirectAdapterHandoff, onPlatformSendDispatch }) => {
      const target = String(params.to);
      handled.push(target);
      if (target === "first" || scenario.sentBeforeError) {
        await onPlatformSendDispatch?.();
        dispatched.push(target);
      }
      if (target === "first") {
        return jsonResult({ ok: true, messageId: "sent-first" });
      }
      await gate.wait();
      if (!scenario.sentBeforeError) {
        throw new MessageActionDeniedError(scenario.error, "target_policy_denied", "target:policy");
      }
      assertDirectAdapterHandoff?.();
      await onPlatformSendDispatch?.();
      dispatched.push(target);
      return jsonResult({ ok: true, messageId: `sent-${target}` });
    });
    const result = await canceledBroadcast(gate, {
      onActionDenied: (err) => denied.push(err.message),
    });
    expect(handled).toEqual(["first", "second"]);
    expect(dispatched).toEqual(scenario.sentBeforeError ? ["first", "second"] : ["first"]);
    const rows = expectResults(result, [
      { to: "first", ok: true, payload: { ok: true, messageId: "sent-first" } },
      { to: "second", ok: false, error: scenario.error },
      { to: "third", ...notAttempted },
    ]);
    expect(rows[1]?.sentBeforeError).toBe(scenario.sentBeforeError);
    expect(rows[1]?.attempted).toBeUndefined();
    expect(denied).toEqual(scenario.sentBeforeError ? [] : [scenario.error]);
    expect(formatMessageCliText(result).join("\n")).toContain(
      "Broadcast incomplete (1/3 succeeded, 1 failed, 1 not attempted)",
    );
  });

  it.each([false, true])(
    "fences the final core Gateway handoff after a queued=%s send",
    async (queued) => {
      const gate = cancellationGate();
      const targets: string[] = [];
      registerPlugin({ deliveryMode: "gateway" });
      const result = await canceledBroadcast(gate, {
        gateway: {
          ...gateway,
          request: async <T>(request: OutboundGatewayRequest): Promise<T> => {
            const params = request.params;
            const target = String(
              params && typeof params === "object" && "to" in params ? params.to : "",
            );
            targets.push(target);
            if (queued) {
              await gate.wait();
              throw new GatewayClientRequestError({
                code: ErrorCodes.UNAVAILABLE,
                message: "Connection is reconnecting",
                details: { code: GatewayErrorDetailCodes.OUTBOUND_DELIVERY_QUEUED },
              });
            }
            return { messageId: `sent-${target}` } as T;
          },
        },
        onPlatformSendDispatch: async () => {
          if (!queued && targets.length > 0) {
            await gate.wait();
          }
        },
      });
      expectResults(result, stoppedAfterFirst);
      expect(targets).toEqual(["first"]);
    },
  );

  it.each(["local", "gateway"] as const)("fences the final %s action handoff", async (mode) => {
    const gate = cancellationGate();
    const handled: string[] = [];
    const retireAfterFirst = () => {
      if (handled.length === 1) {
        gate.current = false;
      }
    };
    registerNative(
      async ({ params }) => {
        if (mode === "gateway") {
          throw new Error("Gateway action ran locally");
        }
        handled.push(String(params.to));
        return jsonResult({ ok: true, messageId: `sent-${String(params.to)}` });
      },
      mode === "local"
        ? {
            supportsAction: ({ action }) => {
              retireAfterFirst();
              return action === "send";
            },
          }
        : {
            resolveExecutionMode: ({ action }) => {
              retireAfterFirst();
              return action === "send" ? "gateway" : "local";
            },
          },
    );
    const result = await broadcast({
      ...(mode === "gateway"
        ? {
            gateway: {
              ...gateway,
              request: async <T>(): Promise<T> => {
                handled.push("request");
                return { ok: true, messageId: `sent-${handled.length}` } as T;
              },
            },
          }
        : {}),
      assertDirectAdapterHandoff: gate.assertCurrent,
    });
    expect(handled).toEqual(mode === "local" ? ["first"] : ["request"]);
    expectResults(result, stoppedAfterFirst);
  });

  it.each([false, true])("fences core delivery (partial send: %s)", async (partial) => {
    const gate = cancellationGate();
    let insideAdapter = false;
    const transported: string[] = [];
    registerPlugin({
      deliveryMode: "direct",
      ...(partial ? { chunker: chunkText, chunkerMode: "text" as const, textChunkLimit: 2 } : {}),
      sendText: async (context) => {
        insideAdapter = true;
        try {
          await context.onPlatformSendDispatch?.();
          transported.push(context.to);
          return {
            channel,
            messageId:
              partial && context.to === "second" ? "unknown" : `sent-${context.to}-${context.text}`,
          };
        } finally {
          insideAdapter = false;
        }
      },
    });
    const result = await canceledBroadcast(gate, {
      params: {
        message: partial ? "abcd" : "hello",
        bestEffort: partial ? undefined : true,
      },
      onPlatformSendDispatch: async () => {
        if (
          (partial
            ? transported.filter((target) => target === "second").length === 1
            : transported.length > 0) &&
          !insideAdapter
        ) {
          await gate.wait();
        }
      },
    });
    expectResults(result, [
      { to: "first", ok: true },
      {
        to: "second",
        ok: false,
        ...(partial ? { sentBeforeError: true } : { attempted: false }),
      },
      { to: "third", ...notAttempted },
    ]);
    expect(transported).toEqual(partial ? ["first", "first", "second"] : ["first"]);
  });

  it("retains an uncertain first core delivery", async () => {
    const gate = cancellationGate();
    const attempted: string[] = [];
    registerPlugin({
      deliveryMode: "direct",
      sendText: async (context) => {
        attempted.push(context.to);
        await context.onPlatformSendDispatch?.();
        await gate.wait();
        throw new Error("provider result unknown");
      },
    });
    const result = await canceledBroadcast(gate, {
      params: { targets: ["first", "second"], bestEffort: true },
    });
    expectResults(result, [
      { to: "first", ok: false, error: "provider result unknown", sentBeforeError: true },
      { to: "second", ...notAttempted },
    ]);
    expect(attempted).toEqual(["first"]);
  });

  it("rejects cancellation with no accepted targets", async () => {
    const gate = cancellationGate();
    const handled: string[] = [];
    registerNative(async ({ params }) => {
      handled.push(String(params.to));
      await gate.wait();
      return jsonResult({ ok: false, error: "provider rejected message" });
    });
    const pending = canceledBroadcast(gate, {
      params: { targets: ["first", "second"] },
    });
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(handled).toEqual(["first"]);
  });

  it("retains accepted message-tool results after cancellation", async () => {
    const entered = createDeferred(),
      release = createDeferred();
    registerNative(async ({ params, onPlatformSendDispatch }) => {
      const target = String(params.to);
      await onPlatformSendDispatch?.();
      if (target === "second") {
        entered.resolve();
        await release.promise;
      }
      return jsonResult({ ok: true, messageId: `sent-${target}` });
    });
    const identity = {
      agentId: "main",
      runId: "broadcast-cancel-tool",
      sessionKey: "agent:main:broadcast-cancel-tool",
      sessionId: "broadcast-cancel-tool-session",
    };
    const capability = mintMessageActionTurnCapability(identity);
    try {
      const tool = createMessageTool({
        ...identity,
        agentSessionKey: identity.sessionKey,
        messageActionTurnCapability: capability,
        config: messageToolConfig,
      });
      const pending = tool.execute("broadcast-cancel-call", {
        action: "broadcast",
        channel,
        targets: ["first", "second", "third"],
        message: "hello",
      });
      await entered.promise;
      revokeMessageActionTurnCapability(capability);
      release.resolve();
      expect((await pending).details).toMatchObject({
        results: [
          { to: "first", ok: true },
          { to: "second", ok: true },
          { to: "third", ...notAttempted },
        ],
        messageDelivery: { status: "settled", partialDelivery: true },
      });
    } finally {
      revokeMessageActionTurnCapability(capability);
    }
  });

  it("keeps per-target idempotency keys stable", async () => {
    const attempts: string[][] = [[], []];
    let invocation = 0;
    registerNative(async ({ params }) => {
      attempts[invocation]?.push(String(params.idempotencyKey));
      return jsonResult({ ok: true, messageId: params.to });
    });
    const send = () =>
      broadcast({
        params: { targets: ["first", "second"], idempotencyKey: "broadcast-root" },
        messageActionAuthorization: {
          scheduled: { policy: { version: 1, mode: "trusted" }, assertCurrent: () => {} },
        },
      });
    expect(resolveMessageActionOutcome(await send()).ok).toBe(true);
    invocation = 1;
    await send();
    expect(new Set(attempts[0]).size).toBe(2);
    expect(attempts[1]).toEqual(attempts[0]);
  });
  it("delivers media captions through core send", async () => {
    const receipt = { channel: "testchat", messageId: "m1", chatId: "c1" };
    const sendMedia = vi.fn().mockResolvedValue(receipt);
    const plugin = createOutboundTestPlugin({
      id: "testchat",
      outbound: {
        deliveryMode: "direct",
        sendText: vi.fn().mockResolvedValue({ ...receipt, messageId: "t1" }),
        sendMedia,
      },
    });
    setPlugin(plugin);
    await runMessageAction({
      cfg: { channels: { testchat: { enabled: true } } } as OpenClawConfig,
      action: "send",
      params: {
        channel: "testchat",
        target: "channel:abc",
        media: "https://example.com/cat.png",
        caption: "caption-only text",
      },
      dryRun: false,
    });

    expect(sendMedia).toHaveBeenCalledOnce();
    expect(sendMedia).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "caption-only text",
        mediaUrl: "https://example.com/cat.png",
      }),
    );
  });
  const sourceInput = {
    cfg: {},
    action: "send",
    params: { message: "telegram reply" },
    sessionKey: "agent:main:telegram:direct:123456789",
    sourceReplyDeliveryMode: "message_tool_only",
  } as const;
  const explicitRoute = (allowAcrossProviders: boolean, options: Partial<MessageActionInput>) =>
    runMessageAction({
      ...sourceInput,
      cfg: {
        ...workspaceConfig,
        tools: { message: { crossContext: { allowAcrossProviders } } },
      },
      params: { channel: "workspace", target: "#C12345678", message: "hello from codex" },
      toolContext: { currentChannelProvider: "webchat" },
      sessionKey: "agent:main:main",
      ...options,
    });
  function expectInternalReply(result: MessageActionResult, text: string) {
    expect(result).toMatchObject({
      kind: "send",
      channel: "webchat",
      to: "current-run",
      handledBy: "internal-source",
      dryRun: false,
      payload: { deliveryStatus: "sent", sourceReplySink: "internal-ui", sourceReply: { text } },
    });
    if (result.kind !== "send") {
      throw new Error("Expected send result");
    }
    expect(result.toolResult?.details).toMatchObject({
      sourceReply: { text },
      message: text,
      sourceReplyDeliveryMode: "message_tool_only",
    });
    expect(result.toolResult?.content).toEqual([
      {
        type: "text",
        text: "Sent visible reply to the current source conversation via internal-ui.",
      },
    ]);
    expect(JSON.stringify(result.toolResult?.content)).not.toContain(text);
  }
  describe("action-only message routing", () => {
    const room = "group:42";
    const provider = "group-chat";
    const toolContext = {
      currentChannelProvider: provider,
      currentChannelId: "42",
      currentMessagingTarget: room,
    };
    const cfg: OpenClawConfig = {
      channels: { [provider]: { enabled: true }, archive: { enabled: true } },
    };

    function installChannels() {
      const receive = vi.fn(async () => jsonResult({ ok: true, messageId: "delivered" }));
      const archive = vi.fn(async () => jsonResult({ ok: true, messageId: "other" }));
      function plugin(id: string, handleAction: Actions["handleAction"]): ChannelPlugin {
        return {
          ...createChannelTestPluginBase({ id, capabilities: { chatTypes: ["group"] } }),
          messaging: { targetResolver: { looksLikeId: () => true } },
          actions: {
            describeMessageTool: () => ({ actions: id === provider ? ["send"] : ["read"] }),
            supportsAction: ({ action }) => action === (id === provider ? "send" : "read"),
            handleAction,
          },
        };
      }
      setActivePluginRegistry(
        createTestRegistry([
          { pluginId: provider, plugin: plugin(provider, receive), source: "test" },
          { pluginId: "archive", plugin: plugin("archive", archive), source: "test" },
        ]),
      );
      return { receive, archive };
    }

    it("delivers an implicit group reply once through the current action handler", async () => {
      const { receive, archive } = installChannels();
      const result = await runMessageAction({
        ...sourceInput,
        cfg,
        sessionKey: "agent:main:group-chat:group:42",
        toolContext,
        params: { message: "hello" },
      });
      expect(result).toMatchObject({
        kind: "send",
        handledBy: "plugin",
        channel: provider,
        to: room,
      });
      expect(receive).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ action: "send", params: expect.objectContaining({ to: room }) }),
      );
      expect(archive).not.toHaveBeenCalled();
    });

    it("keeps the current group fallback for an unavailable channel", async () => {
      const { receive } = installChannels();
      const result = await runMessageAction({
        cfg,
        action: "send",
        toolContext,
        params: { channel: "missing-provider", target: room, message: "hello" },
      });
      expect(result).toMatchObject({
        kind: "send",
        handledBy: "plugin",
        channel: provider,
        to: room,
      });
      expect(receive).toHaveBeenCalledOnce();
    });

    it("does not redirect a declined send to the current group", async () => {
      const { receive, archive } = installChannels();
      const outcome = await runMessageAction({
        cfg,
        action: "send",
        toolContext,
        params: { channel: "archive", target: room, message: "hello" },
      }).catch((error: unknown) => error);
      expect(archive).not.toHaveBeenCalled();
      expect(receive.mock.calls.length, "unexpected delivery to current group").toBe(0);
      expect(outcome).toEqual(new Error("Message action send not supported for channel archive."));
    });

    it("rejects an implicit send declined by the current group instead of reporting private success", async () => {
      const { receive, archive } = installChannels();
      await expect(
        runMessageAction({
          ...sourceInput,
          cfg,
          sessionKey: "agent:main:archive:group:42",
          toolContext: { ...toolContext, currentChannelProvider: "archive" },
          params: { message: "hello" },
        }),
      ).rejects.toThrow("Message action send not supported for channel archive.");
      expect(archive).not.toHaveBeenCalled();
      expect(receive).not.toHaveBeenCalled();
    });

    it("keeps the selected action-only provider during explicit account preflight", async () => {
      installChannels();
      const params = { channel: provider, target: room, accountId: "default", message: "hello" };
      await prepareMessageActionAccount({
        cfg,
        params,
        action: "send",
        requestedChannel: params.channel,
        requestedAccountId: params.accountId,
        hasChannelTurnContext: true,
        toolContext: { ...toolContext, currentChannelProvider: "archive" },
      });
      expect(params).toMatchObject({ channel: provider });
    });
  });

  describe("runMessageAction send validation", () => {
    beforeEach(() => {
      setPlugin(workspaceTestPlugin);
    });

    it.each([
      { provider: "webchat", sessionKey: "agent:voice:agent:channel:room", context: {} },
      {
        provider: "telegram",
        sessionKey: sourceInput.sessionKey,
        context: { currentChannelId: "user:123456789", currentMessageId: 98765 },
      },
    ])(
      "delivers a sanitized private reply for $provider",
      async ({ provider, sessionKey, context }) => {
        const result = await runMessageAction({
          ...sourceInput,
          sessionKey,
          params: { message: "hello citeturn2view0" },
          toolContext: { currentChannelProvider: provider, ...context },
        });
        expectInternalReply(result, "hello");
        expect(JSON.stringify(result.payload)).not.toContain("turn2view0");
      },
    );

    it("reports a route-less message-tool-only reply as a transcript record", async () => {
      const result = await runMessageAction({
        ...sourceInput,
        sessionKey: "agent:main:main",
        sourceReplyTranscriptOnly: true,
        toolContext: { currentChannelProvider: "webchat" },
      });

      if (result.kind !== "send") {
        throw new Error("Expected send result");
      }
      expect(result).toMatchObject({ handledBy: "internal-source", to: "current-run" });
      expect(result.toolResult?.content).toEqual([
        {
          type: "text",
          text: "Recorded reply in the current chat history via internal-ui. This send did not deliver it to an external channel.",
        },
      ]);
    });

    it.each([
      {
        name: "private source without an address",
        input: { ...sourceInput, toolContext: { currentChannelProvider: "telegram" } },
        denial: { reasonCode: "message_target_missing", policyRef: "message-target:required" },
        message: /requires a target/i,
      },
      {
        name: "disabled broadcast",
        input: {
          cfg: { tools: { message: { broadcast: { enabled: false } } } },
          action: "broadcast",
          params: { targets: ["qa-channel:direct:one"], message: "hello" },
        },
        denial: {
          reasonCode: "message_broadcast_disabled",
          policyRef: "message-broadcast:enabled",
        },
      },
      {
        name: "broadcast targets used as a send target",
        input: {
          cfg: {},
          action: "send",
          params: {
            action: "send",
            idempotencyKey: "run:message:1",
            targets: ["user:123456789"],
            message: "hello from codex",
          },
        },
        message: /requires a target/i,
      },
    ] satisfies Array<{
      name: string;
      input: MessageActionInput;
      denial?: { reasonCode: string; policyRef: string };
      message?: RegExp;
    }>)("rejects $name", async ({ input, denial, message }) => {
      const failure = runMessageAction(input);
      if (denial) {
        await expect(failure).rejects.toBeInstanceOf(MessageActionDeniedError);
        await expect(failure).rejects.toMatchObject(denial);
      }
      if (message) {
        await expect(failure).rejects.toThrow(message);
      }
    });

    it.each([
      [true, { sourceReplyTranscriptOnly: true }, false],
      [false, { dryRun: true }, true],
      [true, { dryRun: true }, true],
    ] as const)(
      "checks explicit-route delivery (allowed=%s, options=%j)",
      async (allowAcrossProviders, options, dryRun) => {
        const send = explicitRoute(allowAcrossProviders, options);

        if (!allowAcrossProviders) {
          await expect(send).rejects.toMatchObject({
            reasonCode: "message_cross_context_denied",
            policyRef: "message-cross-context:provider",
          });
          return;
        }
        const result = await send;
        expect(result).toMatchObject({
          kind: "send",
          channel: "workspace",
          handledBy: "core",
          dryRun,
        });
      },
    );
  });
});
