import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonResult } from "../../agents/tools/common.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import {
  getActivePluginRegistry,
  resetPluginRuntimeStateForTest,
  requireActivePluginRegistry,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeRegistryScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../../utils/message-channel.js";
import type { OutboundGatewayRequest } from "./message-gateway-options.js";

const loaderMocks = vi.hoisted(() => ({
  loadPluginRegistryHandle: vi.fn(),
  resolveDiscoverableScopedChannelPluginIds: vi.fn(
    ({ channelIds }: { channelIds: string[] }) => channelIds,
  ),
}));

vi.mock("../../plugins/channel-plugin-ids.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/channel-plugin-ids.js")>()),
  resolveDiscoverableScopedChannelPluginIds: loaderMocks.resolveDiscoverableScopedChannelPluginIds,
}));

vi.mock("../../plugins/loader.js", () => ({
  loadPluginRegistryHandle: loaderMocks.loadPluginRegistryHandle,
}));

vi.mock("../../plugins/plugin-metadata-state-worker.js", () => ({
  readPluginMetadataStateRow: vi.fn(async () => undefined),
}));

const { resolveMessageChannelSelection } = await import("./channel-selection.js");
const { bootstrapOutboundChannelPlugin } = await import("./channel-bootstrap.runtime.js");
const { createChannelHandler, resolveOutboundDurableFinalDeliverySupport: checkDurable } =
  await import("./deliver-channel.js");
const { resolveChannelTargetForDelivery, resolveOutboundSessionRouteForDelivery } =
  await import("../../cron/isolated-agent/delivery-target.runtime.js");

const discordConfig = { channels: { discord: {} } } satisfies OpenClawConfig;
const discordParams = { channel: "discord", cfg: discordConfig };
const outbound = { sendText: async () => ({ messageId: "1" }) };

const explicitFleetDiscordConfig = {
  agents: {
    ownership: "explicit",
    entries: {
      ops: { workspace: "/tmp/openclaw-ops" },
      research: { workspace: "/tmp/openclaw-research" },
    },
  },
  ...discordConfig,
} satisfies OpenClawConfig;

const admittedOwner = {
  cfg: explicitFleetDiscordConfig,
  channel: "discord",
  agentId: "ops",
} as const;

function discordRegistry(fields: object, source = "runtime") {
  const handle = createEmptyPluginRegistry();
  handle.channels = [
    { pluginId: "discord", plugin: { id: "discord", meta: {}, ...fields }, source },
  ] as never;
  return handle;
}

function registry(plugin: unknown, pluginId: string, source = pluginId) {
  return createTestRegistry([{ pluginId, source, plugin }]);
}

function handler(cfg: OpenClawConfig = discordConfig, agentId?: string) {
  return createChannelHandler({ channel: "discord", cfg, to: "recipient", agentId });
}

function durable(requirements: Parameters<typeof checkDurable>[0]["requirements"]) {
  return checkDurable({ ...discordParams, requirements });
}

function loadDiscord(fields: object) {
  loaderMocks.loadPluginRegistryHandle.mockReturnValue(discordRegistry(fields));
}

describe("bootstrapOutboundChannelPlugin", () => {
  beforeEach(() => setActivePluginRegistry(discordRegistry({}, "setup")));
  afterEach(() => {
    loaderMocks.loadPluginRegistryHandle.mockReset();
    loaderMocks.resolveDiscoverableScopedChannelPluginIds.mockClear();
    resetPluginRuntimeStateForTest();
    vi.unstubAllEnvs();
  });

  it("uses the admitted agent workspace during outbound preparation", async () => {
    loadDiscord({ outbound: { ...outbound, extractMarkdownImages: true } });

    const sender = await handler(explicitFleetDiscordConfig, "ops");
    await expect(sender.sendText("hello")).resolves.toMatchObject({ messageId: "1" });

    expect(loaderMocks.resolveDiscoverableScopedChannelPluginIds).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceDir: path.resolve("/tmp/openclaw-ops") }),
    );
  });

  it("bootstraps ownerless fleets with global discovery instead of throwing", () => {
    loaderMocks.loadPluginRegistryHandle.mockReturnValue(createEmptyPluginRegistry());

    bootstrapOutboundChannelPlugin({ channel: "discord", cfg: explicitFleetDiscordConfig });
    expect(loaderMocks.resolveDiscoverableScopedChannelPluginIds).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceDir: undefined }),
    );
  });

  it("carries the admitted agent runtime into cron target and session resolution", async () => {
    const resolveTarget = vi.fn(async () => ({
      to: "channel:ops",
      kind: "channel" as const,
      source: "directory" as const,
    }));
    const resolveOutboundSessionRoute = vi.fn(() => ({
      sessionKey: "agent:ops:discord:channel:ops",
      baseSessionKey: "agent:ops:discord:channel:ops",
      recipientSessionExact: true as const,
      peer: { kind: "channel" as const, id: "ops" },
      chatType: "channel" as const,
      from: "discord:channel:ops",
      to: "channel:ops",
    }));
    loadDiscord({
      outbound,
      messaging: { targetResolver: { resolveTarget }, resolveOutboundSessionRoute },
    });

    await expect(
      resolveChannelTargetForDelivery({ ...admittedOwner, input: "ops" }),
    ).resolves.toMatchObject({ ok: true, target: { to: "channel:ops" } });
    await expect(
      resolveOutboundSessionRouteForDelivery({ ...admittedOwner, target: "channel:ops" }),
    ).resolves.toMatchObject({ sessionKey: "agent:ops:discord:channel:ops" });
  });

  it("skips bootstrap when the selected channel entry can already send", () => {
    setActivePluginRegistry(discordRegistry({ outbound }));

    bootstrapOutboundChannelPlugin(discordParams);

    expect(loaderMocks.loadPluginRegistryHandle).not.toHaveBeenCalled();
  });

  it("recognizes a poll sender without admitting a direct payload-only sender", async () => {
    const active = discordRegistry({
      outbound: { deliveryMode: "direct", sendPoll: vi.fn(), sendPayload: vi.fn() },
    });
    setActivePluginRegistry(active);
    expect(bootstrapOutboundChannelPlugin({ ...discordParams, action: "poll" })).toBe(active);
    await expect(
      resolveMessageChannelSelection({ ...discordParams, action: "poll" }),
    ).resolves.toMatchObject({ plugin: active.channels[0]?.plugin });
    loaderMocks.loadPluginRegistryHandle.mockReturnValue(active);
    expect(bootstrapOutboundChannelPlugin({ ...discordParams, action: "send" })).toBeUndefined();
    await expect(
      resolveMessageChannelSelection({ ...discordParams, action: "send" }),
    ).rejects.toThrow("Channel is unavailable: discord");
  });

  it("uses an active action-only handler without exposing ordinary outbound support", () => {
    const active = discordRegistry({
      actions: {
        describeMessageTool: () => ({ actions: ["send"] }),
        supportsAction: ({ action }: { action: string }) => action === "send",
        handleAction: vi.fn(async () => ({ content: [] })),
      },
    });
    setActivePluginRegistry(active);
    expect(bootstrapOutboundChannelPlugin({ ...discordParams, action: "send" })).toBe(active);
    expect(loaderMocks.loadPluginRegistryHandle).not.toHaveBeenCalled();
    loaderMocks.loadPluginRegistryHandle.mockReturnValue(active);
    expect(bootstrapOutboundChannelPlugin({ ...discordParams, action: "react" })).toBeUndefined();
    expect(bootstrapOutboundChannelPlugin(discordParams)).toBeUndefined();
  });

  it.each([
    ["active", "send"],
    ["active", "react"],
    ["scoped", "send"],
    ["scoped", "react"],
  ] as const)(
    "respects the %s handler's %s refusal without reloading the plugin",
    async (scope, action) => {
      const channel = createChannelTestPluginBase({ id: "live-archive" });
      const fallback = { ...createChannelTestPluginBase({ id: "fallback" }), outbound };
      const handleAction = vi.fn();
      const actions = { supportsAction: vi.fn(() => false), handleAction };
      const live = createTestRegistry([
        { pluginId: channel.id, source: "live", plugin: { ...channel, actions } },
        { pluginId: fallback.id, source: "live", plugin: fallback },
      ]);
      const fresh = registry(
        { ...channel, actions: { supportsAction: () => true, handleAction } },
        channel.id,
      );
      setActivePluginRegistry(scope === "active" ? live : fresh);
      loaderMocks.loadPluginRegistryHandle.mockReturnValue(fresh);
      const select = () =>
        resolveMessageChannelSelection({
          channel: channel.id,
          cfg: { channels: { [channel.id]: {} } },
          action,
          fallbackChannel: fallback.id,
        });
      const result = scope === "scoped" ? withPluginRuntimeRegistryScope(live, select) : select();
      await expect(result).rejects.toThrow(
        `Message action ${action} not supported for channel ${channel.id}.`,
      );
      expect(actions.supportsAction).toHaveBeenCalledWith({ action });
      expect(loaderMocks.loadPluginRegistryHandle).not.toHaveBeenCalled();
      expect(handleAction).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    "uses the cold group's own account for implicit replies (enabled=%s)",
    async (enabled) => {
      const { runMessageAction } = await import("./message-action-runner.js");
      const base = createChannelTestPluginBase({
        id: "cold-archive",
        capabilities: { chatTypes: ["group"] },
        config: { resolveAccount: () => ({ enabled }) },
      });
      const handleAction = vi.fn(async () => jsonResult({ ok: true, messageId: "delivered" }));
      setActivePluginRegistry(createEmptyPluginRegistry());
      const opsWorkspace = path.resolve("/tmp/openclaw-ops");
      const active = registry(
        {
          ...base,
          messaging: { targetResolver: { looksLikeId: () => true } },
          actions: { describeMessageTool: () => ({ actions: ["send"] }), handleAction },
        },
        base.id,
      );
      loaderMocks.loadPluginRegistryHandle.mockImplementation(
        ({ workspaceDir }: { workspaceDir?: string }) =>
          workspaceDir === opsWorkspace ? active : createEmptyPluginRegistry(),
      );
      const result = await runMessageAction({
        cfg: {
          agents: {
            ...explicitFleetDiscordConfig.agents,
            defaults: { systemAgent: { agentId: "research" } },
          },
          channels: { [base.id]: {} },
        },
        action: "send",
        params: { message: "hello" },
        sessionKey: "agent:ops:cold-archive:group:42",
        sourceReplyDeliveryMode: "message_tool_only",
        toolContext: {
          currentChannelProvider: base.id,
          currentChannelId: "42",
          currentMessagingTarget: "group:42",
        },
      });
      expect(result).toMatchObject(
        enabled
          ? { handledBy: "plugin", channel: base.id, to: "group:42" }
          : { handledBy: "internal-source", channel: "webchat", to: "current-run" },
      );
      expect(loaderMocks.loadPluginRegistryHandle).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceDir: opsWorkspace }),
      );
      expect(handleAction).toHaveBeenCalledTimes(enabled ? 1 : 0);
    },
  );

  it("leaves a delegated cold read target for the Gateway", async () => {
    const { runMessageAction } = await import("./message-action-runner.js");
    const base = createChannelTestPluginBase({ id: "cold-archive" });
    const looksLikeId = vi.fn(() => true);
    const handleAction = vi.fn();
    setActivePluginRegistry(createEmptyPluginRegistry());
    loaderMocks.loadPluginRegistryHandle.mockReturnValue(
      registry(
        {
          ...base,
          messaging: { targetResolver: { looksLikeId } },
          actions: {
            describeMessageTool: () => ({ actions: ["read"] }),
            resolveExecutionMode: () => "gateway",
            handleAction,
          },
        },
        base.id,
      ),
    );
    const calls: OutboundGatewayRequest[] = [];
    await runMessageAction({
      cfg: { channels: { [base.id]: {} } },
      action: "read",
      params: { channel: base.id, target: "group:42" },
      conversationReadOrigin: "delegated",
      gateway: {
        clientName: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
        mode: GATEWAY_CLIENT_MODES.BACKEND,
        request: async <T>(request: OutboundGatewayRequest): Promise<T> => {
          expect(getPluginRuntimeGatewayRequestScope()?.pluginRegistry).toBeUndefined();
          calls.push(request);
          return { ok: true } as T;
        },
      },
    });
    expect(calls).toMatchObject([
      { method: "message.action", params: { action: "read", params: { to: "group:42" } } },
    ]);
    expect(looksLikeId).not.toHaveBeenCalled();
    expect(handleAction).not.toHaveBeenCalled();
  });

  it("activates a delegated read in the receiving Gateway's agent workspace", async () => {
    const { sendHandlers } = await import("../../gateway/server-methods/send.js");
    const { makeContext, createMessageMethodTestDriver } =
      await import("../../gateway/server-methods/send.test-support.js");
    const { messageActionClientForTests, directCliClientForTests } =
      await import("../../gateway/server-methods/send.test-helpers.js");
    const { runMessageActionRequest } = createMessageMethodTestDriver(() => sendHandlers);
    const base = createChannelTestPluginBase({
      id: "cold-archive",
      capabilities: { chatTypes: ["group"] },
    });
    const root = registry(base, base.id, "setup");
    setActivePluginRegistry(root);
    const looksLikeId = vi.fn(() => true);
    const handleAction = vi.fn(async () => {
      expect(getPluginRuntimeGatewayRequestScope()?.pluginRegistry).toBe(runtime);
      return jsonResult({ ok: true });
    });
    const runtime = registry(
      {
        ...base,
        messaging: { targetResolver: { looksLikeId } },
        actions: {
          describeMessageTool: () => ({ actions: ["read"] }),
          resolveExecutionMode: () => "gateway",
          handleAction,
        },
      },
      base.id,
    );
    const workspace = path.resolve("/tmp/openclaw-ops");
    loaderMocks.loadPluginRegistryHandle.mockImplementation(
      ({ workspaceDir }: { workspaceDir?: string }) =>
        workspaceDir === workspace ? runtime : createEmptyPluginRegistry(),
    );
    const context = makeContext(() => ({
      agents: {
        ...explicitFleetDiscordConfig.agents,
        defaults: { systemAgent: { agentId: "research" } },
      },
      channels: { [base.id]: { enabled: true } },
    }));
    const sessionKey = "agent:ops:cold-archive:group:42";
    const client = messageActionClientForTests(sessionKey, {
      agentId: "ops",
      messageActionContext: {
        expiresAtMs: Date.now() + 60_000,
        requesterAccountId: "default",
        requesterSenderId: "caller",
        toolContext: {
          currentChannelProvider: base.id,
          currentChatType: "group",
          currentChannelId: "42",
          currentMessagingTarget: "group:42",
        },
      },
    });
    const read = (to: string) =>
      runMessageActionRequest(
        {
          channel: base.id,
          action: "read",
          params: { to },
          sessionKey,
          accountId: "default",
          idempotencyKey: to,
        },
        client,
        context,
      );

    const direct = await runMessageActionRequest(
      {
        channel: base.id,
        action: "read",
        params: { to: "group:42" },
        sessionKey,
        idempotencyKey: "loaded-only",
      },
      directCliClientForTests(),
      context,
    );
    expect(direct.respond.mock.calls[0]?.[0]).toBe(false);
    expect(loaderMocks.loadPluginRegistryHandle).not.toHaveBeenCalled();

    const accepted = await read("group:42");
    expect(accepted.respond.mock.calls[0]).toMatchObject([
      true,
      { ok: true },
      undefined,
      { channel: base.id },
    ]);
    expect(handleAction).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        action: "read",
        channel: base.id,
        agentId: "ops",
        requesterAccountId: "default",
        accountId: "default",
        params: expect.objectContaining({ to: "group:42" }),
      }),
    );
    expect(looksLikeId).toHaveBeenCalled();
    looksLikeId.mockClear();
    const rejected = await read("group:99");
    expect(rejected.respond.mock.calls[0]?.[0]).toBe(false);
    expect(rejected.respond.mock.calls[0]?.[2]).toMatchObject({
      message: expect.stringContaining("requires the exact current conversation and account"),
    });
    expect(looksLikeId).not.toHaveBeenCalled();
    expect(handleAction).toHaveBeenCalledOnce();
    expect(getActivePluginRegistry()).toBe(root);
    expect(getPluginRuntimeGatewayRequestScope()?.pluginRegistry).toBeUndefined();
  });

  it.each(["absent", "scoped setup"])(
    "dispatches with the selected cold action registry when the live plugin is %s",
    async (mode) => {
      const { runMessageAction } = await import("./message-action-runner.js");
      const base = createChannelTestPluginBase({
        id: "cold-archive",
        capabilities: { chatTypes: ["group"] },
      });
      const other = vi.fn(async () => jsonResult({ ok: true, messageId: "other" }));
      const root =
        mode === "absent"
          ? createEmptyPluginRegistry()
          : registry({ ...base, actions: { handleAction: other } }, "root");
      setActivePluginRegistry(root);
      const setup = mode === "absent" ? undefined : registry(base, base.id, "setup");
      const current = () => getPluginRuntimeGatewayRequestScope()?.pluginRegistry;
      const receive = vi.fn(async () => {
        expect(current()).toBe(runtime);
        return jsonResult({ ok: true, messageId: "delivered" });
      });
      const runtime = registry(
        {
          ...base,
          messaging: { targetResolver: { looksLikeId: () => true } },
          actions: {
            describeMessageTool: () => ({ actions: ["send"] }),
            handleAction: receive,
          },
        },
        base.id,
      );
      loaderMocks.loadPluginRegistryHandle.mockReturnValue(runtime);

      await withPluginRuntimeRegistryScope(setup, async () => {
        const result = await runMessageAction({
          cfg: { channels: { [base.id]: { enabled: true } } },
          action: "send",
          params: { channel: base.id, target: "group:42", message: "hello" },
        });
        expect(result).toMatchObject({
          kind: "send",
          handledBy: "plugin",
          channel: base.id,
          to: "group:42",
        });
        expect(current()).toBe(setup);
      });
      expect(receive).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          action: "send",
          params: expect.objectContaining({ to: "group:42" }),
        }),
      );
      expect(other).not.toHaveBeenCalled();
      expect(getActivePluginRegistry()).toBe(root);
    },
  );

  it.each([
    { stage: "discovery", eligible: ["other"], expectedOwners: [] },
    { stage: "registration", eligible: ["other", "selected"], expectedOwners: ["selected"] },
  ])("does not switch owners during cold action $stage", async ({ eligible, expectedOwners }) => {
    const { runMessageAction } = await import("./message-action-runner.js");
    const base = createChannelTestPluginBase({ id: "cold-archive" });
    const handleAction = vi.fn(async () => jsonResult({ ok: true, messageId: "other" }));
    const other = registry({ ...base, actions: { handleAction } }, "other");
    const setup = registry(base, "selected", "setup");
    setActivePluginRegistry(other);
    loaderMocks.resolveDiscoverableScopedChannelPluginIds.mockReturnValueOnce(eligible);
    loaderMocks.loadPluginRegistryHandle.mockReturnValue(other);
    await expect(
      withPluginRuntimeRegistryScope(setup, () =>
        runMessageAction({
          cfg: { channels: { [base.id]: { enabled: true } } },
          action: "send",
          params: { channel: base.id, target: "group:42", message: "hello" },
        }),
      ),
    ).rejects.toThrow("Message action send not supported for channel cold-archive.");
    expect(loaderMocks.loadPluginRegistryHandle.mock.calls).toEqual(
      expectedOwners.map((owner) => [expect.objectContaining({ onlyPluginIds: [owner] })]),
    );
    expect(handleAction).not.toHaveBeenCalled();
  });

  it("keeps the current group fallback when an eligible owner has no runtime registration", async () => {
    const base = createChannelTestPluginBase({ id: "cold-archive" });
    const fallback = { ...createChannelTestPluginBase({ id: "fallback" }), outbound };
    const setup = createTestRegistry([
      { pluginId: base.id, source: "setup", plugin: base },
      { pluginId: fallback.id, source: "live", plugin: fallback },
    ]);
    loaderMocks.loadPluginRegistryHandle.mockReturnValue(createEmptyPluginRegistry());
    await expect(
      withPluginRuntimeRegistryScope(setup, () =>
        resolveMessageChannelSelection({
          channel: base.id,
          cfg: { channels: { [base.id]: {} } },
          action: "send",
          fallbackChannel: fallback.id,
        }),
      ),
    ).resolves.toMatchObject({ channel: fallback.id });
    expect(loaderMocks.loadPluginRegistryHandle).toHaveBeenCalledWith(
      expect.objectContaining({ onlyPluginIds: [base.id] }),
    );
  });

  it("preserves a cold action refusal before considering the current group", async () => {
    const fallback = { ...createChannelTestPluginBase({ id: "fallback" }), outbound };
    setActivePluginRegistry(registry(fallback, "fallback"));
    const actions = { supportsAction: vi.fn(() => false), handleAction: vi.fn() };
    const cold = createChannelTestPluginBase({ id: "cold-archive" });
    const loadCold = (fields: object) =>
      loaderMocks.loadPluginRegistryHandle.mockReturnValue(
        registry({ ...cold, ...fields }, cold.id),
      );
    loadCold({ actions });
    const selection = {
      channel: cold.id,
      cfg: { channels: { [cold.id]: {} } },
      action: "send",
      fallbackChannel: fallback.id,
    } as const;

    await expect(resolveMessageChannelSelection(selection)).rejects.toThrow(
      "Message action send not supported for channel cold-archive.",
    );
    const { runMessageAction } = await import("./message-action-runner.js");
    await expect(
      runMessageAction({
        cfg: selection.cfg,
        action: "send",
        sessionKey: "agent:main:cold-archive:group:42",
        sourceReplyDeliveryMode: "message_tool_only",
        toolContext: {
          currentChannelProvider: cold.id,
          currentChannelId: "42",
          currentMessagingTarget: "group:42",
        },
        params: { message: "hello" },
      }),
    ).rejects.toThrow("Message action send not supported for channel cold-archive.");
    expect(actions.handleAction).not.toHaveBeenCalled();
    expect(loaderMocks.loadPluginRegistryHandle).toHaveBeenCalledWith(
      expect.objectContaining({ onlyPluginIds: [cold.id] }),
    );
    expect(actions.supportsAction).toHaveBeenCalledWith({ action: "send" });
    expect(getActivePluginRegistry()?.channels[0]?.plugin).toBe(fallback);

    loadCold({
      actions: {
        ...actions,
        supportsAction: () => {
          throw new Error("action unavailable");
        },
      },
    });
    await expect(resolveMessageChannelSelection(selection)).rejects.toThrow("action unavailable");

    loadCold({ actions, outbound });
    await expect(resolveMessageChannelSelection(selection)).resolves.toMatchObject({
      channel: cold.id,
      plugin: { outbound },
    });
  });

  it("keeps an activated plugin-owned legacy action without a supportsAction predicate", () => {
    const active = discordRegistry({
      actions: {
        describeMessageTool: () => ({ actions: ["send"] }),
        handleAction: vi.fn(async () => ({ content: [] })),
      },
    });
    loaderMocks.loadPluginRegistryHandle.mockReturnValue(active);
    expect(bootstrapOutboundChannelPlugin({ ...discordParams, action: "send" })).toBe(active);
    expect(getActivePluginRegistry()?.channels[0]?.plugin.actions).toBeUndefined();
  });

  it("activates the scoped setup shell without borrowing a cached same-id root sender", () => {
    const base = createChannelTestPluginBase({ id: "discord" });
    const root = { ...base };
    const activated = {
      ...base,
      outbound: { deliveryMode: "direct" as const, sendText: vi.fn() },
    };
    setActivePluginRegistry(registry(root, "root"));
    const setupRegistry = registry(base, "selected", "setup");
    const runtimeRegistry = registry(activated, "selected", "runtime");
    const prior = registry(activated, "root", "prior");
    loaderMocks.loadPluginRegistryHandle.mockReturnValue(prior);
    expect(bootstrapOutboundChannelPlugin(discordParams)).toBe(prior);
    loaderMocks.loadPluginRegistryHandle.mockClear();
    loaderMocks.loadPluginRegistryHandle.mockReturnValue(runtimeRegistry);

    expect(
      withPluginRuntimeRegistryScope(setupRegistry, () =>
        bootstrapOutboundChannelPlugin(discordParams),
      ),
    ).toBe(runtimeRegistry);
    expect(loaderMocks.loadPluginRegistryHandle).toHaveBeenCalledOnce();
    expect(getActivePluginRegistry()?.channels[0]?.plugin).toBe(root);
  });

  it("resolves durable message capabilities inside the scoped handle", async () => {
    loadDiscord({
      message: {
        durableFinal: { capabilities: { text: true, silent: true } },
        send: { text: async () => ({ messageId: "1" }) },
      },
    });
    await expect(durable({ text: true, silent: true })).resolves.toEqual({
      ok: true,
      automaticUnknownSendReconciliation: false,
    });
  });

  it.each(["outbound", "message"] as const)(
    "retains the scoped %s transport and its durable capabilities through delivery",
    async (transport) => {
      const base = createChannelTestPluginBase({ id: "discord" });
      const rootSend = vi.fn(async () => ({ channel: "discord", messageId: "root" }));
      const sendRegistries: ReturnType<typeof requireActivePluginRegistry>[] = [];
      const scopedSend = vi.fn(async () => {
        sendRegistries.push(requireActivePluginRegistry());
        return { channel: "discord", messageId: "scoped" };
      });
      const message = (send: typeof rootSend, id: string) => ({
        send: {
          text: async () => {
            await send();
            return {
              receipt: {
                primaryPlatformMessageId: id,
                platformMessageIds: [id],
                sentAt: 1,
                parts: [{ platformMessageId: id, kind: "text" as const, index: 0 }],
              },
            };
          },
        },
      });
      const root = {
        ...base,
        outbound: { deliveryMode: "direct" as const, sendText: rootSend },
        message: {
          ...message(rootSend, "root"),
          durableFinal: { capabilities: { text: true, silent: true } },
        },
      };
      const scoped = {
        ...base,
        ...(transport === "outbound"
          ? { outbound: { deliveryMode: "direct" as const, sendText: scopedSend } }
          : { message: message(scopedSend, "scoped") }),
      };
      setActivePluginRegistry(registry(root, "root"));
      const scopedRegistry = registry(scoped, "scoped");

      const sender = await withPluginRuntimeRegistryScope(scopedRegistry, async () => {
        await expect(durable({ silent: true })).resolves.toEqual({
          ok: false,
          reason: "capability_mismatch",
          capability: "silent",
        });
        return await handler();
      });
      await expect(sender.sendText("hello")).resolves.toMatchObject({ messageId: "scoped" });
      expect(sendRegistries).toEqual([scopedRegistry]);
      expect(rootSend).not.toHaveBeenCalled();
      expect(loaderMocks.loadPluginRegistryHandle).not.toHaveBeenCalled();
    },
  );
});
