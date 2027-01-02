import { once } from "node:events";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { createDeferred, withTestTimeout } from "../../../test/helpers/promise.js";
import { withGroupThreadTurn } from "../../auto-reply/group-thread-context.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import * as commandSecretGateway from "../../cli/command-secret-gateway.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import * as cron from "../../cron/active-jobs.js";
import { prepareCronRunAdmission } from "../../cron/run-admission.js";
import { TEST_SCHEDULED_EXECUTION } from "../../cron/scheduled-occurrence.test-support.js";
import { consumeGatewaySubagentCompletionToolHandoff } from "../../gateway/agent-turn/agent-run-subagent.js";
import { resolveMcpLoopbackScopedTools } from "../../gateway/mcp-http.runtime.js";
import * as turns from "../../gateway/message-action-turn-capability.js";
import { closeMinimalGatewayServer } from "../../gateway/minimal-gateway.test-helpers.js";
import { resolveTrustedMessageActionToolContext } from "../../gateway/server-methods/message-action-context.js";
import type { GatewayRequestHandler } from "../../gateway/server-methods/types.js";
import { createSyntheticPluginRuntimeClient } from "../../gateway/server-plugin-runtime-client.js";
import { registerSubagentCompletionToolHandoff } from "../../gateway/subagent-completion-tool-handoff.js";
import * as runs from "../../infra/agent-run-registry.js";
import { createHookRunner } from "../../plugins/hooks.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-fixtures.js";
import { createTestPluginRegistry } from "../../plugins/registry-runtime.test-helpers.js";
import * as plugins from "../../plugins/runtime.js";
import { withPluginRuntimeGatewayContextResolver } from "../../plugins/runtime/gateway-request-scope.js";
import { createPluginRecord } from "../../plugins/status.test-fixtures.js";
import { toolGrantNames } from "../../shared/tool-grant.js";
import * as fixtures from "../../test-utils/channel-plugins.js";
import { createOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createOperationalRunInstanceRef } from "../admitted-run-context.js";
import { buildCliMcpGrantContext } from "../cli-runner/mcp-grant-context.js";
import { createCompletionHandoff } from "../command/attempt-execution.announce.test-support.js";
import { resolveCompletionToolPolicy } from "../command/attempt-execution.helpers.js";
import { resolveConversationCapabilityProfile } from "../conversation-capability-profile.js";
import { captureHarnessToolConstructionFacts } from "../harness/host-requester.js";
import { withPreparedEmbeddedRunToolAuthority } from "../harness/tool-authority.runtime.js";
import {
  admitted as withAdmittedRun,
  attempt,
} from "../harness/tool-authority.runtime.test-support.js";
import type { RequesterOrigin } from "../requester-origin.js";
import { createEmbeddedMessageInvocationPolicy } from "../scheduled-message-invocation.js";
import * as callers from "./gateway-caller-context.js";
import * as discovery from "./message-tool-discovery.js";
import { createMessageTool } from "./message-tool-execution.js";
import {
  messageGatewayContext as gatewayContext,
  registerMessageChannel,
  resolvedMessageSecrets as resolvedSecrets,
  stubMessageSecrets,
} from "./message-tool-execution.test-support.js";

let state: Awaited<ReturnType<typeof createOpenClawTestState>>;
let registry: ReturnType<typeof plugins.captureActivePluginRegistrySnapshot>;
beforeEach(async () => {
  state = await createOpenClawTestState({
    env: { OPENCLAW_GATEWAY_URL: undefined, OPENCLAW_GATEWAY_TOKEN: undefined },
  });
  registry = plugins.captureActivePluginRegistrySnapshot();
  stubMessageSecrets();
});
afterEach(async () => {
  vi.restoreAllMocks();
  plugins.restoreActivePluginRegistrySnapshot(registry);
  await state.cleanup();
});

function hostedConfig(overrides: Partial<OpenClawConfig> = {}): OpenClawConfig {
  return {
    agents: { entries: { ops: {} }, defaults: { workspace: state.workspaceDir } },
    channels: { gatewaychat: { enabled: true } },
    ...overrides,
  };
}

function gatewayPlugin(
  action: "read" | "react",
  handleAction: NonNullable<ChannelPlugin["actions"]>["handleAction"],
): ChannelPlugin {
  return {
    ...fixtures.createChannelTestPluginBase({
      id: "gatewaychat",
      capabilities: { chatTypes: ["direct"], ...(action === "react" ? { reactions: true } : {}) },
      config: {
        resolveAccount: () => ({ enabled: true }),
        isConfigured: () => true,
      },
    }),
    outbound: { deliveryMode: "gateway" },
    actions: {
      ...(action === "read"
        ? { providerOwnedReadGates: true, readAuthorityActions: [action] }
        : {}),
      describeMessageTool: () => ({ actions: [action] }),
      supportsAction: (context) => context.action === action,
      resolveExecutionMode: () => "gateway",
      handleAction,
    },
  };
}

it.each([
  "requester origin (completion)",
  "restricted CLI completion",
  "stored session delivery",
  "topic in target",
  "conflicting thread",
  "scheduled policy",
])("binds a Telegram topic reaction across the Gateway using %s", async (turn) => {
  const sessionKey = "agent:ops:telegram:group:-1001:topic:77";
  const sessionId = "topic-session";
  const operationalRunInstance = createOperationalRunInstanceRef("topic-reaction");
  const authority = runs.claimAgentRunDelegatedAuthority(operationalRunInstance);
  const lookup = { agentId: "ops", runId: operationalRunInstance.runId, sessionKey, sessionId };
  const policy =
    turn === "scheduled policy"
      ? ({
          version: 1,
          mode: "account",
          ownerSessionKey: sessionKey,
          ownerAccountId: "work",
          ownerOrigin: { kind: "external", channel: "telegram" },
        } as const)
      : undefined;
  const scheduled =
    policy &&
    turns.mintMessageActionTurnCapability({
      ...lookup,
      scheduled: { policy, assertCurrent: () => {} },
    });
  try {
    const config = hostedConfig({
      channels: { telegram: { enabled: true, accounts: { work: {} } } },
    });
    setRuntimeConfigSnapshot(config, config);
    const completion =
      turn === "requester origin (completion)" || turn === "restricted CLI completion";
    const binding = {
      channel: "telegram",
      to:
        turn === "topic in target" || turn === "conflicting thread"
          ? "telegram:-1001:topic:77"
          : "telegram:-1001",
      threadId: turn === "topic in target" ? undefined : turn === "conflicting thread" ? 88 : 77,
    };
    const savedEntry = (accountId?: string) => ({
      sessionId,
      updatedAt: 1,
      delivery: {
        kind: "external" as const,
        context: { ...binding, accountId },
        route: {},
        origin: { provider: "telegram", ...binding, accountId },
      },
    });
    const readEntry = vi
      .spyOn(discovery, "readMessageToolSessionEntry")
      .mockReturnValue(savedEntry("work"));
    registerMessageChannel(
      {
        ...gatewayPlugin("react", () => {
          throw new Error("Expected Gateway dispatch");
        }),
        id: "telegram",
        messaging: {
          targetResolver: { looksLikeId: (target) => /^-?[0-9]+$/.test(target) },
          resolveSessionConversation: ({ rawId }) =>
            rawId === "-1001:topic:77"
              ? { id: "-1001", threadId: "77", supportsObservedThreadReactions: true }
              : null,
        },
      },
      "bundled",
    );
    const dispatched = vi.fn<GatewayRequestHandler>(({ client, params, respond }) => {
      const trusted = resolveTrustedMessageActionToolContext({ client, request: params });
      expect(trusted).toMatchObject({
        ok: true,
        sessionId,
        messageActionAuthorization: {
          requesterAccountId: "work",
          toolContext: {
            currentChannelProvider: "telegram",
            currentChannelId: "-1001",
            currentThreadTs: "77",
            currentMessageId: undefined,
          },
        },
      });
      if (scheduled) {
        expect(trusted).toMatchObject({
          messageActionAuthorization: { scheduled: { policy: { ownerAccountId: "work" } } },
        });
      }
      expect(params).toMatchObject({
        action: "react",
        channel: "telegram",
        accountId: "work",
        params: { messageId: "900" },
      });
      respond(true, { ok: true, added: "👍" });
    });
    const context = gatewayContext(() => config, dispatched);
    const origin = completion
      ? {
          sessionKey,
          messageProvider: "telegram",
          groupId: "-1001",
          accountId: "work",
          messageThreadId: 77,
        }
      : undefined;
    const registration = {
      sourceSessionKey: "agent:ops:subagent:child",
      sourceSessionId: "child",
      targetSessionKey: sessionKey,
      targetSessionId: sessionId,
      idempotencyKey: lookup.runId,
    };
    const runtime = { provider: attempt.provider, model: attempt.modelId };
    const event = createCompletionHandoff({ ...registration, ...runtime });
    const admitCompletion = (requesterOrigin?: RequesterOrigin) =>
      expectDefined(
        consumeGatewaySubagentCompletionToolHandoff(
          {
            client: createSyntheticPluginRuntimeClient({
              delegatedToolPolicyHandoffId: registerSubagentCompletionToolHandoff(registration),
              agentToolCaller: requesterOrigin
                ? { agentId: lookup.agentId, sessionKey, requesterOrigin }
                : undefined,
            }),
            request: {
              message: "completed",
              idempotencyKey: registration.idempotencyKey,
              internalEvents: event.internalEvents,
            },
            resolvedSessionKey: sessionKey,
            getAdmittedSessionId: () => sessionId,
          },
          event.inputProvenance,
          runtime,
        ),
        "completion admission",
      );
    const makeTool = (
      trustedInternalHandoff = completion ? admitCompletion(origin) : undefined,
      runId = lookup.runId,
    ) =>
      createMessageTool({
        ...captureHarnessToolConstructionFacts({ trustedInternalHandoff }),
        config,
        agentId: lookup.agentId,
        agentSessionKey: sessionKey,
        sessionId,
        runId,
        messageActionTurnCapability: scheduled,
        scheduledToolPolicy: policy,
        admitScheduledInvocation: () => config,
        sourceReplyOnly: completion,
        currentChannelProvider: "webchat",
        inputProvenance: completion ? event.inputProvenance : { kind: "internal_system" },
      });
    const execute = (
      tool: ReturnType<typeof makeTool>,
      requesterOrigin?: RequesterOrigin,
      args: Record<string, unknown> = {},
    ) =>
      callers.withGatewayToolCallerIdentity(
        {
          agentId: lookup.agentId,
          sessionKey,
          operationalRunInstance,
          gatewayContextResolver: () => context,
          requesterOrigin,
        },
        () => tool.execute("reaction", { action: "react", messageId: "900", emoji: "👍", ...args }),
      );
    if (turn === "restricted CLI completion") {
      const resolveMessage = async (retained?: RequesterOrigin) => {
        const opts = {
          message: "completed",
          sourceReplyDeliveryMode: "message_tool_only" as const,
          inputProvenance: event.inputProvenance,
          trustedInternalHandoff: admitCompletion(retained),
        };
        const { cliCompletion, runtimeToolsAllow } = resolveCompletionToolPolicy({
          run: { opts, sessionEntry: { ...savedEntry("work"), execHost: "node" } },
          trustedSubagentAnnounceHandoff: true,
          isSubagentAnnounceHandoff: true,
          isRawModelRun: false,
          isCliExecutionProvider: true,
          cliExecutionProvider: "claude-cli",
          completionNeedsMessageDelivery: true,
        });
        const toolsAllow = expectDefined(toolGrantNames(runtimeToolsAllow), "CLI tool grant");
        expect(toolsAllow).toEqual(["message"]);
        const grant = buildCliMcpGrantContext({
          run: {
            ...attempt,
            ...lookup,
            ...cliCompletion,
            prompt: opts.message,
            timeoutMs: 1000,
            workspaceDir: state.workspaceDir,
            messageProvider: "telegram",
            requesterOrigin: origin,
            inputProvenance: opts.inputProvenance,
            sourceReplyDeliveryMode: opts.sourceReplyDeliveryMode,
            cliToolAvailability: { native: [], openClaw: toolsAllow },
          },
          config,
          requireExplicitMessageTarget: false,
          agentId: lookup.agentId,
          modelProvider: runtime.provider,
          modelId: runtime.model,
        });
        expect(grant.sourceReplyOnly).toBe(true);
        expect(grant.trustedInternalHandoff).toBeUndefined();
        const { tools } = await resolveMcpLoopbackScopedTools({
          cfg: config,
          context: { ...grant, toolsAllow },
        });
        expect(tools.map((tool) => tool.name)).toEqual(["message"]);
        return expectDefined(tools[0], "CLI message tool");
      };
      await expect(execute(await resolveMessage(), origin)).rejects.toThrow(
        'permit only action "send"',
      );
      const tool = await resolveMessage(origin);
      await expect(execute(tool, origin, { action: "delete" })).rejects.toThrow(
        'permit only action "send"',
      );
      await expect(execute(tool, origin, { threadId: "88" })).rejects.toThrow(
        "cannot target another thread",
      );
      expect(tool.parameters).toHaveProperty("properties.dryRun");
      const preview = await execute(tool, origin, { dryRun: true });
      expect(preview.details).toMatchObject({
        ok: true,
        dryRun: true,
        channel: "telegram",
        action: "react",
      });
      await expect(execute(tool, origin, { dryRun: true, threadId: "88" })).rejects.toThrow(
        "cannot target another thread",
      );
      expect(dispatched).not.toHaveBeenCalled();
      expect(tool.parameters).toHaveProperty("properties.final");
      const result = await execute(tool, origin, { final: true });
      expect(result.details).toMatchObject({ ok: true, added: "👍" });
      expect(result.details).not.toHaveProperty("messageDelivery.sourceReplyDelivered");
      expect(dispatched.mock.calls[0]?.[0].params.params).not.toHaveProperty("final");
      expect(dispatched).toHaveBeenCalledOnce();
      return;
    }
    if (turn === "conflicting thread") {
      await expect(execute(makeTool())).rejects.toThrow("No prompt here permits reactions");
      expect(dispatched).not.toHaveBeenCalled();
      return;
    }
    if (origin) {
      const withoutRequester = admitCompletion();
      await withAdmittedRun(async ({ admittedRunContext }) => {
        const embedded = {
          ...attempt,
          agentId: lookup.agentId,
          sessionKey,
          sessionId,
          sandboxSessionKey: sessionKey,
          config,
          messageProvider: "telegram",
          messageChannel: "telegram",
          agentAccountId: "work",
          groupId: "-1001",
          messageThreadId: 77,
          inputProvenance: event.inputProvenance,
          trustedInternalHandoff: withoutRequester,
        };
        await withPreparedEmbeddedRunToolAuthority(
          { admittedRunContext, sessionPersistence: "detached" },
          embedded,
          undefined,
          async (prepared) => {
            expect(callers.getGatewayToolCallerIdentity()?.requesterOrigin).toMatchObject(origin);
            const tool = makeTool(prepared.trustedInternalHandoff, prepared.runId);
            await expect(
              tool.execute("no-retained-requester", {
                action: "react",
                messageId: "900",
                emoji: "👍",
              }),
            ).rejects.toThrow('permit only action "send"');
            expect(commandSecretGateway.resolveCommandSecretRefsViaGateway).not.toHaveBeenCalled();
          },
        );
      });
      const stored = makeTool();
      for (const invalid of [
        undefined,
        { ...origin, messageProvider: "webchat" },
        { ...origin, sessionKey: "agent:ops:telegram:group:-1001:topic:88" },
      ]) {
        await expect(
          execute(stored, invalid, {
            channel: "telegram",
            target: "-1001",
            threadId: "77",
            accountId: "work",
          }),
        ).rejects.toThrow(/Completion source replies/);
      }
      for (const [args, error] of [
        [{ target: "-1002" }, "cannot target another conversation or thread"],
        [{ threadId: "88" }, "cannot target another thread"],
        [{ accountId: "other" }, "cannot use another channel account"],
        [{ channel: "discord" }, 'permit only action "send", not "react"'],
        [{ action: "delete" }, 'permit only action "send", not "delete"'],
        [{ message: "extra" }, 'cannot use the "message" argument'],
      ] as const) {
        await expect(execute(stored, origin, args)).rejects.toThrow(error);
      }
      readEntry.mockReturnValueOnce(savedEntry("other"));
      await expect(execute(makeTool(), origin)).rejects.toThrow('permit only action "send"');
      expect(dispatched).not.toHaveBeenCalled();
      await expect(execute(stored, origin)).resolves.toMatchObject({ details: { ok: true } });
      readEntry.mockReturnValueOnce(savedEntry());
      await expect(execute(makeTool(), origin)).resolves.toMatchObject({ details: { ok: true } });
      readEntry.mockReturnValueOnce(undefined);
    }
    const requester =
      turn === "topic in target"
        ? { sessionKey, messageProvider: "telegram", accountId: "work", groupId: "-1001" }
        : origin;
    await expect(execute(makeTool(), requester)).resolves.toMatchObject({ details: { ok: true } });
    expect(dispatched).toHaveBeenCalledTimes(completion ? 3 : 1);
    if (scheduled) {
      expect(
        turns.resolveMessageActionTurnAuthorization({ ...lookup, token: scheduled })?.scheduled,
      ).toBeDefined();
    }
    for (const [call] of dispatched.mock.calls) {
      const identity = expectDefined(
        call.client?.internal?.agentRuntimeIdentity,
        "runtime identity",
      );
      expect(turns.isMessageActionTurnCurrent(identity)).toBe(false);
    }
  } finally {
    turns.revokeMessageActionTurnCapability(scheduled);
    runs.releaseAgentRunDelegatedAuthority(authority);
  }
});

it("dispatches a hosted message action without connecting to either Gateway endpoint", async () => {
  const listeners: WebSocketServer[] = [];
  const operationalRunInstance = createOperationalRunInstanceRef("hosted-transport-run");
  const authority = runs.claimAgentRunDelegatedAuthority(operationalRunInstance);
  const sessionKey = "agent:ops:gatewaychat:direct:alice";
  const run = { agentId: "ops", runId: operationalRunInstance.runId };
  const capability = turns.mintMessageActionTurnCapability({ ...run, sessionKey });
  const assertDashboardReadCurrent = vi.fn();
  const dashboardCapability = turns.mintMessageActionTurnCapability({
    ...run,
    sessionKey,
    assertDashboardReadCurrent,
  });
  try {
    const openListener = async () => {
      const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      listeners.push(server);
      const connections = vi.fn();
      server.on("connection", (socket) => {
        connections();
        socket.terminate();
      });
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Expected a loopback listener address");
      }
      return { connections, port: address.port, url: `ws://127.0.0.1:${address.port}` };
    };
    const local = await openListener();
    const remote = await openListener();
    const plugin = gatewayPlugin("react", () => {
      throw new Error("The action must cross the Gateway transport");
    });
    registerMessageChannel(plugin);
    const config = hostedConfig({
      gateway: {
        mode: "remote",
        port: local.port,
        auth: { mode: "token", token: "synthetic-hosted-local-token" },
        remote: { url: remote.url, token: "synthetic-remote-primary-token" },
      },
    });
    setRuntimeConfigSnapshot(config, config);
    process.env.OPENCLAW_GATEWAY_URL = remote.url;
    const dispatched = vi.fn<GatewayRequestHandler>(({ params, respond }) => {
      respond(true, { ok: true, listener: "hosted-local", action: params });
    });
    const context = gatewayContext(() => config, dispatched);
    const makeTool = (turnCapability?: string) =>
      createMessageTool({
        ...run,
        agentSessionKey: sessionKey,
        messageActionTurnCapability: turnCapability,
      });
    const tools = [makeTool(capability), makeTool(), makeTool(dashboardCapability)];
    const execute = (selectedTool: (typeof tools)[number], accountId?: string) =>
      callers.withGatewayToolCallerIdentity(
        {
          agentId: "ops",
          sessionKey,
          operationalRunInstance,
          gatewayContextResolver: () => context,
          receiptAuthority: () => {
            if (runs.getActiveAgentRunDelegatedAuthority(operationalRunInstance) !== authority) {
              throw new Error("agent tool caller authority is no longer active");
            }
          },
        },
        () =>
          selectedTool.execute("hosted-reaction", {
            action: "react",
            channel: "gatewaychat",
            target: "alice",
            messageId: "message-1",
            emoji: "✅",
            ...(accountId ? { accountId } : {}),
          }),
      );
    for (const [index, tool] of tools.entries()) {
      const result = await execute(tool, index === 0 ? undefined : "default");
      expect(dispatched).toHaveBeenCalledTimes(index + 1);
      expect(result.details).toMatchObject({
        ok: true,
        listener: "hosted-local",
        action: {
          channel: "gatewaychat",
          action: "react",
          sessionKey,
          params: { messageId: "message-1", emoji: "✅" },
        },
      });
      expect(dispatched.mock.calls.at(-1)?.[0].client?.internal?.agentRuntimeIdentity).toEqual(
        index === 0
          ? expect.objectContaining({ agentId: "ops", sessionKey, operationalRunInstance })
          : undefined,
      );
    }
    expect(dispatched.mock.calls[2]?.[0].params).toEqual(dispatched.mock.calls[1]?.[0].params);
    expect(assertDashboardReadCurrent).not.toHaveBeenCalled();
    expect(dispatched).toHaveBeenCalledTimes(3);
    expect(local.connections).not.toHaveBeenCalled();
    expect(remote.connections).not.toHaveBeenCalled();
  } finally {
    turns.revokeMessageActionTurnCapability(capability);
    turns.revokeMessageActionTurnCapability(dashboardCapability);
    runs.releaseAgentRunDelegatedAuthority(authority);
    await Promise.all(listeners.map(closeMinimalGatewayServer));
  }
}, 30_000);

it.each([
  { name: "rewritten", decision: { content: "Published answer" }, recorded: "Published answer" },
  { name: "unchanged", decision: {}, recorded: "Draft answer" },
])(
  "gives the next agent in a group the $name message from the Gateway",
  async ({ decision, recorded }) => {
    const plugin = gatewayPlugin("react", () => {
      throw new Error("The send must cross the Gateway");
    });
    registerMessageChannel({
      ...plugin,
      messaging: { targetResolver: { looksLikeId: (raw) => raw === "123" } },
      outbound: {
        deliveryMode: "gateway",
        sendText: async () => {
          throw new Error("The Gateway owns this send");
        },
      },
    });
    const config = hostedConfig();
    setRuntimeConfigSnapshot(config, config);
    const hooks = createHookRunner(
      createMockPluginRegistry([{ hookName: "message_sending", handler: () => decision }]),
    );
    const context = gatewayContext(
      () => config,
      async ({ params, respond }) => {
        const { message } = params.params as { message: string };
        await hooks.runMessageSending(
          { to: "123", content: message },
          { channelId: "gatewaychat" },
        );
        respond(true, {
          channel: "gatewaychat",
          to: "123",
          via: "gateway",
          mediaUrl: null,
          deliveryStatus: "sent",
          result: { messageId: "message-1" },
        });
      },
    );
    const sessionKey = "agent:ops:gatewaychat:group:123";
    const operationalRunInstance = createOperationalRunInstanceRef("group-reply-run");
    const authority = runs.claimAgentRunDelegatedAuthority(operationalRunInstance);
    const source = {
      currentChannelProvider: "gatewaychat",
      currentChannelId: "123",
      currentMessagingTarget: "123",
    };
    const run = { agentId: "ops", runId: operationalRunInstance.runId };
    const capability = turns.mintMessageActionTurnCapability({
      ...run,
      sessionKey,
      toolContext: source,
    });
    const recordReply = vi.fn();
    const participant = { agentId: "ops", name: "Reviewer" };
    try {
      const tool = createMessageTool({
        ...run,
        ...source,
        agentSessionKey: sessionKey,
        messageActionTurnCapability: capability,
      });
      await withGroupThreadTurn(
        { turn: { ...participant, round: 1, messageId: "inbound-1" }, participant, recordReply },
        () =>
          callers.withGatewayToolCallerIdentity(
            {
              agentId: "ops",
              sessionKey,
              operationalRunInstance,
              gatewayContextResolver: () => context,
            },
            () => tool.execute("group-reply", { action: "send", message: "Draft answer" }),
          ),
      );
    } finally {
      turns.revokeMessageActionTurnCapability(capability);
      runs.releaseAgentRunDelegatedAuthority(authority);
    }
    expect(recordReply.mock.calls).toEqual([[{ text: recorded }]]);
  },
);

it("retains scheduled invocation config through bound Gateway dispatch after preparation waits", async () => {
  const source = new AbortController();
  const jobId = "scheduled-config-handoff";
  const runId = "scheduled-config-run";
  const sessionId = "scheduled-persistent-session";
  const sessionKey = `agent:ops:cron:${jobId}:run:${runId}`;
  const run = { agentId: "ops", runId, sessionId };
  const policy = { version: 1, mode: "trusted" } as const;
  const marker = cron.markCronJobActive(jobId);
  const entered = createDeferred<OpenClawConfig>();
  const release = createDeferred();
  let promptAdmission: ReturnType<typeof prepareCronRunAdmission> | undefined;
  let pending: ReturnType<ReturnType<typeof createMessageTool>["execute"]> | undefined;
  try {
    const configA = hostedConfig({ tools: { allow: ["message"] } });
    let currentConfig = configA;
    setRuntimeConfigSnapshot(configA, configA);
    const providerRead = vi.fn<NonNullable<NonNullable<ChannelPlugin["actions"]>["handleAction"]>>(
      async ({ cfg, accountId }) => ({
        content: [{ type: "text", text: "read" }],
        details: { ok: true, config: cfg.tools?.allow?.includes("message") ? "A" : "B", accountId },
      }),
    );
    const plugin = gatewayPlugin("read", providerRead);
    const owner = createTestPluginRegistry();
    const record = createPluginRecord({ id: plugin.id, origin: "bundled" });
    owner.registry.plugins.push(record);
    owner
      .createApi(record, { config: configA, registrationMode: "full" })
      .registerChannel({ plugin });
    plugins.setActivePluginRegistry(owner.registry);
    const { sendHandlers } = await import("../../gateway/server-methods/send.js");
    const dispatched = vi.fn(
      expectDefined(sendHandlers["message.action"], "Gateway message handler"),
    );
    const context = gatewayContext(() => currentConfig, dispatched, {
      dedupe: new Map(),
    });
    const resolveGatewayContext = () => context;
    promptAdmission = withPluginRuntimeGatewayContextResolver(resolveGatewayContext, () =>
      prepareCronRunAdmission({
        scheduledExecution: TEST_SCHEDULED_EXECUTION,
        deliveryAttemptFence: {
          beforeAttempt: async () => {},
          assertCurrent: () => source.signal.throwIfAborted(),
        },
        cfg: configA,
        ...run,
        sessionKey,
        jobId,
        toolsAllow: ["message"],
        scheduledToolPolicy: policy,
        executionIdentity: {
          ingress: { kind: "schedule", boundary: "cron.isolated-agent", state: "present" },
          onPostAdmission: (admitted) =>
            cron.bindCronJobAdmittedRun(marker, admitted, source.signal),
        },
      }),
    );
    const admitted = await promptAdmission.preparedRunAdmission.admit("plugin-harness");
    const capability = expectDefined(
      promptAdmission.messageActionTurnCapability,
      "scheduled grant",
    );
    const caller = callers.createAdmittedGatewayToolCallerIdentity({
      admittedRunContext: admitted,
      agentId: "ops",
      sessionKey,
      approvalSignals: [source.signal],
    });
    const catalog: ReturnType<typeof createMessageTool>[] = [];
    const invocationPolicy = createEmbeddedMessageInvocationPolicy({
      config: configA,
      capabilityProfile: resolveConversationCapabilityProfile({
        config: configA,
        ...run,
        sessionKey,
        agentAccountId: "default",
        scheduledToolPolicy: policy,
      }),
      runtimeProfileAlsoAllow: ["message"],
      toolSearchControlAllowlist: [],
      scheduledToolPolicy: policy,
      catalog: () => ({ tools: catalog }),
      isAvailable: () => catalog.some((tool) => tool.name === "message"),
    });
    const admitInvocation = vi.fn(invocationPolicy.admit);
    const prepareSecrets = vi
      .spyOn(commandSecretGateway, "resolveCommandSecretRefsViaGateway")
      .mockImplementation(async ({ config }) => {
        entered.resolve(config);
        await release.promise;
        return resolvedSecrets(config);
      });
    const tool = createMessageTool({
      config: configA,
      ...run,
      agentSessionKey: sessionKey,
      agentAccountId: "default",
      messageActionTurnCapability: capability,
      admitScheduledInvocation: admitInvocation,
    });
    catalog.push(tool);
    const execute = (callId: string) =>
      callers.withGatewayToolCallerIdentity(caller, () =>
        tool.execute(
          callId,
          { action: "read", channel: plugin.id, target: "alice", limit: 1 },
          source.signal,
        ),
      );
    pending = execute("admitted-before-publication");
    void pending.catch(() => undefined);
    expect(
      await withTestTimeout(entered.promise, 5000, "Secret preparation did not start"),
    ).toMatchObject(configA);
    expect(admitInvocation).toHaveBeenCalledOnce();
    expect(dispatched).not.toHaveBeenCalled();

    currentConfig = {
      ...configA,
      tools: { deny: ["message"] },
      channels: { gatewaychat: { enabled: false } },
    };
    setRuntimeConfigSnapshot(currentConfig, currentConfig);
    release.resolve();
    expect((await pending).details).toMatchObject({ ok: true, config: "A", accountId: "default" });
    expect(dispatched).toHaveBeenCalledOnce();
    expect(providerRead.mock.calls[0]?.[0].cfg).toMatchObject(configA);
    expect(turns.readMessageActionInvocationConfig(capability)).toBeUndefined();

    const client = expectDefined(dispatched.mock.calls[0]?.[0].client, "bound Gateway client");
    const mismatched = turns.withMessageActionInvocationConfig(
      "unrelated-host-token",
      () => configA,
      () => resolveTrustedMessageActionToolContext({ client, request: { sessionKey, sessionId } }),
    );
    expect(mismatched).toMatchObject({ ok: true, messageActionConfig: undefined });
    await expect(execute("after-publication")).rejects.toThrow(
      /not allowed by the current tool policy/,
    );
    expect(admitInvocation).toHaveBeenCalledTimes(2);
    expect(prepareSecrets).toHaveBeenCalledOnce();
    expect(providerRead).toHaveBeenCalledOnce();
  } finally {
    source.abort();
    release.resolve();
    await pending?.catch(() => undefined);
    vi.restoreAllMocks();
    promptAdmission?.close();
    cron.clearCronJobActive(jobId, marker);
  }
}, 30_000);
