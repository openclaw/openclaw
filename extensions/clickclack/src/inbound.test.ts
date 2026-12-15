import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import "./discussions/session-authority.test-support.js";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import type { PluginRuntime } from "openclaw/plugin-sdk/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  recordPendingDiscussionOpen,
  reserveDiscussionBindingGeneration,
} from "./discussions/binding-generation.js";
import {
  getClickClackDiscussionBindingStore,
  type ClickClackDiscussionBinding,
} from "./discussions/binding-store.js";
import { markClickClackDiscussionChannelRevoked } from "./discussions/revoked-channel-store.js";
import { handleClickClackInbound } from "./inbound.js";
import {
  createInboundRuntime,
  createInboundAgentAccount,
  createInboundAuthor as createAuthor,
  publishInboundAccountConfig as publishAccountConfig,
  createInboundMessage as createMessage,
  createInboundDiscussionBinding,
  createInboundDiscussionConfig,
} from "./inbound.test-support.js";
import { setClickClackRuntime } from "./runtime.js";
import type { ClickClackMessage, CoreConfig, ResolvedClickClackAccount } from "./types.js";

const sendClickClackTextMock = vi.hoisted(() => vi.fn());
const VALID_MESSAGE_ID = "msg_01arz3ndektsv4rrffq69g5fav";
const SECOND_VALID_MESSAGE_ID = "msg_01arz3ndektsv4rrffq69g5faw";
const THIRD_VALID_MESSAGE_ID = "msg_01arz3ndektsv4rrffq69g5fax";

// mock-isolation: Inbound tests capture replies without performing network sends.
vi.mock("./outbound.js", () => ({ sendClickClackText: sendClickClackTextMock }));

function createAgentAccount(
  overrides: Partial<ResolvedClickClackAccount> = {},
): ResolvedClickClackAccount {
  const {
    config: _config,
    botUserId: _botUserId,
    botHandle: _botHandle,
    ...base
  } = createInboundAgentAccount();

  return {
    ...base,
    nativeProgress: false,
    ...overrides,
    config: {
      allowFrom: ["*"],
      workspace: overrides.workspace ?? base.workspace,
      botUserId: overrides.botUserId,
      ...overrides.config,
    },
  };
}

describe("handleClickClackInbound", () => {
  let runtime: PluginRuntime;
  beforeEach(() => {
    runtime = createInboundRuntime(true);
    setClickClackRuntime(runtime);
    sendClickClackTextMock.mockReset();
  });

  async function dispatchInbound(
    account: ResolvedClickClackAccount,
    config: CoreConfig,
    message: Partial<ClickClackMessage>,
    correlationId?: string,
  ) {
    publishAccountConfig(runtime, account, config);
    await handleClickClackInbound({
      buildContext: buildChannelInboundEventContext,
      account,
      config,
      message: createMessage(message),
      ...(correlationId ? { correlationId } : {}),
    });
  }

  async function bindDiscussion(
    binding = createInboundDiscussionBinding(),
    sessionKey = "agent:research:main",
  ) {
    await getClickClackDiscussionBindingStore(runtime).setIfCurrent(sessionKey, undefined, binding);
  }

  async function handleDiscussion(
    body: string,
    account = createAgentAccount({
      replyMode: "model",
      discussions: { enabled: true, workspace: "wsp_1", section: "Sessions" },
    }),
    config: CoreConfig = createInboundDiscussionConfig(),
  ) {
    vi.mocked(runtime.config.current).mockReturnValue(config);
    await handleClickClackInbound({
      buildContext: buildChannelInboundEventContext,
      account,
      config,
      message: createMessage({ channel_id: "chn_1", body }),
    });
  }

  function expectNoDispatch() {
    expect(runtime.llm.complete).not.toHaveBeenCalled();
    expect(runtime.channel.inbound.dispatch).not.toHaveBeenCalled();
  }

  it("logs and skips delivery when model mode produces no sendable text", async () => {
    vi.mocked(runtime.llm.complete).mockResolvedValue({
      text: "   ",
      provider: "openai",
      model: "gpt-5.4-mini",
      agentId: "service-bot",
      usage: {},
      execution: {
        mode: "direct-provider",
        owner: { kind: "provider", id: "openai" },
      },
      audit: { caller: { kind: "plugin", id: "clickclack" } },
    });
    const account = createAgentAccount({
      accountId: "service",
      agentId: "service-bot",
      replyMode: "model",
    });
    await dispatchInbound(account, {}, { body: "hello bot" });

    expect(sendClickClackTextMock).not.toHaveBeenCalled();
    expect(runtime.logging.getChildLogger).toHaveBeenCalledWith({
      plugin: "clickclack",
      feature: "model-reply",
    });
    const logger = vi.mocked(runtime.logging.getChildLogger).mock.results[0]?.value;
    expect(logger?.warn).toHaveBeenCalledWith(
      "[service] ClickClack model reply produced no sendable text",
    );
  });

  it("keeps native progress opt-in and durable activity independent", async () => {
    const cfg = { agents: { defaults: { model: "openai/gpt-5.4-mini" } } } satisfies CoreConfig;
    for (const [id, overrides] of [
      [VALID_MESSAGE_ID, {}],
      [SECOND_VALID_MESSAGE_ID, { nativeProgress: true }],
      [THIRD_VALID_MESSAGE_ID, { agentActivity: true }],
    ] as const) {
      await dispatchInbound(createAgentAccount(overrides), cfg, { id, thread_root_id: id });
    }

    const dispatchTurn = vi.mocked(runtime.channel.inbound.dispatch);
    expect(dispatchTurn).toHaveBeenCalledTimes(3);
    const [withoutOptIn, withNativeOnly, withActivityOnly] = dispatchTurn.mock.calls.map(
      ([call]) => call as { replyOptions?: Record<string, unknown> },
    );
    expect(withoutOptIn?.replyOptions?.runId).toBe(`clickclack:${VALID_MESSAGE_ID}`);
    expect(withoutOptIn?.replyOptions?.onItemEvent).toBeUndefined();
    expect(withoutOptIn?.replyOptions?.commentaryProgressEnabled).toBeUndefined();
    expect(withNativeOnly?.replyOptions?.runId).toBe(`clickclack:${SECOND_VALID_MESSAGE_ID}`);
    expect(typeof withNativeOnly?.replyOptions?.onItemEvent).toBe("function");
    expect(withNativeOnly?.replyOptions?.commentaryProgressEnabled).toBe(true);
    expect(withActivityOnly?.replyOptions?.runId).toBe(`clickclack:${THIRD_VALID_MESSAGE_ID}`);
    expect(typeof withActivityOnly?.replyOptions?.onItemEvent).toBe("function");
    expect(typeof withActivityOnly?.replyOptions?.onModelSelected).toBe("function");
  });

  it("maps the authoritative message id to the agent run and correlates the final reply", async () => {
    const account = createAgentAccount();
    await dispatchInbound(
      account,
      {},
      { id: VALID_MESSAGE_ID, thread_root_id: VALID_MESSAGE_ID },
      "fakeco.case_2",
    );

    const dispatchParams = vi.mocked(runtime.channel.inbound.dispatch).mock.calls[0]?.[0];
    expect(dispatchParams?.replyOptions?.runId).toBe(`clickclack:${VALID_MESSAGE_ID}`);

    await dispatchParams?.delivery.deliver({ text: "correlated reply" }, {} as never);

    expect(sendClickClackTextMock).toHaveBeenCalledWith(
      expect.objectContaining({
        correlationId: "fakeco.case_2",
        replyToId: VALID_MESSAGE_ID,
        text: "correlated reply",
      }),
    );
  });

  it("routes media replies through required durable delivery", async () => {
    const account = createAgentAccount();
    await dispatchInbound(account, {}, { id: VALID_MESSAGE_ID, thread_root_id: VALID_MESSAGE_ID });

    const delivery = vi.mocked(runtime.channel.inbound.dispatch).mock.calls[0]?.[0].delivery;
    if (typeof delivery?.durable !== "function") {
      throw new Error("expected ClickClack media durable delivery resolver");
    }
    const payload = { text: "artifact", mediaUrl: "/workspace/artifact.txt" };
    expect(delivery.durable(payload, { kind: "final" } as never)).toEqual({
      to: "channel:chn_1",
      threadId: undefined,
      replyToId: VALID_MESSAGE_ID,
      requiredCapabilities: {
        text: true,
        media: true,
        replyTo: true,
        messageSendingHooks: true,
        reconcileUnknownSend: true,
      },
    });
    await expect(delivery?.deliver(payload, { kind: "final" } as never)).rejects.toThrow(
      "ClickClack media reply requires durable delivery",
    );
    expect(sendClickClackTextMock).not.toHaveBeenCalled();
  });

  it("accepts ClickClack DM target syntax in allowFrom", async () => {
    vi.mocked(runtime.channel.commands.shouldComputeCommandAuthorized).mockReturnValue(true);
    const cfg = { agents: { defaults: { model: "openai/gpt-5.4-mini" } } } satisfies CoreConfig;
    const account = createAgentAccount({
      allowFrom: ["dm:usr_owner"],
      config: { allowFrom: ["dm:usr_owner"] },
    });
    await dispatchInbound(account, cfg, { channel_id: "", direct_conversation_id: "dcn_1" });

    const dispatchTurn = vi.mocked(runtime.channel.inbound.dispatch);
    expect(dispatchTurn).toHaveBeenCalledTimes(1);
    expect(dispatchTurn.mock.calls[0]?.[0].ctxPayload).toMatchObject({
      ChatType: "direct",
      CommandAuthorized: true,
    });
  });

  it("preserves session policy when an account overrides the routed agent", async () => {
    const cfg = {
      session: {
        dmScope: "per-channel-peer",
        mainKey: "work",
        identityLinks: { alice: ["clickclack:dm:usr_owner"] },
      },
      bindings: [
        {
          agentId: "binding-agent",
          match: {
            channel: "clickclack",
            accountId: "default",
            peer: { kind: "direct", id: "dm:usr_owner" },
          },
          session: { dmScope: "per-account-channel-peer" },
        },
      ],
    } satisfies CoreConfig;
    const account = createAgentAccount({ agentId: "service-bot" });
    await dispatchInbound(account, cfg, { channel_id: undefined, direct_conversation_id: "dcn_1" });

    const dispatchTurn = vi.mocked(runtime.channel.inbound.dispatch);
    expect(dispatchTurn.mock.calls[0]?.[0].route.sessionKey).toBe(
      "agent:service-bot:clickclack:direct:alice",
    );
  });

  it("rotates an old attachment before dispatch after the main session is replaced", async () => {
    const mainSessionKey = "agent:research:main";
    await bindDiscussion(
      createInboundDiscussionBinding({ sessionId: "old-session-id", archived: true }),
    );

    await handleDiscussion("Old discussion");

    expect(runtime.llm.complete).not.toHaveBeenCalled();
    expect(runtime.channel.inbound.dispatch).toHaveBeenCalledTimes(1);
    const dispatched = vi.mocked(runtime.channel.inbound.dispatch).mock.calls[0]?.[0];
    expect(dispatched?.route.agentId).toBe("research");
    expect(dispatched?.route.sessionKey).toMatch(
      /^agent:research:clickclack:channel:disc-[0-9a-f]{32}$/u,
    );
    expect(dispatched?.ctxPayload.GroupSystemPrompt).toContain(mainSessionKey);
    expect(dispatched?.ctxPayload.GroupSystemPrompt).toContain("sessions_history");
    expect(dispatched?.ctxPayload.GroupSystemPrompt).toContain("sessions_send");
    expect(getClickClackDiscussionBindingStore(runtime).get(mainSessionKey)).toMatchObject({
      sessionId: "session-id",
      channelId: "chn_1",
      externalRef: "openclaw:test:research",
    });
  });

  it("drops inbound delivery as soon as the main session is archived", async () => {
    vi.mocked(runtime.agent.session.getSessionEntry).mockReturnValue({
      sessionId: "session-id",
      updatedAt: 2,
      archivedAt: 1,
    });
    await bindDiscussion();

    await handleDiscussion("Archived before sync");

    expectNoDispatch();
  });

  it("drops a persisted managed channel after discussions are disabled", async () => {
    await bindDiscussion();

    await handleDiscussion("Use the normal route", createAgentAccount({ replyMode: "model" }), {});

    expectNoDispatch();
  });

  it("drops delayed inbound after the live binding has been released", async () => {
    const mainSessionKey = "agent:research:released";
    const binding: ClickClackDiscussionBinding = createInboundDiscussionBinding({
      externalRef: "openclaw:test:released",
      label: "Released",
    });
    const bindingStore = getClickClackDiscussionBindingStore(runtime);
    await bindingStore.setIfCurrent(mainSessionKey, undefined, binding);
    await markClickClackDiscussionChannelRevoked(runtime, mainSessionKey, binding);
    await bindingStore.deleteIfCurrent(mainSessionKey, binding);

    await handleDiscussion("Delayed managed event", createAgentAccount({ replyMode: "model" }), {});

    expectNoDispatch();
  });

  it("does not lose managed ownership when the local account id changes", async () => {
    await bindDiscussion(
      createInboundDiscussionBinding({
        externalRef: "openclaw:test:renamed-account",
        label: "Renamed account",
      }),
    );

    await handleDiscussion(
      "Old managed channel",
      createAgentAccount({ accountId: "replacement", replyMode: "model" }),
      {},
    );

    expectNoDispatch();
  });

  it("quarantines unbound channel events while a create outcome is ambiguous", async () => {
    const account = createAgentAccount({ replyMode: "model" });
    publishAccountConfig(runtime, account);
    const sessionKey = "agent:research:pending";
    const generation = await reserveDiscussionBindingGeneration({
      runtime,
      sessionKey,
      accountId: "default",
      credentialFingerprint: "test-fingerprint",
      destinationIdentity: "http://127.0.0.1:8080\0wsp_1",
    });
    await recordPendingDiscussionOpen({
      runtime,
      sessionKey,
      generation,
      pending: {
        accountId: "default",
        serverBaseUrl: "http://127.0.0.1:8080",
        workspaceId: "wsp_1",
        sessionId: "session-id",
        externalRef: "openclaw:test:pending",
        credentialFingerprint: "test-fingerprint",
      },
    });

    await handleClickClackInbound({
      buildContext: buildChannelInboundEventContext,
      account,
      config: {} satisfies CoreConfig,
      message: createMessage({ channel_id: "chn_unknown", body: "Maybe managed" }),
    });

    expectNoDispatch();
  });

  it("drops a managed channel after the discussion workspace changes", async () => {
    await bindDiscussion();
    const account = createAgentAccount({
      replyMode: "model",
      discussions: { enabled: true, workspace: "wsp_2", section: "Sessions" },
    });

    const currentConfig = {
      channels: {
        clickclack: {
          enabled: true,
          baseUrl: account.baseUrl,
          token: account.token,
          workspace: "wsp_2",
          replyMode: "model",
          discussions: { enabled: true, workspace: "wsp_2" },
        },
      },
    } satisfies CoreConfig;
    vi.mocked(runtime.config.current).mockReturnValue(currentConfig);
    await handleClickClackInbound({
      buildContext: buildChannelInboundEventContext,
      account,
      config: currentConfig,
      message: createMessage({ channel_id: "chn_1", body: "Use the normal route" }),
    });

    expectNoDispatch();
  });

  it("preserves binding scope for a canonically equivalent account agent", async () => {
    const cfg = {
      agents: { entries: { "service-bot": {} } },
      session: { dmScope: "main" },
      bindings: [
        {
          agentId: "service-bot",
          match: {
            channel: "clickclack",
            accountId: "default",
            peer: { kind: "direct", id: "dm:usr_owner" },
          },
          session: { dmScope: "per-account-channel-peer" },
        },
      ],
    } satisfies CoreConfig;
    const account = createAgentAccount({ agentId: "SERVICE-BOT" });
    await dispatchInbound(account, cfg, { channel_id: undefined, direct_conversation_id: "dcn_1" });

    const dispatchTurn = vi.mocked(runtime.channel.inbound.dispatch);
    expect(dispatchTurn.mock.calls[0]?.[0]).toMatchObject({
      route: {
        agentId: "service-bot",
        sessionKey: "agent:service-bot:clickclack:default:direct:dm:usr_owner",
      },
    });
  });

  it("does not dispatch agent turns from senders outside allowFrom", async () => {
    vi.mocked(runtime.channel.commands.shouldComputeCommandAuthorized).mockReturnValue(true);
    const cfg = { agents: { defaults: { model: "openai/gpt-5.4-mini" } } } satisfies CoreConfig;
    const account = createAgentAccount({
      allowFrom: ["usr_owner"],
      config: { allowFrom: ["usr_owner"] },
    });
    await dispatchInbound(account, cfg, {
      author_id: "usr_attacker",
      author: createAuthor({ id: "usr_attacker", display_name: "Attacker", handle: "attacker" }),
    });

    expect(runtime.channel.inbound.dispatch).not.toHaveBeenCalled();
    expect(runtime.channel.reply.dispatchReplyWithBufferedBlockDispatcher).not.toHaveBeenCalled();
  });
});

function createModelRuntime(text = "service bot online"): PluginRuntime {
  return createPluginRuntimeMock({
    llm: {
      complete: vi.fn<PluginRuntime["llm"]["complete"]>().mockResolvedValue({
        text,
        provider: "openai",
        model: "gpt-5.6-luna",
        agentId: "service-bot",
        usage: {},
        execution: { mode: "direct-provider", owner: { kind: "provider", id: "openai" } },
        audit: { caller: { kind: "plugin", id: "clickclack" } },
      }),
    },
  });
}

function createModelAccount(): ResolvedClickClackAccount {
  return {
    ...createAgentAccount(),
    accountId: "model-loop-account",
    workspace: "wsp_model_loop",
    botUserId: "usr_model_receiver",
    agentId: "service-bot",
    replyMode: "model",
    allowFrom: ["usr_model_sender"],
    allowBots: true,
    botLoopProtection: { maxEventsPerWindow: 1, windowSeconds: 60, cooldownSeconds: 60 },
    discussions: { enabled: false, workspace: "wsp_model_loop", section: "Sessions" },
    config: { workspace: "wsp_model_loop" },
  };
}

function createModelMessage(
  id = "msg_01arz3ndektsv4rrffq69g5fca",
  conversation = "dm_model_prefix",
  body = "hello bot",
  kind: "human" | "bot" = "human",
): ClickClackMessage {
  return createMessage({
    id,
    workspace_id: "wsp_model_loop",
    channel_id: undefined,
    direct_conversation_id: conversation,
    author_id: "usr_model_sender",
    thread_root_id: id,
    body,
    author: createAuthor({
      id: "usr_model_sender",
      kind,
      display_name: "Model sender",
      handle: "model-sender",
    }),
  });
}

describe("ClickClack direct-model response prefix", () => {
  beforeEach(() => {
    sendClickClackTextMock.mockClear();
  });

  it.each([
    ["root", "[bot]", undefined, undefined, "[bot] service bot online"],
    ["account", "[root]", "[svc]", undefined, "[svc] service bot online"],
    ["templated", "[{model}]", undefined, undefined, "[gpt-5.6-luna] service bot online"],
    ["empty account override", "[root]", "", undefined, "service bot online"],
    ["identity", "auto", undefined, "Service Bot", "[Service Bot] service bot online"],
  ] as const)(
    "renders the %s prefix on model replies",
    async (_label, responsePrefix, accountPrefix, identity, expected) => {
      const cfg: CoreConfig = {
        channels: {
          clickclack: {
            responsePrefix,
            ...(accountPrefix !== undefined
              ? { accounts: { "model-loop-account": { responsePrefix: accountPrefix } } }
              : {}),
          },
        },
        ...(identity
          ? { agents: { entries: { "service-bot": { identity: { name: identity } } } } }
          : {}),
      };
      const runtime = createModelRuntime();
      const account = createModelAccount();
      publishAccountConfig(runtime, account, cfg);
      setClickClackRuntime(runtime);
      await handleClickClackInbound({
        buildContext: buildChannelInboundEventContext,
        account,
        config: cfg,
        message: createModelMessage(),
      });

      expect(runtime.channel.inbound.dispatch).not.toHaveBeenCalled();
      expect(runtime.agent.runEmbeddedAgent).not.toHaveBeenCalled();
      expect(vi.mocked(runtime.llm.complete).mock.calls[0]?.[0]).not.toHaveProperty("maxTokens");
      expect(sendClickClackTextMock.mock.calls[0]?.[0]?.text).toBe(expected);
    },
  );

  it("does not add a second prefix when the completion already opens with one", async () => {
    sendClickClackTextMock.mockClear();
    const runtime = createModelRuntime("[bot] service bot online");
    const account = createModelAccount();
    const config = { channels: { clickclack: { responsePrefix: "[bot]" } } };
    publishAccountConfig(runtime, account, config);
    setClickClackRuntime(runtime);
    await handleClickClackInbound({
      buildContext: buildChannelInboundEventContext,
      account,
      config,
      message: createModelMessage(),
    });
    expect(sendClickClackTextMock.mock.calls[0]?.[0]?.text).toBe("[bot] service bot online");
  });
});

describe("ClickClack direct-model bot loop protection", () => {
  beforeEach(() => {
    sendClickClackTextMock.mockClear();
  });

  it("suppresses the second bot message before model completion", async () => {
    const runtime = createModelRuntime();
    setClickClackRuntime(runtime);
    const account = createModelAccount();
    publishAccountConfig(runtime, account);
    const message = createModelMessage(
      "msg_01arz3ndektsv4rrffq69g5fbx",
      "dm_model_loop_suppression",
      "hello from the other bot",
      "bot",
    );

    await handleClickClackInbound({
      buildContext: buildChannelInboundEventContext,
      account,
      config: {} as CoreConfig,
      message,
    });
    await handleClickClackInbound({
      buildContext: buildChannelInboundEventContext,
      account,
      config: {} as CoreConfig,
      message: { ...message, id: "msg_01arz3ndektsv4rrffq69g5fby" },
    });

    expect(runtime.llm.complete).toHaveBeenCalledTimes(1);
    expect(sendClickClackTextMock).toHaveBeenCalledTimes(1);
  });

  it("retries the same bot message without consuming another loop slot", async () => {
    const runtime = createModelRuntime();
    const complete = vi.mocked(runtime.llm.complete);
    complete.mockRejectedValueOnce(new Error("transient model failure"));
    setClickClackRuntime(runtime);
    const account = createModelAccount();
    publishAccountConfig(runtime, account);
    const message = createModelMessage(
      "msg_01arz3ndektsv4rrffq69g5fbz",
      "dm_model_loop_retry",
      "retry this message",
      "bot",
    );

    await expect(
      handleClickClackInbound({
        buildContext: buildChannelInboundEventContext,
        account,
        config: {} as CoreConfig,
        message,
      }),
    ).rejects.toThrow("transient model failure");
    await handleClickClackInbound({
      buildContext: buildChannelInboundEventContext,
      account,
      config: {} as CoreConfig,
      message,
    });

    expect(complete).toHaveBeenCalledTimes(2);
    expect(sendClickClackTextMock).toHaveBeenCalledTimes(1);
  });
});
