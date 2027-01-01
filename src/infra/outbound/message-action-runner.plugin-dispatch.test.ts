import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GatewayProtocolRequestError,
  retainGatewayResponsePayload,
} from "../../../packages/gateway-client/src/protocol-request.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { jsonResult } from "../../agents/tools/common.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { captureChannelReadAuthority } from "../../shared/channel-read-authority.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../../utils/message-channel.js";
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
  it("rejects a scoped sticker destination before native preview and dispatch", async () => {
    const channel = "flatchat";
    const handleAction = vi.fn(async () => jsonResult({ ok: true }));
    const select = vi.fn(() => "77");
    setTestPlugin(
      createActionPlugin(channel, {
        actions: ["sticker"],
        capabilities: { chatTypes: ["group"], threads: false },
        threading: {
          resolveCurrentChannelId: ({ to }) => to,
          deliveryThreadIds: { sticker: () => select },
        },
        handleAction,
      }),
      channel,
    );
    for (const dryRun of [true, false]) {
      await expect(
        runMessageAction({
          cfg: createEnabledMessageActionConfig(channel),
          action: "sticker",
          dryRun,
          params: { channel, target: "channel:chat", stickerId: "8" },
        }),
      ).rejects.toThrow("does not support thread delivery");
    }
    expect(select).toHaveBeenCalledTimes(2);
    expectUncalled(handleAction, mocks.callGatewayLeastPrivilege, mocks.callGateway);
  });

  it.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ] as const)(
    "rejects explicit threads for a flat channel before dispatch (preview=%s, native replies=%s)",
    async (dryRun, nativeReplies) => {
      const channel = "flatchat";
      const actions = [
        "send",
        "poll",
        "upload-file",
        "sticker",
        "sendWithEffect",
        "sendAttachment",
      ] as const;
      const handleAction = vi.fn(async () => jsonResult({ ok: true }));
      setTestPlugin(
        createActionPlugin(channel, {
          actions: [...actions],
          capabilities: { chatTypes: ["direct"], threads: nativeReplies },
          threading: {
            acceptsThreadId: nativeReplies ? false : undefined,
            resolveCurrentChannelId: ({ to }) => to,
            resolveAutoThreadId: ({ toolContext }) => toolContext?.currentThreadTs,
            deliveryThreadIds: {
              sticker: (args) => (typeof args.topic === "string" ? args.topic : undefined),
            },
          },
          handleAction,
        }),
        channel,
      );
      for (const action of actions) {
        await expect(
          runMessageAction({
            cfg: createEnabledMessageActionConfig(channel),
            action,
            dryRun,
            gateway: { clientName: "cli", mode: "cli" },
            params: {
              channel,
              target: "chat",
              ...(action === "sticker" ? { topic: "8" } : { thread_id: "8" }),
              message: "hello",
            },
          }),
        ).rejects.toThrow(/does not support thread delivery/);
      }
      expectUncalled(handleAction, mocks.callGatewayLeastPrivilege, mocks.callGateway);
    },
  );

  it.each([
    { dryRun: false, projected: true },
    { dryRun: true, projected: true },
    { dryRun: false, projected: false },
    { dryRun: true, projected: false },
  ])(
    "rejects inherited threads for a flat channel (preview=$dryRun, projected=$projected)",
    async ({ dryRun, projected }) => {
      const channel = "flatchat";
      const handleAction = vi.fn(async () => jsonResult({ ok: true }));
      const resolveAutoThreadId = vi.fn(() => "8");
      setTestPlugin(
        createActionPlugin(channel, {
          actions: ["send", "poll", "sticker"],
          gatewayActions: [],
          capabilities: { chatTypes: ["direct"], threads: false },
          threading: {
            ...(projected ? { resolveCurrentChannelId: ({ to }: { to: string }) => to } : {}),
            resolveAutoThreadId,
            deliveryThreadIds: { sticker: () => undefined },
          },
          handleAction,
        }),
        channel,
      );
      for (const action of ["send", "poll", "sticker"] as const) {
        await expect(
          runMessageAction({
            cfg: createEnabledMessageActionConfig(channel),
            action,
            dryRun,
            toolContext: {
              currentChannelProvider: channel,
              currentChannelId: "channel:chat",
              currentThreadTs: "8",
            },
            params: {
              channel,
              target: "channel:chat",
              message: "reply",
              ...(action === "poll" ? { pollQuestion: "Ready?", pollOption: ["Yes", "No"] } : {}),
            },
          }),
        ).rejects.toThrow(/does not support thread delivery/);
      }
      expect(resolveAutoThreadId).toHaveBeenCalledTimes(3);
      expectUncalled(handleAction, mocks.callGatewayLeastPrivilege, mocks.callGateway);
    },
  );
  it.each([false, true])(
    "keeps native reply context outside thread delivery (projected %s)",
    async (projected) => {
      const channel = "flatchat";
      const handleAction = vi.fn<PluginOptions["handleAction"]>(async () =>
        jsonResult({ ok: true }),
      );
      const resolveAutoThreadId = vi.fn(() => "8");
      setTestPlugin(
        createActionPlugin(channel, {
          actions: ["reply"],
          gatewayActions: [],
          capabilities: { chatTypes: ["group"], threads: false },
          threading: {
            ...(projected ? { resolveCurrentChannelId: ({ to }: { to: string }) => to } : {}),
            resolveAutoThreadId,
          },
          handleAction,
        }),
        channel,
      );
      const send = (dryRun: boolean) =>
        runDelegated(
          channel,
          "reply",
          {
            target: "channel:chat",
            messageId: "007",
            message: "answer",
          },
          {
            dryRun,
            toolContext: {
              currentChannelId: "channel:chat",
              currentChannelProvider: channel,
              currentThreadTs: "8",
            },
          },
        );
      await expect(send(true)).resolves.toMatchObject({ dryRun: true });
      expect(handleAction).not.toHaveBeenCalled();
      resolveAutoThreadId.mockClear();
      await send(false);
      expect(resolveAutoThreadId).toHaveBeenCalledOnce();
      expect(handleAction).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          params: expect.objectContaining({ messageId: "007", threadId: "8" }),
        }),
      );
      expectUncalled(mocks.callGatewayLeastPrivilege, mocks.callGateway);
    },
  );

  it("rejects mixed directory and guild filters before removing the parent channel", async () => {
    const channel = "discord";
    const handleAction = vi.fn(async () => jsonResult({ ok: true }));
    setTestPlugin(createActionPlugin(channel, { actions: ["thread-list"], handleAction }), channel);
    for (const fields of [
      { guildId: "123", channelId: "456", target: "channel:456" },
      { guildId: "123", target: "channel:456" },
      { channel_id: "456", target: "channel:456" },
      { guildId: "123", pageToken: "cursor" },
      { guildId: "123", page_token: "cursor" },
      { guild_id: "123", page_token: "cursor" },
      { target: "channel:456", includeArchived: true },
      { target: "channel:456", include_archived: true },
      { target: "channel:456", includeArchived: "true" },
      { target: "channel:456", before: "cursor" },
    ]) {
      await expect(
        runMessageAction({
          cfg: createEnabledMessageActionConfig(channel),
          action: "thread-list",
          params: { channel, ...fields },
          conversationReadOrigin: "direct-operator",
          gateway: { clientName: "cli", mode: "cli" },
        }),
      ).rejects.toThrow("guild filters");
    }
    expect(mocks.callGatewayLeastPrivilege).not.toHaveBeenCalled();
    expect(handleAction).not.toHaveBeenCalled();
  });

  it.each(["local", "directory only", "send only"])(
    "requests a scoped Gateway page and imports with %s actions",
    async (mode) => {
      const channel = "localchat";
      const handleAction = vi.fn(async () => jsonResult({ ok: true }));
      const plugin = createActionPlugin(channel, {
        actions: mode === "send only" ? ["send"] : ["thread-list"],
        handleAction,
        messaging: { targetResolver: { looksLikeId: (value) => value === "chat" } },
      });
      delete plugin.actions.resolveExecutionMode;
      if (mode === "directory only") {
        delete plugin.actions.handleAction;
      }
      let configured = true;
      plugin.config.isConfigured = () => configured;
      const prepareThreadListing = vi.fn(async () => {
        throw new Error("Only the Gateway prepares the directory");
      });
      setTestPlugin({ ...plugin, directory: { prepareThreadListing } }, channel);
      mocks.callGatewayLeastPrivilege.mockResolvedValueOnce({
        conversations: [],
        threads: { parent: "chat", partial: true, hasMore: false },
      });
      const input: ActionInput = {
        cfg: createEnabledMessageActionConfig(channel),
        action: "thread-list",
        agentId: "main",
        defaultAccountId: "default",
        conversationReadOrigin: "direct-operator",
        gateway: { clientName: "cli", mode: "cli" },
        params: { channel, target: "chat" },
      };
      await expect(runMessageAction({ ...input, dryRun: true })).resolves.toMatchObject({
        action: "thread-list",
        accountId: "default",
        dryRun: true,
        handledBy: "dry-run",
      });
      expectUncalled(mocks.callGatewayLeastPrivilege, prepareThreadListing, handleAction);
      const result = await runMessageAction(input);
      expect(result).toMatchObject({ payload: { parent: "chat", threads: [], partial: true } });
      expect(mocks.callGatewayLeastPrivilege).toHaveBeenCalledWith(
        expect.objectContaining({ method: "conversations.list" }),
      );
      if (mode === "send only") {
        await expect(
          runMessageAction({ ...input, conversationReadOrigin: "delegated" }),
        ).rejects.toThrow(/thread-list not supported/);
        await expect(
          runMessageAction({ ...input, params: { channel, guildId: "guild" } }),
        ).rejects.toThrow(/thread-list not supported/);
        for (const preview of [
          { conversationReadOrigin: "delegated" as const },
          { params: { channel, guildId: "guild" } },
          { gateway: undefined },
        ]) {
          await expect(runMessageAction({ ...input, ...preview, dryRun: true })).rejects.toThrow(
            /thread-list not supported/,
          );
        }
        expect(mocks.callGatewayLeastPrivilege).toHaveBeenCalledOnce();
      }
      for (const apply of [false, true]) {
        const batch = { entries: [{ id: "23" }], apply };
        const summary = { targets: ["23"], duplicates: 0, alreadyKnown: 0, applied: apply };
        mocks.callGatewayLeastPrivilege.mockResolvedValueOnce({
          conversations: [],
          threads: { parent: "chat", partial: true, hasMore: false, import: summary },
        });
        await expect(runMessageAction({ ...input, threadImport: batch })).resolves.toMatchObject({
          payload: { import: summary },
        });
        expect(mocks.callGatewayLeastPrivilege).toHaveBeenLastCalledWith(
          expect.objectContaining({
            method: "conversations.list",
            params: expect.objectContaining({
              threads: { parent: "chat", accountId: "default", import: batch },
            }),
          }),
        );
      }
      configured = false;
      await expect(runMessageAction({ ...input, dryRun: true })).rejects.toThrow(/unavailable/);
      expect(mocks.callGatewayLeastPrivilege).toHaveBeenCalledTimes(3);
      expectUncalled(prepareThreadListing, handleAction);
    },
  );

  it.each([
    ["native only", /Import requires a Gateway/],
    ["delegated", /Import requires a Gateway/],
    ["no gateway", /Connect to the Gateway/],
    ["dry run", /--dry-run/],
  ] as const)("blocks thread import before dispatch for %s requests", async (mode, error) => {
    const channel = "gatewaychat";
    const handleAction = vi.fn(async () => jsonResult({ ok: true }));
    const plugin = createActionPlugin(channel, {
      actions: ["thread-list"],
      gatewayActions: ["thread-list"],
      messaging: { targetResolver: { looksLikeId: (value) => value === "chat" } },
      handleAction,
    });
    const prepareThreadListing = vi.fn(async () => {
      throw new Error("Only the Gateway prepares the directory");
    });
    if (mode !== "native only") {
      plugin.directory = { prepareThreadListing };
    }
    setTestPlugin(plugin, channel);
    mocks.callGatewayLeastPrivilege.mockResolvedValue({
      conversations: [],
      threads: { parent: "chat", partial: true, hasMore: false },
    });
    await expect(
      runMessageAction({
        cfg: createEnabledMessageActionConfig(channel),
        action: "thread-list",
        agentId: "main",
        defaultAccountId: "default",
        conversationReadOrigin: mode === "delegated" ? "delegated" : "direct-operator",
        gateway: mode === "no gateway" ? undefined : { clientName: "cli", mode: "cli" },
        params: { channel, target: "chat" },
        dryRun: mode === "dry run",
        threadImport: { entries: [{ id: "23" }], apply: true },
      }),
    ).rejects.toThrow(error);
    expectUncalled(mocks.callGatewayLeastPrivilege, prepareThreadListing, handleAction);
  });

  function setupScopedThreadListing() {
    const channel = "gatewaychat";
    const plugin = createActionPlugin(channel, {
      actions: ["thread-list"],
      messaging: { targetResolver: { looksLikeId: (value) => value === "chat" } },
      handleAction: vi.fn(async () => jsonResult({ ok: true })),
    });
    const prepareThreadListing = vi.fn(async () => ({
      parent: "chat",
      entries: [],
      resolve: () => undefined,
    }));
    setTestPlugin({ ...plugin, directory: { prepareThreadListing } }, channel);
    const run = (
      interactive: boolean,
      dryRun = false,
      scope: Record<string, unknown> = { target: "chat", limit: "2", pageToken: "cursor" },
      threadImport?: { entries: { id: string }[]; apply: boolean },
    ) =>
      runMessageAction({
        cfg: createEnabledMessageActionConfig(channel),
        action: "thread-list",
        agentId: "main",
        defaultAccountId: "default",
        conversationReadOrigin: "direct-operator",
        interactiveThreadListing: interactive,
        threadImport,
        dryRun,
        gateway: { clientName: "cli", mode: "cli" },
        params: { channel, ...scope },
      });
    return { channel, prepareThreadListing, run };
  }

  it.each(["threads", "import"])(
    "suggests a Gateway update for an unsupported %s field",
    async (field) => {
      const { run } = setupScopedThreadListing();
      const batch = field === "import" ? { entries: [{ id: "23" }], apply: true } : undefined;
      const where = batch ? "/threads" : "root";
      const message = `invalid conversations.list params: at ${where}: unexpected property '${field}'`;
      const error = new GatewayProtocolRequestError({ code: "INVALID_REQUEST", message });
      retainGatewayResponsePayload(error, undefined);
      mocks.callGatewayLeastPrivilege.mockRejectedValueOnce(error);
      await expect(run(false, false, { target: "chat" }, batch)).rejects.toMatchObject({
        gatewayCode: "INVALID_REQUEST",
        message: `${message}. Update the Gateway and retry.`,
      });
      expect(mocks.callGatewayLeastPrivilege).toHaveBeenCalledOnce();
    },
  );

  it("preserves validation and provider failures when listing threads", async () => {
    const { run } = setupScopedThreadListing();
    const message = "invalid conversations.list params: at root: unexpected property 'threads'";
    const local = new GatewayProtocolRequestError({ code: "INVALID_REQUEST", message });
    const provider = new GatewayProtocolRequestError({ code: "UNAVAILABLE", message });
    const invalid = new GatewayProtocolRequestError({
      code: "INVALID_REQUEST",
      message: "invalid conversations.list params: at /threads: unexpected property 'import'",
    });
    retainGatewayResponsePayload(provider, undefined);
    retainGatewayResponsePayload(invalid, undefined);
    for (const error of [local, provider, invalid]) {
      const original = error.message;
      mocks.callGatewayLeastPrivilege.mockRejectedValueOnce(error);
      await expect(run(false)).rejects.toBe(error);
      expect(error.message).toBe(original);
    }
    expect(mocks.callGatewayLeastPrivilege).toHaveBeenCalledTimes(3);
  });

  it("checks the scoped thread limit before a preview or a directory read", async () => {
    const { channel, prepareThreadListing, run } = setupScopedThreadListing();
    for (const dryRun of [false, true]) {
      await expect(run(true, dryRun, { target: "chat", limit: "101" })).rejects.toThrow(
        "between 1 and 100",
      );
    }
    await expect(run(true, true, { target: "chat", limit: "100" })).resolves.toEqual({
      kind: "action",
      action: "thread-list",
      channel,
      accountId: "default",
      to: "chat",
      handledBy: "dry-run",
      dryRun: true,
      payload: { ok: true, dryRun: true, channel, action: "thread-list" },
    });
    expectUncalled(mocks.callGatewayLeastPrivilege, prepareThreadListing);
  });

  it("requests an authorized scoped page and acknowledges only a displayed thread notice", async () => {
    const { channel, prepareThreadListing, run } = setupScopedThreadListing();
    const page = { conversations: [], threads: { parent: "chat", partial: true, hasMore: false } };
    mocks.callGatewayLeastPrivilege.mockResolvedValue(page);
    await run(true, true);
    expect(mocks.callGatewayLeastPrivilege).not.toHaveBeenCalled();
    const json = await run(false);
    expect(json).not.toHaveProperty("acknowledgeThreadNotice");
    const base = {
      agentId: "main",
      channel,
      limit: 2,
      threads: {
        accountId: "default",
        parent: "chat",
        pageToken: "cursor",
      },
    };
    expect(mocks.callGatewayLeastPrivilege).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "conversations.list",
        params: base,
      }),
    );
    mocks.callGatewayLeastPrivilege.mockResolvedValueOnce({
      ...page,
      threads: { ...page.threads, notice: "Missing topics" },
    });
    const view = await run(true);
    expect(view).toMatchObject({
      payload: { notice: "Missing topics", partial: true, threads: [] },
    });
    expect(mocks.callGatewayLeastPrivilege).toHaveBeenCalledTimes(2);
    if (view.kind !== "action" || !view.acknowledgeThreadNotice) {
      throw new Error("Expected a notice acknowledgement");
    }
    mocks.callGatewayLeastPrivilege.mockResolvedValueOnce({ conversations: [] });
    await view.acknowledgeThreadNotice();
    expect(mocks.callGatewayLeastPrivilege).toHaveBeenLastCalledWith(
      expect.objectContaining({
        method: "conversations.list",
        params: {
          ...base,
          limit: 1,
          threads: { accountId: "default", parent: "chat", notice: "acknowledge" },
        },
      }),
    );
    mocks.callGatewayLeastPrivilege.mockResolvedValueOnce({ conversations: [] });
    await expect(run(true)).rejects.toThrow(/scoped thread page/);

    const guild = { guildId: "guild", includeArchived: true, before: "cursor" };
    const batch = { entries: [{ id: "23" }], apply: true };
    const calls = mocks.callGatewayLeastPrivilege.mock.calls.length;
    for (const dryRun of [false, true]) {
      await expect(run(false, dryRun, guild, batch)).rejects.toThrow(/parent chat/);
    }
    expect(mocks.callGatewayLeastPrivilege).toHaveBeenCalledTimes(calls);
    const parent = { target: "chat" };
    for (const apply of [false, true]) {
      const selected = { ...batch, apply };
      const receipt = { targets: ["chat/23"], duplicates: 0, alreadyKnown: 0, applied: apply };
      mocks.callGatewayLeastPrivilege.mockResolvedValueOnce({
        ...page,
        threads: { ...page.threads, import: receipt },
      });
      const imported = await run(true, false, parent, selected);
      expect(imported).toMatchObject({ payload: { import: receipt } });
      expect(imported).not.toHaveProperty("acknowledgeThreadNotice");
      expect(mocks.callGatewayLeastPrivilege).toHaveBeenLastCalledWith(
        expect.objectContaining({
          method: "conversations.list",
          params: {
            agentId: "main",
            channel,
            limit: 50,
            threads: { parent: "chat", accountId: "default", import: selected },
          },
        }),
      );
    }
    expect(mocks.callGatewayLeastPrivilege).toHaveBeenCalledTimes(calls + 2);
    await expect(run(true, false, parent, batch)).rejects.toThrow(/scoped thread page/);
    const native = { threads: [{ id: "archived" }] };
    mocks.callGatewayLeastPrivilege.mockResolvedValueOnce(native);
    const listed = await run(true, false, guild);
    expect(listed).toMatchObject({ kind: "action", payload: native });
    expect(listed).not.toHaveProperty("acknowledgeThreadNotice");
    expect(mocks.callGatewayLeastPrivilege).toHaveBeenLastCalledWith(
      expect.objectContaining({
        method: "message.action",
        params: expect.objectContaining({
          action: "thread-list",
          params: expect.objectContaining(guild),
        }),
      }),
    );
    expect(prepareThreadListing).not.toHaveBeenCalled();
  });

  it("checks thread availability on the selected account before reporting a dry run", async () => {
    const channel = "threadchat";
    const handleAction = vi.fn(async () => jsonResult({ ok: true }));
    const plugin = createActionPlugin(channel, {
      actions: ["thread-create", "thread-close", "thread-delete", "reply"],
      threading: {
        operations: {
          reply: {
            action: "reply",
            resolveTarget: ({ target, threadId }) => ({ target, messageId: threadId }),
          },
        },
      },
      messaging: { targetResolver: { looksLikeId: () => true } },
      handleAction,
    });
    const describeActions = vi.fn<NonNullable<typeof plugin.actions.describeMessageToolAsync>>(
      async ({ accountId }) => ({
        actions: accountId === "default" ? ["thread-create"] : [],
      }),
    );
    plugin.actions.describeMessageToolAsync = describeActions;
    plugin.actions.describeOperatorThreadActions = () => ["thread-delete"];
    setTestPlugin(plugin, channel);
    const run = (
      action: ActionInput["action"],
      origin: ActionInput["conversationReadOrigin"] = "direct-operator",
    ) =>
      runMessageAction({
        cfg: createEnabledMessageActionConfig(channel),
        action,
        params: { channel, target: "chat", name: "Build" },
        defaultAccountId: "default",
        dryRun: true,
        conversationReadOrigin: origin,
      });
    await expect(run("thread-create")).resolves.toMatchObject({ dryRun: true });
    expect(describeActions).toHaveBeenCalledWith(expect.objectContaining({ accountId: "default" }));
    await expect(run("thread-close")).rejects.toThrow(/unavailable/);
    await expect(run("reply")).rejects.toThrow(/unavailable/);
    await expect(run("thread-delete", "delegated")).rejects.toThrow(/unavailable/);
    await expect(run("thread-delete")).resolves.toMatchObject({ dryRun: true });
    setTestPlugin({ ...plugin, actions: undefined }, channel);
    await expect(run("thread-create")).rejects.toThrow(/not supported/);
    expect(handleAction).not.toHaveBeenCalled();
    expect(mocks.callGatewayLeastPrivilege).not.toHaveBeenCalled();
  });

  it.each([
    [true, /Omit both --apply and --dry-run to preview/],
    [false, /supported thread directory/],
  ] as const)(
    "rejects imports on channels without a thread directory (dryRun=%s)",
    async (dryRun, error) => {
      const channel = "threadchat";
      const handleAction = vi.fn(async () => jsonResult({ ok: true }));
      setTestPlugin(
        createActionPlugin(channel, {
          actions: ["thread-list"],
          messaging: { targetResolver: { looksLikeId: () => true } },
          handleAction,
        }),
        channel,
      );
      await expect(
        runMessageAction({
          cfg: createEnabledMessageActionConfig(channel),
          action: "thread-list",
          params: { channel, target: "chat" },
          dryRun,
          gateway: { clientName: "cli", mode: "cli" },
          conversationReadOrigin: "direct-operator",
          threadImport: { apply: false, entries: [{ id: "12" }] },
        }),
      ).rejects.toThrow(error);
      expect(handleAction).not.toHaveBeenCalled();
      expect(mocks.callGatewayLeastPrivilege).not.toHaveBeenCalled();
    },
  );

  it("forwards the resolved poll recipient and scoped thread to the native Gateway", async () => {
    const channel = "threadchat";
    const resolveTarget = vi.fn(async () => ({ to: "room", kind: "group" as const }));
    const select = vi.fn((to: string) => {
      if (to !== "room") {
        throw new Error("Wrong thread recipient");
      }
      return 77;
    });
    const handleAction = vi.fn<PluginOptions["handleAction"]>(async () => jsonResult({ ok: true }));
    setTestPlugin(
      createActionPlugin(channel, {
        actions: ["poll"],
        gatewayActions: ["poll"],
        capabilities: { chatTypes: ["group"], threads: true },
        messaging: {
          normalizeTarget: (raw) => raw,
          targetResolver: { looksLikeId: () => true, resolveTarget },
        },
        threading: {
          resolveCurrentChannelId: ({ to }) => to,
          deliveryThreadIds: {
            poll: ({ threadId }) => {
              if (threadId !== "room:77") {
                throw new Error("Missing qualified poll target");
              }
              return Object.assign(select, { scopedThreadId: threadId });
            },
          },
        },
        handleAction,
      }),
      channel,
    );
    mocks.callGatewayLeastPrivilege.mockResolvedValueOnce({ ok: true });
    await runDelegated(
      channel,
      "poll",
      {
        target: "Builds",
        threadId: "room:77",
        pollQuestion: "Ship it?",
        pollOption: ["Yes", "No"],
      },
      { gateway: { clientName: "cli", mode: "cli" }, toolContext: undefined },
    );
    expect(resolveTarget).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ input: "Builds" }),
    );
    expect(select.mock.calls).toEqual([["room"]]);
    expect(mocks.callGatewayLeastPrivilege).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        method: "message.action",
        params: expect.objectContaining({
          action: "poll",
          params: expect.objectContaining({ target: "room", to: "room", threadId: "room:77" }),
        }),
      }),
    );
    expect(handleAction).not.toHaveBeenCalled();
  });

  it("keeps an explicitly selected account during directory-based inheritance", async () => {
    const channel = "threadchat";
    const resolveAutoThreadId = vi.fn(() => "77");
    const handleAction = vi.fn<PluginOptions["handleAction"]>(async () => jsonResult({ ok: true }));
    const listGroups = vi.fn(async () => [{ id: "parent", name: "Work", kind: "group" as const }]);
    setTestPlugin(
      {
        ...createActionPlugin(channel, {
          actions: ["send"],
          gatewayActions: [],
          messaging: { targetResolver: { looksLikeId: (raw) => raw === "parent" } },
          threading: { resolveAutoThreadId, resolveCurrentChannelId: ({ to }) => to },
          handleAction,
        }),
        directory: { listGroups },
      },
      channel,
    );
    await runDelegated(channel, "send", {
      target: "channel:Work",
      accountId: "default",
      message: "Update",
    });
    // Origin decoration reads the source label separately from selecting the destination.
    expect(listGroups).toHaveBeenCalledTimes(2);
    expect(listGroups).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ accountId: "default", query: "Work" }),
    );
    expect(listGroups).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ accountId: "default", query: undefined }),
    );
    expect(resolveAutoThreadId).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ to: "parent", accountId: "default" }),
    );
    expect(handleAction).toHaveBeenCalledOnce();
    expect(handleAction.mock.calls[0]?.[0]).toMatchObject({
      accountId: "default",
      params: { target: "parent", to: "parent", threadId: "77" },
    });
  });

  it("refuses ambiguous directory recipients before thread selection or dispatch", async () => {
    const channel = "threadchat";
    const resolveAutoThreadId = vi.fn(() => "77");
    const handleAction = vi.fn<PluginOptions["handleAction"]>(async () => jsonResult({ ok: true }));
    const listGroups = vi.fn(async () =>
      ["build-east", "build-west"].map((id) => ({ id, kind: "group" as const })),
    );
    setTestPlugin(
      {
        ...createActionPlugin(channel, {
          actions: ["send"],
          gatewayActions: [],
          messaging: { targetResolver: { looksLikeId: () => false } },
          threading: { resolveAutoThreadId, resolveCurrentChannelId: ({ to }) => to },
          handleAction,
        }),
        directory: { listGroups },
      },
      channel,
    );
    await expect(
      runDelegated(
        channel,
        "send",
        { target: "channel:build", message: "Update" },
        {
          agentId: "main",
          defaultAccountId: undefined,
        },
      ),
    ).rejects.toThrow(/ambiguous|multiple/i);
    expect(listGroups).toHaveBeenCalledOnce();
    expectUncalled(resolveAutoThreadId, handleAction, mocks.callGatewayLeastPrivilege);
  });

  it.each(
    (["send", "poll", "thread-reply", "gateway"] as const).flatMap((mode) =>
      [undefined, ""].map((empty) => ({ mode, empty })),
    ),
  )(
    "keeps an empty automatic thread decision through $mode dispatch ($empty)",
    async ({ mode, empty }) => {
      const channel = "threadchat";
      const action = mode === "gateway" ? "send" : mode;
      const handleAction = vi.fn<PluginOptions["handleAction"]>(async () =>
        jsonResult({ ok: true }),
      );
      const resolveAutoThreadId = vi.fn(({ accountId }: { accountId?: string | null }) =>
        accountId ? "77" : empty,
      );
      setTestPlugin(
        createActionPlugin(channel, {
          actions: [action],
          gatewayActions: mode === "gateway" ? ["send"] : [],
          messaging: { targetResolver: { looksLikeId: () => true } },
          threading: {
            resolveAutoThreadId,
            resolveCurrentChannelId: ({ to, threadId }) => (threadId ? `${to}:${threadId}` : to),
          },
          handleAction,
        }),
        channel,
      );
      const hasRepliedRef = { value: false };
      if (mode === "gateway") {
        mocks.callGatewayLeastPrivilege.mockResolvedValueOnce({ ok: true });
      }
      await runDelegated(
        channel,
        action,
        {
          target: "room",
          message: "Update",
          ...(mode === "gateway" ? { thread_id: "   " } : {}),
          ...(action === "poll" ? { pollQuestion: "Ready?", pollOption: ["Yes", "No"] } : {}),
        },
        {
          cfg: {
            ...createEnabledMessageActionConfig(channel),
            bindings: [{ agentId: "main", match: { channel, accountId: "default" } }],
          },
          agentId: "main",
          defaultAccountId: undefined,
          ...(mode === "gateway" ? { gateway: { clientName: "cli", mode: "cli" } } : {}),
          toolContext: {
            currentChannelId: "room",
            currentChannelProvider: channel,
            currentMessageId: "123",
            replyToMode: "first",
            hasRepliedRef,
          },
        },
      );
      expect(resolveAutoThreadId).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ to: "room", accountId: undefined }),
      );
      if (mode === "gateway") {
        expect(handleAction).not.toHaveBeenCalled();
        expect(mocks.callGatewayLeastPrivilege.mock.calls[0]?.[0]).toMatchObject({
          method: "message.action",
          params: { accountId: "default", params: { threadId: null, replyTo: "123" } },
        });
      } else {
        expect(handleAction).toHaveBeenCalledOnce();
        const sent = handleAction.mock.calls[0]?.[0];
        expect(sent?.accountId).toBe("default");
        expect(sent?.params.threadId).toBeUndefined();
        if (action === "send") {
          expect(sent?.params.replyTo).toBe("123");
        }
      }
      expect(hasRepliedRef.value).toBe(action === "send");
    },
  );

  it.each(["explicit", "projected", "local"] as const)(
    "edits the selected topic without threaded delivery (%s)",
    async (mode) => {
      const channel = "threadchat";
      const handleAction = vi.fn<PluginOptions["handleAction"]>(async () =>
        jsonResult({ ok: true }),
      );
      const resolveAutoThreadId = vi.fn(() => "77");
      setTestPlugin(
        createActionPlugin(channel, {
          actions: ["topic-edit", "send"],
          gatewayActions: [],
          capabilities: { chatTypes: ["group"], threads: true },
          messaging: { targetResolver: { looksLikeId: () => true } },
          threading: {
            acceptsThreadId: false,
            deliveryThreadIds: {
              "topic-edit": ({ messageThreadId }) =>
                typeof messageThreadId === "number" ? messageThreadId : undefined,
            },
            resolveAutoThreadId,
            resolveCurrentChannelId: mode === "local" ? undefined : ({ to }) => to,
          },
          handleAction,
        }),
        channel,
      );
      const toolContext = {
        currentChannelId: "room",
        currentChannelProvider: channel,
        currentThreadTs: "77",
        currentChatType: "group" as const,
      };
      const explicit = mode === "explicit";
      await runDelegated(
        channel,
        "topic-edit",
        {
          target: "room",
          name: "Builds",
          ...(explicit ? { threadId: "77", messageThreadId: 88 } : {}),
        },
        { toolContext },
      );
      expect(resolveAutoThreadId).toHaveBeenCalledTimes(explicit ? 0 : 1);
      expect(handleAction.mock.calls[0]?.[0]).toMatchObject({
        action: "topic-edit",
        params: { threadId: explicit ? "88" : "77" },
      });
      await expect(
        runDelegated(
          channel,
          "send",
          {
            target: "room",
            threadId: "77",
            message: "update",
          },
          { toolContext },
        ),
      ).rejects.toThrow(/does not support thread delivery/);
      expect(handleAction).toHaveBeenCalledOnce();
    },
  );

  it("keeps the current thread for edits and requires the selected target for creation and controls", async () => {
    const handleAction = vi.fn<PluginOptions["handleAction"]>(async () => jsonResult({ ok: true }));
    const actions = ["topic-edit", "thread-close", "topic-create", "thread-create"] as const;
    const channel = "threadchat";
    setTestPlugin(
      createActionPlugin(channel, {
        actions: [...actions],
        gatewayActions: [],
        messaging: { targetResolver: { looksLikeId: () => true } },
        threading: { resolveAutoThreadId: ({ toolContext }) => toolContext?.currentThreadTs },
        handleAction,
      }),
      channel,
    );
    for (const action of actions) {
      await runDelegated(
        channel,
        action,
        { target: "room", name: "Builds" },
        {
          toolContext: {
            currentChannelId: "room",
            currentChannelProvider: channel,
            currentThreadTs: "77",
            currentChatType: "group",
          },
        },
      );
      const dispatched = handleAction.mock.lastCall?.[0];
      expect(dispatched?.action).toBe(action);
      expect(dispatched?.params.threadId).toBe(action === "topic-edit" ? "77" : undefined);
    }
  });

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

  it.each([
    { mode: "automatic", params: {}, threadId: "77", lookups: 1 },
    { mode: "explicit", params: { threadId: "001" }, threadId: "001", lookups: 0 },
    { mode: "suppressed", params: { threadId: null }, threadId: undefined, lookups: 0 },
    { mode: "top-level", params: { topLevel: true }, threadId: undefined, lookups: 0 },
    { mode: "prepared empty", params: {}, threadId: undefined, lookups: 1 },
  ])(
    "previews the same $mode thread as native dispatch",
    async ({ mode, params, threadId, lookups }) => {
      const channel = "threadchat";
      const handleAction = vi.fn<PluginOptions["handleAction"]>(async () =>
        jsonResult({ ok: true }),
      );
      const resolveAutoThreadId = vi.fn(({ replyToId }: { replyToId?: string | null }) =>
        mode !== "prepared empty" && replyToId === "005" ? "77" : undefined,
      );
      setTestPlugin(
        createActionPlugin(channel, {
          actions: ["thread-reply"],
          gatewayActions: [],
          messaging: { targetResolver: { looksLikeId: () => true } },
          threading: {
            resolveAutoThreadId,
            ...(mode === "prepared empty"
              ? { resolveCurrentChannelId: ({ to }: { to: string }) => to }
              : {}),
          },
          handleAction,
        }),
        channel,
      );
      const request = { target: "room", message: "Update", replyTo: "005", ...params };
      const preview = await runDelegated(
        channel,
        "thread-reply",
        { ...request },
        {
          dryRun: true,
          cliThreadAction: "thread-reply",
        },
      );
      expect(preview.kind === "action" && preview.threadPreview).toStrictEqual({
        target: "room",
        ...(threadId ? { threadId } : {}),
      });
      expectUncalled(handleAction, mocks.callGatewayLeastPrivilege);
      expect(resolveAutoThreadId).toHaveBeenCalledTimes(lookups);
      await runDelegated(channel, "thread-reply", { ...request });
      expect(handleAction).toHaveBeenCalledOnce();
      expect(handleAction.mock.calls[0]?.[0].params.threadId ?? undefined).toBe(threadId);
      expect(resolveAutoThreadId).toHaveBeenCalledTimes(lookups * 2);
      expect(mocks.callGatewayLeastPrivilege).not.toHaveBeenCalled();
    },
  );

  it.each([
    { mode: "inherited", params: {}, threadId: "88", accountId: "branch", lookups: 1 },
    {
      mode: "explicit thread",
      params: { threadId: "88" },
      threadId: "88",
      accountId: "branch",
      lookups: 0,
    },
    {
      mode: "explicit account",
      params: { accountId: "default" },
      threadId: "88",
      accountId: "default",
      lookups: 1,
    },
    { mode: "empty", params: {}, threadId: undefined, accountId: "default", lookups: 1 },
  ])(
    "selects the native reply account once per request ($mode)",
    async ({ mode, params, threadId, accountId, lookups }) => {
      const channel = "threadchat";
      const handleAction = vi.fn<PluginOptions["handleAction"]>(async () =>
        jsonResult({ ok: true }),
      );
      const resolveAutoThreadId = vi.fn(
        ({
          replyToId,
          accountId: lookupAccount,
        }: {
          replyToId?: string | null;
          accountId?: string | null;
        }) =>
          mode === "empty"
            ? lookupAccount
              ? "77"
              : undefined
            : replyToId === "005"
              ? "88"
              : undefined,
      );
      const plugin = createActionPlugin(channel, {
        actions: ["reply"],
        gatewayActions: [],
        messaging: {
          inferTargetChatType: () => "group",
          targetResolver: { looksLikeId: () => true },
        },
        threading: {
          resolveAutoThreadId,
          resolveCurrentChannelId: ({ to, threadId: id }) => (id ? `${to}:${id}` : to),
        },
        handleAction,
      });
      setTestPlugin(
        { ...plugin, config: { ...plugin.config, listAccountIds: () => ["default", "branch"] } },
        channel,
      );
      const options: Partial<ActionInput> = {
        agentId: "main",
        defaultAccountId: undefined,
        cfg: {
          ...createEnabledMessageActionConfig(channel),
          bindings: [
            {
              agentId: "main",
              match: { channel, accountId: "default", peer: { kind: "group", id: "room" } },
            },
            {
              agentId: "main",
              match: { channel, accountId: "branch", peer: { kind: "group", id: "room:88" } },
            },
          ],
        },
      };
      const request = {
        target: "room",
        messageId: "007",
        message: "Update",
        replyTo: "005",
        ...params,
      };
      const preview = await runDelegated(
        channel,
        "reply",
        { ...request },
        {
          ...options,
          dryRun: true,
          cliThreadAction: "thread-reply",
          cliThreadRootMessageId: "007",
        },
      );
      expect(preview).toMatchObject({ kind: "action", accountId });
      expect(preview.kind === "action" && preview.threadPreview).toStrictEqual({
        target: "room",
        rootMessageId: "007",
        ...(threadId ? { threadId } : {}),
      });
      expectUncalled(handleAction, mocks.callGatewayLeastPrivilege);
      expect(resolveAutoThreadId).toHaveBeenCalledTimes(lookups);
      await runDelegated(channel, "reply", { ...request }, options);
      expect(resolveAutoThreadId).toHaveBeenCalledTimes(lookups * 2);
      expect(handleAction).toHaveBeenCalledOnce();
      const sent = handleAction.mock.calls[0]?.[0];
      expect(sent).toMatchObject({ accountId, params: { messageId: "007", replyTo: "005" } });
      expect(sent?.params.threadId ?? undefined).toBe(threadId);
    },
  );
});
