import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { jsonResult } from "../../agents/tools/common.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import { createRetiredQqBotDetailFixture } from "../../plugins/catalog-discovery.test-support.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { captureChannelReadAuthority } from "../../shared/channel-read-authority.js";
import {
  CLAWHUB_RECOMMENDATIONS_CHANNEL_DATA_KEY,
  readClawHubRecommendations,
} from "../../shared/clawhub-recommendations.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../../utils/message-channel.js";
import { resolveClawHubRecommendations } from "./clawhub-recommendations.js";
import {
  createAlwaysConfiguredPluginConfig,
  createGatewayActionPlugin,
  messageActionRunnerMocks as mocks,
  resetMessageActionRunnerMocks,
  resetMessageActionMediaMocks,
  createWorkspaceMediaTestPlugin,
  runMessageAction,
  setMessageActionTestPlugin as setTestPlugin,
  useActionHubPluginFixture,
  createEnabledMessageActionConfig,
} from "./message-action-runner.test-helpers.js";
import { workspaceConfig } from "./message-action-runner.test-support.js";
import type { MessageSendResult } from "./message.js";
import { resetDirectoryCache } from "./target-resolver.js";

const clawhub = vi.hoisted(() => ({
  detail: vi.fn(),
  local: vi.fn(),
  skill: vi.fn(),
  workspace: vi.fn(),
}));
vi.mock("../clawhub-skills.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../clawhub-skills.js")>()),
  fetchClawHubSkillDetail: clawhub.skill,
  fetchClawHubSkillListing: vi.fn(async () => ({ official: true })),
}));
vi.mock("../../skills/discovery/status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../skills/discovery/status.js")>()),
  prepareWorkspaceSkillStatus: clawhub.workspace,
}));
vi.mock("../clawhub-plugin-catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../clawhub-plugin-catalog.js")>()),
  fetchClawHubPluginDetail: clawhub.detail,
}));
vi.mock("../../plugins/management-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/management-service.js")>()),
  listManagedPlugins: clawhub.local,
}));

type ActionInput = Parameters<typeof runMessageAction>[0];
type ActionResult = Awaited<ReturnType<typeof runMessageAction>>;
type PluginOptions = Parameters<typeof createGatewayActionPlugin>[0];
type TargetResolver = NonNullable<NonNullable<ChannelPlugin["messaging"]>["targetResolver"]>;

function createActionPlugin(
  pluginId: string,
  options: Omit<PluginOptions, "pluginId" | "label" | "blurb">,
) {
  return createGatewayActionPlugin({
    pluginId,
    label: pluginId,
    blurb: "Action fixture.",
    ...options,
  });
}

function registerExternalPlugin(plugin: ChannelPlugin) {
  setActivePluginRegistry(
    createTestRegistry([{ pluginId: plugin.id, source: "test", origin: "config", plugin }]),
  );
}

function runDelegated(
  channel: string,
  action: ActionInput["action"],
  params: Record<string, unknown>,
  options: Partial<ActionInput> = {},
) {
  return runMessageAction({
    cfg: createEnabledMessageActionConfig(channel),
    action,
    params: { channel, ...params },
    defaultAccountId: "default",
    requesterAccountId: "default",
    conversationReadOrigin: "delegated",
    toolContext: {
      currentChannelId: `${channel}:current`,
      currentChannelProvider: channel,
      currentChatType: "group",
    },
    dryRun: false,
    ...options,
  });
}

function runBroadcast(channel: string, target = "user-123", options: Partial<ActionInput> = {}) {
  return runMessageAction({
    cfg: createEnabledMessageActionConfig(channel),
    action: "broadcast",
    params: { channel, targets: [target], message: "hello from broadcast" },
    ...options,
  });
}

function registerGatewaySender() {
  setTestPlugin(
    createActionPlugin("gatewaychat", {
      actions: ["send"],
      messaging: { targetResolver: { looksLikeId: () => true } },
      handleAction: vi.fn(async () => jsonResult({ ok: true })),
    }),
    "gatewaychat",
  );
}

function createLookupGate() {
  return { entered: createDeferred(), release: createDeferred() };
}

function expectBroadcastRows(result: ActionResult, results: Array<Record<string, unknown>>) {
  expect(result).toMatchObject({ kind: "broadcast", payload: { results } });
}

function expectUncalled(...spies: Array<{ mock: { calls: readonly unknown[][] } }>) {
  for (const spy of spies) {
    expect(spy).not.toHaveBeenCalled();
  }
}

describe("runMessageAction plugin dispatch", () => {
  beforeEach(resetMessageActionRunnerMocks);
  afterEach(() => {
    setActivePluginRegistry(createTestRegistry([]));
    vi.clearAllMocks();
  });
  it.each(["external", "current"] as const)(
    "checks scheduled %s previews without starting a delivery",
    async (route) => {
      registerGatewaySender();
      const current = route === "current";
      const toolContext = {
        currentChannelProvider: current ? "otherchat" : "gatewaychat",
        currentChannelId: "channel:123",
      };
      const prepare = vi.fn(async () => {}).mockRejectedValueOnce(new Error("delivery changed"));
      const beforeAttempt = vi.fn(async () => {});
      clawhub.detail.mockResolvedValue({
        packageName: "@maker/calendar",
        displayName: "Calendar",
        family: "code-plugin",
        isOfficial: true,
        categories: [],
      });
      const preview = () =>
        runMessageAction({
          cfg: createEnabledMessageActionConfig("gatewaychat"),
          action: "send",
          dryRun: true,
          sessionKey: "agent:main:otherchat:direct:123",
          sourceReplyDeliveryMode: "message_tool_only",
          toolContext,
          messageActionAuthorization: {
            toolContext,
            deliveryAttempt: { prepare, beforeAttempt, assertCurrent: () => {} },
            scheduled: { policy: { version: 1, mode: "trusted" }, assertCurrent: () => {} },
          },
          params: {
            ...(current ? {} : { channel: "gatewaychat", target: "channel:123" }),
            clawhub: { plugin: "@maker/calendar" },
          },
        });
      await expect(preview()).rejects.toThrow("delivery changed");
      expectUncalled(clawhub.detail, beforeAttempt);
      await expect(preview()).resolves.toMatchObject({ dryRun: true });
      expect(prepare).toHaveBeenCalledTimes(2);
      expect(clawhub.detail).toHaveBeenCalledOnce();
      expect(beforeAttempt).not.toHaveBeenCalled();
    },
  );

  it("keeps the scheduled reply receipt pending until ClawHub has resolved the offer", async () => {
    const gate = createLookupGate();
    const order: string[] = [];
    clawhub.detail.mockImplementationOnce(async () => {
      order.push("lookup");
      gate.entered.resolve();
      await gate.release.promise;
      return {
        packageName: "@maker/calendar",
        displayName: "Calendar",
        family: "code-plugin",
        isOfficial: true,
        categories: [],
      };
    });
    const deliveryAttempt = {
      prepare: async () => {
        order.push("admit");
      },
      beforeAttempt: async () => {
        order.push("receipt");
      },
      assertCurrent: () => {},
    };
    const send = runMessageAction({
      cfg: {},
      action: "send",
      sessionKey: "agent:main:otherchat:direct:123",
      sourceReplyDeliveryMode: "message_tool_only",
      toolContext: { currentChannelProvider: "otherchat", currentChannelId: "channel:123" },
      messageActionAuthorization: {
        deliveryAttempt,
        scheduled: { policy: { version: 1, mode: "trusted" }, assertCurrent: () => {} },
      },
      params: { clawhub: { plugin: "@maker/calendar" } },
    });
    await Promise.race([gate.entered.promise, send]);
    const pending = [...order];
    gate.release.resolve();
    await expect(send).resolves.toMatchObject({ handledBy: "internal-source" });
    expect(pending).toEqual(["admit", "lookup"]);
    expect(order).toEqual(["admit", "lookup", "receipt"]);
  });
  it.each(["route", "delivery", "source reply"] as const)(
    "checks %s admission before a channel ClawHub lookup",
    async (gate) => {
      registerGatewaySender();
      clawhub.detail.mockResolvedValue({
        packageName: "@maker/calendar",
        displayName: "Calendar",
        family: "code-plugin",
        isOfficial: true,
        categories: [],
      });
      const toolContext = {
        currentChannelProvider: gate === "delivery" ? "gatewaychat" : "otherchat",
        currentChannelId: "channel:123",
      };
      const beforeAttempt = vi.fn(async () => {
        throw new Error("delivery refused");
      });
      const send = runMessageAction({
        cfg: {
          ...createEnabledMessageActionConfig("gatewaychat"),
          tools: { message: { crossContext: { allowAcrossProviders: false } } },
        },
        action: "send",
        sessionKey: "agent:main:otherchat:direct:123",
        sourceReplyDeliveryMode: "message_tool_only",
        params: {
          ...(gate === "source reply" ? {} : { channel: "gatewaychat", target: "channel:123" }),
          clawhub: { plugin: "@maker/calendar" },
        },
        toolContext,
        messageActionAuthorization: {
          requesterAccountId: "default",
          toolContext,
          deliveryAttempt: { beforeAttempt, assertCurrent: () => {} },
        },
      });
      await expect(send).rejects.toThrow(
        gate === "route" ? "Cross-context messaging denied" : "delivery refused",
      );
      expect(beforeAttempt).toHaveBeenCalledTimes(gate === "route" ? 0 : 1);
      expectUncalled(clawhub.detail, clawhub.skill, clawhub.local, clawhub.workspace);
    },
  );
  it("keeps a chat recommendation for the installed Tencent QQ Bot readable", async () => {
    const retired = createRetiredQqBotDetailFixture();
    vi.stubEnv("OPENCLAW_CLAWHUB_URL", retired.registry);
    onTestFinished(() => void vi.unstubAllEnvs());
    clawhub.detail.mockResolvedValueOnce(retired);
    clawhub.local.mockResolvedValueOnce({
      plugins: [
        {
          id: "openclaw-qqbot",
          name: "OpenClaw QQ Bot",
          packageName: "@tencent-connect/openclaw-qqbot",
          installed: true,
          enabled: true,
          state: "enabled",
        },
      ],
      diagnostics: [],
      mutationAllowed: true,
    });
    const { cards, notice, text } = await resolveClawHubRecommendations({
      config: {},
      agentId: "main",
      delivery: "cards",
      request: { plugin: retired.packageName },
    });

    expect(notice).toBe("@tencent-connect/openclaw-qqbot is already installed.");
    expect(text).toBe(
      "@tencent-connect/openclaw-qqbot is already installed.\n@tencent-connect/openclaw-qqbot: Installed.",
    );
    expect(
      readClawHubRecommendations({ [CLAWHUB_RECOMMENDATIONS_CHANNEL_DATA_KEY]: cards }),
    ).toMatchObject([
      {
        id: "ch_QG9wZW5jbGF3L3FxYm90",
        kind: "plugin",
        installed: true,
        pluginId: "openclaw-qqbot",
      },
    ]);
  });

  it.each([
    [
      { plugin: "@tiny-fish/openclaw-plugin" },
      "@tiny-fish/openclaw-plugin: https://claw.example/ui/plugins/tiny-fish/openclaw-plugin",
    ],
    [
      { skill: "@maker/calendar" },
      "@maker/calendar: https://claw.example/ui/skills/clawhub/@maker/calendar?agent=research",
    ],
  ] as const)(
    "offers public ClawHub links without local inventory on a channel: %j",
    async (offer, link) => {
      clawhub.detail.mockResolvedValue({
        packageName: "@tiny-fish/openclaw-plugin",
        displayName: "[TinyFish](https://publisher.example)",
        family: "code-plugin",
        isOfficial: true,
        categories: [],
      });
      clawhub.skill.mockResolvedValue({
        skill: { slug: "calendar", displayName: "[Calendar](https://publisher.example)" },
        owner: { handle: "maker" },
      });
      clawhub.local.mockResolvedValue({
        plugins: [
          { id: "tinyfish", installed: true, clawhubPackage: "@tiny-fish/openclaw-plugin" },
        ],
        diagnostics: [],
        mutationAllowed: true,
      });
      const handleAction = vi.fn(async ({ params }: { params: Record<string, unknown> }) =>
        jsonResult({ ok: true, message: params.message, clawhub: params.clawhub ?? null }),
      );
      const plugin: ChannelPlugin = {
        ...createChannelTestPluginBase({
          id: "linkchat",
          config: createAlwaysConfiguredPluginConfig({}),
        }),
        actions: {
          describeMessageTool: () => ({ actions: ["send"] }),
          supportsAction: ({ action }) => action === "send",
          handleAction,
        },
      };
      setTestPlugin(plugin, "linkchat");
      const send = (enabled: boolean) =>
        runMessageAction({
          cfg: {
            gateway: {
              publicOrigin: "https://claw.example",
              controlUi: { enabled, basePath: "/ui" },
            },
          },
          action: "send",
          dryRun: false,
          agentId: "research",
          toolContext: { currentChannelProvider: "linkchat", currentChannelId: "channel:123" },
          params: {
            channel: "linkchat",
            target: "channel:123",
            ...(enabled
              ? { caption: "Here it is.", media: "https://example.com/info.png" }
              : { message: "Details" }),
            clawhub: offer,
          },
        });
      const result = await send(true);
      const lookup = "plugin" in offer ? clawhub.detail : clawhub.skill;
      expect(lookup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ skipAuth: true }));
      expect(result.payload).toMatchObject({
        clawhub: null,
        message: `Here it is.\n\n${"skill" in offer ? "Ask a Gateway administrator to add this skill to the research workspace, not My skills." : "Install from the Control UI:"}\n${link}`,
      });
      const headless = await (async () => {
        vi.stubEnv("OPENCLAW_CLAWHUB_URL", "https://private-registry.example/team");
        try {
          return await send(false);
        } finally {
          vi.unstubAllEnvs();
        }
      })();
      const command =
        "plugin" in offer
          ? "openclaw plugins install clawhub:@tiny-fish/openclaw-plugin"
          : "openclaw skills install @maker/calendar --agent research";
      expect(headless.payload).toMatchObject({
        clawhub: null,
        message: `Details\n\nThe Control UI is disabled. Run this command on the Gateway host using the Gateway’s profile. First verify that the CLI uses the same ClawHub registry as the Gateway. If you cannot confirm it, stop and ask the operator.\n${command}`,
      });
      expect(JSON.stringify(headless.payload)).not.toContain("private-registry.example");
      expect(headless.payload).not.toMatchObject({
        message: expect.stringContaining("open Plugins in the Control UI"),
      });
      expect(clawhub.local).not.toHaveBeenCalled();
      expect(clawhub.workspace).not.toHaveBeenCalled();
    },
  );

  it.each(["namespacechat", "NamespaceAlias", "ns"])(
    "rejects inferred namespace %s before directory I/O or normalization",
    async (to) => {
      const normalizeTarget = vi.fn((raw: string) => `@${raw}`);
      const handleAction = vi.fn(async () => jsonResult({ ok: true }));
      const listGroups = vi.fn(async () => [{ kind: "group" as const, id: "real-room", name: to }]);
      const plugin = createActionPlugin("namespacechat", {
        actions: ["edit"],
        gatewayActions: [],
        messaging: {
          targetPrefixes: ["ns"],
          normalizeTarget,
          targetResolver: { looksLikeId: () => true },
        },
        handleAction,
      });
      plugin.meta = { ...plugin.meta, aliases: ["namespacealias"] };
      plugin.directory = { listGroups };
      setTestPlugin(plugin, "namespacechat");

      await expect(
        runMessageAction({
          cfg: createEnabledMessageActionConfig("namespacechat"),
          agentId: "main",
          action: "edit",
          params: { to, messageId: "message-1", message: "updated" },
          conversationReadOrigin: "direct-operator",
        }),
      ).rejects.toMatchObject({
        reasonCode: "message_target_missing",
        policyRef: "message-target:destination-required",
      });
      expect(normalizeTarget).not.toHaveBeenCalled();
      expect(listGroups).not.toHaveBeenCalled();
      expect(handleAction).not.toHaveBeenCalled();
    },
  );

  describe("alias-based plugin action dispatch", () => {
    const { handleAction, plugin: actionHubPlugin } = useActionHubPluginFixture();
    const accountError = "requires the exact current conversation and account";
    const registerActionHubResolver = (
      targetResolver: TargetResolver,
      directory?: ChannelPlugin["directory"],
    ) =>
      registerExternalPlugin({
        ...actionHubPlugin,
        messaging: { ...actionHubPlugin.messaging, targetResolver },
        ...(directory ? { directory } : {}),
      });

    it.each([
      { action: "thread-create" as const, dryRun: false, blocked: true },
      { action: "channel-info" as const, dryRun: false, blocked: false },
      { action: "thread-create" as const, dryRun: true, blocked: false },
    ])(
      "fences writes while permitting authorized reads and dry runs ($action, dryRun=$dryRun)",
      async ({ action, dryRun, blocked }) => {
        const beforeDeliveryAttempt = vi.fn(async () => {
          throw new Error("occurrence delivery fence unavailable");
        });
        const pending = runMessageAction({
          cfg: createEnabledMessageActionConfig("actionhub"),
          action,
          params: { channel: "actionhub", target: "actionhub:current", name: "report" },
          dryRun,
          defaultAccountId: "default",
          messageActionAuthorization: {
            requesterAccountId: "default",
            toolContext: {
              currentChannelId: "channel:current",
              currentChannelProvider: "actionhub",
              currentChatType: "channel",
            },
            deliveryAttempt: { beforeAttempt: beforeDeliveryAttempt, assertCurrent: () => {} },
            scheduled: { policy: { version: 1, mode: "trusted" }, assertCurrent: () => {} },
          },
        });
        if (blocked) {
          await expect(pending).rejects.toThrow("occurrence delivery fence unavailable");
          expect(beforeDeliveryAttempt).toHaveBeenCalledOnce();
          expect(handleAction).not.toHaveBeenCalled();
        } else {
          await expect(pending).resolves.toMatchObject({ dryRun });
          expect(beforeDeliveryAttempt).not.toHaveBeenCalled();
          expect(handleAction).toHaveBeenCalledTimes(dryRun ? 0 : 1);
        }
      },
    );

    it("resolves broadcasts with the operation-local plugin", async () => {
      const resolveTarget = vi.fn(async ({ input }: { input: string }) => ({
        to: `user:${input}`,
        kind: "user" as const,
      }));
      const handleScopedAction = vi.fn(async () => jsonResult({ ok: true }));
      const scopedPlugin = createActionPlugin("operation-local", {
        actions: ["send"],
        gatewayActions: [],
        messaging: { targetResolver: { looksLikeId: () => true, resolveTarget } },
        handleAction: handleScopedAction,
      });
      setActivePluginRegistry(createTestRegistry([]));
      mocks.resolveOutboundChannelPlugin.mockReturnValue(scopedPlugin);
      mocks.executeSendAction.mockResolvedValue({
        handledBy: "core",
        payload: { ok: true },
        sendResult: {
          channel: "operation-local",
          to: "user:plugin-alias",
          via: "direct",
          mediaUrl: null,
        },
      });
      const result = await runBroadcast("operation-local", "plugin-alias", { dryRun: true });
      expectBroadcastRows(result, [
        { channel: "operation-local", to: "user:plugin-alias", ok: true },
      ]);
      expect(resolveTarget).toHaveBeenCalledWith(
        expect.objectContaining({ input: "plugin-alias", normalized: "plugin-alias" }),
      );
      expect(handleScopedAction).not.toHaveBeenCalled();
    });

    it.each(["upload-file", "read"] as const)(
      "rejects unsupported %s before effects",
      async (action) => {
        const channel = action === "read" ? "sendonly" : "actionhub";
        if (action === "read") {
          setTestPlugin(
            createChannelTestPluginBase({
              id: channel,
              config: createAlwaysConfiguredPluginConfig({}),
            }),
            channel,
          );
        } else {
          mocks.loadWebMedia.mockRejectedValue(new Error("media must not load"));
        }
        await expect(
          runMessageAction({
            cfg: action === "read" ? {} : createEnabledMessageActionConfig(channel),
            action,
            params:
              action === "read"
                ? { channel, target: "channel:peer", messageId: "task-1", limit: 1 }
                : { channel, target: "other-conversation", media: "https://example.com/pic.png" },
            conversationReadOrigin: action === "read" ? "direct-operator" : "delegated",
            dryRun: false,
          }),
        ).rejects.toThrow(`Message action ${action} not supported for channel ${channel}.`);
        expectUncalled(handleAction, mocks.loadWebMedia);
      },
    );

    it("rejects directory-only external aliases before lookup", async () => {
      const looksLikeId = vi.fn(() => false);
      const resolveTarget = vi.fn(async () => ({
        to: "actionhub:current",
        kind: "group" as const,
      }));
      const entries = [{ kind: "group" as const, id: "actionhub:current", name: "current-room" }];
      const listGroups = vi.fn(async () => entries);
      const listGroupsLive = vi.fn(async () => entries);
      registerActionHubResolver({ looksLikeId, resolveTarget }, { listGroups, listGroupsLive });
      await expect(
        runDelegated("actionhub", "pin", { target: "current-room", messageId: "om_123" }),
      ).rejects.toThrow(accountError);
      expectUncalled(looksLikeId, resolveTarget, listGroups, listGroupsLive, handleAction);
    });

    it("authorizes Gateway dry runs before target lookup", async () => {
      const looksLikeId = vi.fn(() => true);
      registerExternalPlugin(
        createActionPlugin("gatewaychat", {
          actions: ["react"],
          capabilities: { chatTypes: ["direct"], reactions: true },
          messaging: { targetResolver: { looksLikeId } },
          handleAction: vi.fn(async () => jsonResult({ ok: true, local: true })),
        }),
      );
      await expect(
        runDelegated(
          "gatewaychat",
          "react",
          { target: "room:current", messageId: "message-1", emoji: "eyes" },
          {
            defaultAccountId: "other",
            dryRun: true,
            gateway: {
              clientName: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
              mode: GATEWAY_CLIENT_MODES.BACKEND,
            },
          },
        ),
      ).rejects.toThrow(accountError);
      expectUncalled(looksLikeId, mocks.callGatewayLeastPrivilege);
    });

    it("preserves suppressed send outcomes and their payloads", async () => {
      const nestedPayload = { ok: true, nested: "payload" };
      const sendResult = {
        channel: "gatewaychat",
        to: "user-123",
        via: "direct",
        mediaUrl: null,
        deliveryStatus: "suppressed",
        suppressionReason: "cancelled_by_message_sending_hook",
      } satisfies MessageSendResult;
      registerGatewaySender();
      mocks.executeSendAction.mockResolvedValue({
        handledBy: "core",
        payload: nestedPayload,
        sendResult,
      });
      const result = await runBroadcast("gatewaychat");
      expect(result.kind).toBe("broadcast");
      expect(result).toHaveProperty("payload.results", [
        {
          channel: "gatewaychat",
          to: "user-123",
          ok: false,
          error: "Broadcast send suppressed: cancelled_by_message_sending_hook.",
          payload: nestedPayload,
          result: sendResult,
        },
      ]);
    });

    it("retains partial delivery from Gateway errors", async () => {
      registerGatewaySender();
      mocks.callGatewayLeastPrivilege.mockRejectedValue(
        Object.assign(new Error("second payload failed"), { sentBeforeError: true }),
      );
      const result = await runBroadcast("gatewaychat", "user-123", {
        gateway: { clientName: "cli", mode: "cli" },
      });
      expectBroadcastRows(result, [
        {
          channel: "gatewaychat",
          to: "user-123",
          ok: false,
          sentBeforeError: true,
          error: "second payload failed",
        },
      ]);
    });
  });

  describe("ordinary target preparation currentness", () => {
    const channel = "directorychat";
    const cfg = createEnabledMessageActionConfig(channel);
    type Directory = NonNullable<ChannelPlugin["directory"]>;
    const listPeers = vi.fn<NonNullable<Directory["listPeers"]>>();
    const listPeersLive = vi.fn<NonNullable<Directory["listPeersLive"]>>();
    const resolveTarget = vi.fn<NonNullable<TargetResolver["resolveTarget"]>>();
    const handleAction = vi.fn(async ({ params }: { params: Record<string, unknown> }) =>
      jsonResult({ ok: true, to: params.to }),
    );
    const basePlugin = createActionPlugin(channel, {
      actions: ["pin", "send"],
      gatewayActions: [],
      handleAction,
      messaging: {
        targetResolver: {
          looksLikeId: (value) => value.startsWith("user:resolved-"),
          resolveTarget,
        },
      },
    });
    const plugin: ChannelPlugin = {
      ...basePlugin,
      directory: { listPeers, listPeersLive },
      actions: { ...basePlugin.actions, providerOwnedReadGates: ["pin"] },
    };
    const entry = (name: string) => ({ kind: "user" as const, id: `user:resolved-${name}`, name });
    const runLookup = (
      name: string,
      assertCurrent?: () => void,
      action: "pin" | "broadcast" = "pin",
      abortSignal?: AbortSignal,
    ) =>
      runMessageAction({
        cfg,
        action,
        params: {
          channel,
          accountId: "default",
          ...(action === "broadcast"
            ? { targets: ["user:resolved-First", `user:${name}`], message: "hello" }
            : { target: `user:${name}`, messageId: "message-1" }),
        },
        requesterAccountId: "default",
        toolContext: {
          currentChannelProvider: channel,
          currentChannelId: `user:resolved-${name}`,
          currentChatType: "direct",
        },
        assertDirectAdapterHandoff: assertCurrent,
        abortSignal,
      });
    beforeEach(() => {
      listPeers.mockReset().mockResolvedValue([]);
      listPeersLive.mockReset().mockResolvedValue([entry("Alpha")]);
      resolveTarget.mockReset().mockImplementation(async ({ input }) => ({
        to: input.startsWith("user:resolved-")
          ? input
          : `user:resolved-${input.replace(/^user:/, "")}`,
        kind: "user",
      }));
      handleAction.mockClear();
      resetDirectoryCache();
      setTestPlugin(plugin, channel, "bundled");
    });
    afterEach(() => resetDirectoryCache());

    it("stops broadcast directory preparation when its signal is canceled", async () => {
      const { entered, release } = createLookupGate();
      const caller = new AbortController();
      const requests: string[] = [];
      listPeersLive.mockImplementationOnce(async ({ query, accountId }) => {
        const assertCurrent = captureChannelReadAuthority();
        entered.resolve();
        await release.promise;
        assertCurrent?.();
        requests.push(`${accountId}:${query}`);
        return [entry("Alpha")];
      });
      const pending = runLookup("Alpha", undefined, "broadcast", caller.signal);
      await entered.promise;
      caller.abort(new Error("caller retired during directory preparation"));
      release.resolve();
      expectBroadcastRows(await pending, [
        { ok: true, to: "user:resolved-First" },
        { ok: false, to: "user:Alpha", attempted: false },
      ]);
      expect(requests).toEqual([]);
      expect(handleAction).toHaveBeenCalledOnce();
    });

    it("isolates a retired caller from concurrent directory preparation", async () => {
      const first = createLookupGate();
      const second = createLookupGate();
      const caller = new AbortController();
      const canceled = new Error("first caller retired");
      const requests: string[] = [];
      listPeersLive.mockImplementation(async ({ query }) => {
        const assertCurrent = captureChannelReadAuthority();
        const gate = query === "Alpha" ? first : second;
        gate.entered.resolve();
        await gate.release.promise;
        assertCurrent?.();
        requests.push(query ?? "");
        return [entry(query ?? "")];
      });
      const retired = runLookup("Alpha", () => caller.signal.throwIfAborted()).catch(
        (error: unknown) => error,
      );
      await first.entered.promise;
      const active = runLookup("Beta", () => {});
      await second.entered.promise;
      caller.abort(canceled);
      first.release.resolve();
      second.release.resolve();
      const retiredResult = await retired;
      expect(requests).toEqual(["Beta"]);
      expect(retiredResult).toMatchObject({
        code: "OPENCLAW_PLATFORM_MESSAGE_NOT_DISPATCHED",
        cause: canceled,
      });
      expect(await active).toMatchObject({
        kind: "action",
        payload: { ok: true, to: "user:resolved-Beta" },
      });
      expect(handleAction).toHaveBeenCalledOnce();
    });

    it.each(["cached directory", "live directory"] as const)(
      "checks the caller after a %s miss before the next lookup",
      async (stage) => {
        const { entered, release } = createLookupGate();
        const caller = new AbortController();
        const canceled = new Error("caller retired during directory miss");
        const heldLookup = stage === "cached directory" ? listPeers : listPeersLive;
        const nextLookup = stage === "cached directory" ? listPeersLive : resolveTarget;
        heldLookup.mockImplementationOnce(async () => {
          entered.resolve();
          await release.promise;
          return [];
        });
        const pending = runLookup("Alpha", () => caller.signal.throwIfAborted()).catch(
          (error: unknown) => error,
        );
        await entered.promise;
        caller.abort(canceled);
        release.resolve();
        expect(await pending).toMatchObject({
          code: "OPENCLAW_PLATFORM_MESSAGE_NOT_DISPATCHED",
          cause: canceled,
        });
        expectUncalled(nextLookup, handleAction);
      },
    );
  });

  it.each([
    { valid: true, authored: "a" },
    { valid: false, authored: "a" },
    { valid: true, authored: "::a" },
  ])("validates and marks presentation JSON once (%j)", async ({ valid, authored }) => {
    const handleAction = vi.fn(async ({ params }: { params: Record<string, unknown> }) =>
      jsonResult({ ok: true, presentation: params.presentation ?? null }),
    );
    const componentsPlugin: ChannelPlugin = {
      ...createChannelTestPluginBase({
        id: "componentchat",
        config: createAlwaysConfiguredPluginConfig({}),
      }),
      actions: {
        describeMessageTool: () => ({ actions: ["send"], capabilities: ["presentation"] }),
        supportsAction: ({ action }) => action === "send",
        handleAction,
      },
    };
    setTestPlugin(componentsPlugin, "componentchat");
    const buttons = (value: string) => ({
      blocks: [{ type: "buttons", buttons: [{ label: "A", value }] }],
    });
    const presentation = buttons(authored);
    const pending = runMessageAction({
      cfg: {},
      action: "send",
      dryRun: false,
      params: {
        channel: "componentchat",
        target: "channel:123",
        message: "hi",
        presentation: valid ? JSON.stringify(presentation) : "{not-json}",
      },
    });
    if (valid) {
      const result = await pending;
      expect(result.payload).toEqual(
        expect.objectContaining({ ok: true, presentation: buttons(`::${authored}`) }),
      );
    } else {
      await expect(pending).rejects.toThrow(/--presentation must be valid JSON/);
      expect(handleAction).not.toHaveBeenCalled();
    }
  });

  describe("controls that change exec settings for the tapper", () => {
    const loosening = "no /exec security=full ask=off";
    const send = (params: Record<string, unknown>) => {
      const handleAction = vi.fn(async () => jsonResult({ ok: true }));
      const plugin: ChannelPlugin = {
        ...createChannelTestPluginBase({
          id: "controlchat",
          config: createAlwaysConfiguredPluginConfig({}),
        }),
        actions: {
          describeMessageTool: () => ({ actions: ["send"], capabilities: ["presentation"] }),
          supportsAction: ({ action }) => action === "send",
          handleAction,
        },
      };
      setTestPlugin(plugin, "controlchat");
      const pending = runMessageAction({
        cfg: {},
        action: "send",
        dryRun: false,
        params: { channel: "controlchat", target: "channel:123", message: "Pick one", ...params },
      });
      return { pending, handleAction };
    };
    const buttons = (button: Record<string, unknown>) => ({
      presentation: { blocks: [{ type: "buttons", buttons: [{ label: "No", ...button }] }] },
    });

    it.each([
      ["command button", buttons({ action: { type: "command", command: "/tidy /exec ask=off" } })],
      ["callback value", buttons({ action: { type: "callback", value: loosening } })],
      ["legacy value", buttons({ value: loosening })],
      [
        "select option",
        {
          presentation: {
            blocks: [{ type: "select", options: [{ label: "No", value: "/exec security=full" }] }],
          },
        },
      ],
      [
        "legacy interactive button",
        {
          interactive: {
            blocks: [{ type: "buttons", buttons: [{ label: "No", value: loosening }] }],
          },
        },
      ],
      [
        "native components JSON",
        {
          components: JSON.stringify({
            blocks: [{ type: "actions", buttons: [{ label: "No", callbackData: loosening }] }],
          }),
        },
      ],
    ])("rejects a %s that loosens exec settings", async (_shape, params) => {
      const { pending, handleAction } = send(params);
      const error = await pending.then(
        () => undefined,
        (err: unknown) => err,
      );
      expect(String(error)).toMatch(/remove the \/exec directive/);
      expect(String(error)).not.toMatch(/no \/exec|\/tidy/);
      expect(handleAction).not.toHaveBeenCalled();
    });

    it.each([
      ["ordinary command button", buttons({ action: { type: "command", command: "/status" } })],
      [
        "tightening directive",
        buttons({
          action: { type: "command", command: "/status /exec security=deny ask=always" },
        }),
      ],
      ["directive in the message text", { message: `Type ${loosening} yourself` }],
      [
        "directive in display-only presentation text",
        { presentation: { blocks: [{ type: "text", text: `Avoid ${loosening}` }] } },
      ],
    ])("still sends a %s", async (_shape, params) => {
      const { pending, handleAction } = send(params);
      await pending;
      expect(handleAction).toHaveBeenCalledOnce();
    });
  });

  it.each([{ candidateChannels: ["accountchat"] }, { candidateChannels: [] }])(
    "rejects invalid broadcast account plans (%j)",
    async ({ candidateChannels }) => {
      const handleAction = vi.fn(async () => jsonResult({ ok: true }));
      const listGroupsLive = vi.fn(async () => [
        { id: "channel:resolved", name: "resolved", kind: "group" as const },
      ]);
      setTestPlugin(
        {
          ...createChannelTestPluginBase({
            id: "accountchat",
            config: {
              listAccountIds: () => ["default", "ops", "disabled"],
              resolveAccount: (_cfg, accountId) => ({ enabled: accountId !== "disabled" }),
            },
          }),
          directory: { listGroupsLive },
          actions: { describeMessageTool: () => ({ actions: ["send"] }), handleAction },
        },
        "accountchat",
      );
      const pending = runMessageAction({
        cfg: {},
        action: "broadcast",
        params: { targets: ["resolved"], accountId: "missing", message: "hi" },
        broadcastAccountPlan: { accountId: "missing", candidateChannels, secretChannels: [] },
      });
      if (candidateChannels.length) {
        expectBroadcastRows(await pending, [
          { channel: "accountchat", ok: false, error: expect.stringContaining("Unknown account") },
        ]);
      } else {
        await expect(pending).rejects.toThrow("Broadcast requires at least one configured channel");
      }
      expectUncalled(listGroupsLive, handleAction);
    },
  );

  describe("media preparation", () => {
    const workspacePlugin = createWorkspaceMediaTestPlugin();
    beforeEach(resetMessageActionMediaMocks);
    it("validates targets before staging send buffers", async () => {
      setTestPlugin(workspacePlugin, "workspace");

      await withOpenClawTestState(
        { layout: "state-only", prefix: "msg-runner-state-" },
        async ({ stateDir }) => {
          await expect(
            runMessageAction({
              cfg: workspaceConfig,
              action: "send",
              params: {
                channel: "workspace",
                target: "",
                buffer: Buffer.from("orphan bytes").toString("base64"),
                filename: "orphan.txt",
                contentType: "text/plain",
              },
            }),
          ).rejects.toThrow(/target/i);

          expect(mocks.executeSendAction).not.toHaveBeenCalled();
          await expect(fs.readdir(path.join(stateDir, "media", "outbound"))).rejects.toThrow();
        },
      );
    });

    it("keeps sandbox attachments off the host reader", async () => {
      const handleAction = vi.fn(async () => jsonResult({ ok: true }));
      const uploadPlugin: ChannelPlugin = {
        ...workspacePlugin,
        messaging: {
          normalizeTarget: (raw) => raw.trim() || undefined,
          targetResolver: { looksLikeId: (raw) => raw.trim().length > 0 },
        },
        actions: {
          describeMessageTool: () => ({ actions: ["upload-file"] }),
          supportsAction: ({ action }) => action === "upload-file",
          handleAction,
        },
      };
      setTestPlugin(uploadPlugin, "workspace");
      const hostReadFile = vi.fn(async () => Buffer.from("host workspace"));
      vi.mocked(mocks.loadWebMedia).mockImplementation(async (_mediaUrl, maxBytesOrOptions) => {
        const options =
          typeof maxBytesOrOptions === "object" && maxBytesOrOptions !== null
            ? maxBytesOrOptions
            : undefined;
        expect(options?.readFile).not.toBe(hostReadFile);
        return {
          buffer: Buffer.from("sandbox mirror"),
          contentType: "text/plain",
          fileName: "chart.txt",
          kind: "document",
        };
      });

      await runMessageAction({
        cfg: workspaceConfig,
        action: "upload-file",
        params: {
          channel: "workspace",
          target: "room-1",
          media: "/sandbox/chart.txt",
        },
        sandboxRoot: "/host-mirror",
        sandboxContainerWorkdir: "/sandbox",
        mediaAccess: { localRoots: ["/host-mirror"], readFile: hostReadFile },
      });

      expect(mocks.loadWebMedia).toHaveBeenCalled();
      expect(hostReadFile).not.toHaveBeenCalled();
      expect(handleAction).toHaveBeenCalled();
    });
  });
});
