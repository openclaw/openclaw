import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/config.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { MessageActionResult } from "../../infra/outbound/message-action-contracts.js";
import {
  resolveOutboundSessionRoute,
  type OutboundSessionRoute,
} from "../../infra/outbound/outbound-session.js";
import { buildChannelOutboundSessionRoute } from "../../plugin-sdk/thread-aware-outbound-session-route.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { createSessionConversationTestRegistry } from "../../test-utils/session-conversation-registry.js";
import { finalizeAgentToolAvailability } from "../agent-tool-availability.js";
import type { AgentToolGatewayRequestCaller } from "./in-process-gateway.js";
import { createMessageTool } from "./message-tool-execution.js";
import { prepareMessageSendRun } from "./message-tool-send-run.js";

const mocks = vi.hoisted(() => ({
  dispatch: vi.fn(),
  synthesize: vi.fn(async () => ({
    success: true,
    audioPath: "/tmp/openclaw-voice.ogg",
    audioAsVoice: true,
  })),
}));

vi.mock("../../tts/tts-synthesis.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../tts/tts-synthesis.js")>()),
  textToSpeechCore: mocks.synthesize,
}));

vi.mock("../../infra/outbound/message-action-runner.js", async () => ({
  ...(await vi.importActual<typeof import("../../infra/outbound/message-action-runner.js")>(
    "../../infra/outbound/message-action-runner.js",
  )),
  runMessageAction: mocks.dispatch,
}));

// mock-isolation: secret resolution would otherwise contact an operator Gateway.
vi.mock("../../cli/command-secret-gateway.js", () => ({
  resolveCommandSecretRefsViaGateway: async ({ config }: { config: unknown }) => ({
    resolvedConfig: config,
    diagnostics: [],
  }),
}));

const requesterSessionKey = "agent:main:main";
const config = {
  agents: { ownership: "explicit", entries: { main: {} } },
  session: { mainKey: "main", scope: "per-sender" },
  tools: { sessions: { visibility: "all" } },
} satisfies OpenClawConfig;

type GatewayRequest = Parameters<AgentToolGatewayRequestCaller>[0];

function exactSlackRegistry() {
  const registry = createSessionConversationTestRegistry();
  const slack = registry.channels.find((entry) => entry.plugin.id === "slack")?.plugin;
  if (!slack?.messaging) {
    throw new Error("expected the Slack test plugin");
  }
  slack.messaging.resolveOutboundSessionRoute = ({ cfg, agentId, accountId, target, threadId }) => {
    const [kind, id = target] = target.split(":");
    const chatType = kind === "user" ? "direct" : "channel";
    return buildChannelOutboundSessionRoute({
      cfg,
      agentId,
      channel: "slack",
      accountId,
      recipientSessionExact: !id.startsWith("shared"),
      peer: { kind: chatType, id },
      chatType,
      from: `slack:${target}`,
      to: target,
      // Like Discord, an explicit thread keeps the channel's session key.
      ...(threadId != null ? { threadId } : {}),
    });
  };
  return registry;
}

function postedResult(
  deliveryStatus: "sent" | "failed" | "partial_failed",
  routeKey: string,
  threadId?: string,
  deliveredText = "Summarize",
  receiptThreadId?: string,
): MessageActionResult {
  return {
    kind: "send",
    channel: "slack",
    action: "send",
    to: "channel:C42",
    handledBy: "core",
    payload: {},
    sendResult: {
      channel: "slack",
      to: "channel:C42",
      via: "direct",
      mediaUrl: null,
      deliveryStatus,
      result: {
        channel: "slack",
        messageId: "1700.2",
        ...(receiptThreadId
          ? {
              receipt: {
                platformMessageIds: ["1700.2"],
                parts: [],
                threadId: receiptThreadId,
                sentAt: 1,
              },
            }
          : {}),
      },
      ...(deliveryStatus === "partial_failed" ? { sentBeforeError: true } : {}),
    },
    sessionRoute: { sessionKey: routeKey, ...(threadId ? { threadId } : {}) },
    deliveredText,
    dryRun: false,
  };
}

describe("message send with run", () => {
  let state: OpenClawTestState;
  let targetSessionKey: string;
  const callGateway = vi.fn().mockImplementation(async (request: GatewayRequest) => {
    if (request.method === "sessions.resolve") {
      return { key: targetSessionKey, agentId: "main" };
    }
    if (request.method !== "agent") {
      throw new Error(`Unexpected Gateway method: ${request.method}`);
    }
    return { runId: "destination-run" };
  });
  const sessionsSend = { agentSessionKey: requesterSessionKey, config, callGateway };
  // Mirrors the send: it resolves its own route and hands it to the run check before posting.
  const prepare = async (
    args: Record<string, unknown>,
    overrides: Partial<Parameters<typeof prepareMessageSendRun>[0]> = {},
  ) => {
    const run = prepareMessageSendRun({
      args: {
        action: "send",
        channel: "slack",
        target: "channel:C42",
        message: "Summarize",
        ...args,
      },
      cfg: config,
      channel: "slack",
      agentId: "main",
      ownSessionKeys: [requesterSessionKey],
      sessionsSend,
      ...overrides,
    });
    const merged = { channel: "slack", target: "channel:C42", ...args } as {
      channel?: string;
      target: string;
      threadId?: string;
    };
    await run.checkRoute(
      await resolveOutboundSessionRoute({
        cfg: overrides.cfg ?? config,
        channel: merged.channel ?? "slack",
        agentId: "main",
        target: merged.target,
        ...(merged.threadId ? { threadId: merged.threadId } : {}),
      }),
      undefined,
    );
    return run;
  };

  const posts = (result: MessageActionResult, route?: OutboundSessionRoute) =>
    mocks.dispatch.mockImplementation(
      async (input: {
        checkSessionRoute?: (route: OutboundSessionRoute | null) => Promise<void>;
      }) => {
        await input.checkSessionRoute?.(
          route ??
            (await resolveOutboundSessionRoute({
              cfg: config,
              channel: "slack",
              agentId: "main",
              target: "channel:C42",
            })),
        );
        return result;
      },
    );

  const agentCalls = () =>
    callGateway.mock.calls.flatMap((call: unknown[]) => {
      const request = call[0];
      return isRecord(request) && request.method === "agent" && isRecord(request.params)
        ? [request.params]
        : [];
    });
  const executeRun = async (
    opts: {
      target?: string;
      message?: string;
      run?: boolean;
      cfg?: OpenClawConfig;
      sessionsSendCallable?: boolean;
      sessionsSendConfig?: OpenClawConfig;
      signal?: AbortSignal;
    } = {},
  ) => {
    const cfg = opts.cfg ?? config;
    const tool = createMessageTool({
      config: cfg,
      agentSessionKey: requesterSessionKey,
      sessionsSend: { ...sessionsSend, config: opts.sessionsSendConfig ?? cfg },
    });
    const peer = { name: "sessions_send", description: "", parameters: {} };
    finalizeAgentToolAvailability(opts.sessionsSendCallable === false ? [tool] : [tool, peer]);
    const result = await tool.execute(
      "call-1",
      {
        action: "send",
        channel: "slack",
        target: opts.target ?? "channel:C42",
        message: opts.message ?? "Summarize",
        run: opts.run ?? true,
      },
      opts.signal,
    );
    return isRecord(result.details) ? result.details : {};
  };

  beforeEach(async () => {
    mocks.dispatch.mockReset();
    state = await createOpenClawTestState({ scenario: "minimal" });
    setRuntimeConfigSnapshot(config);
    setActivePluginRegistry(exactSlackRegistry());
    callGateway.mockClear();
    const route = await resolveOutboundSessionRoute({
      cfg: config,
      channel: "slack",
      agentId: "main",
      target: "channel:C42",
    });
    if (!route) {
      throw new Error("expected a Slack session route");
    }
    targetSessionKey = route.sessionKey;
    for (const { sessionKey, sessionId } of [
      { sessionKey: requesterSessionKey, sessionId: "requester-session" },
      { sessionKey: targetSessionKey, sessionId: "target-session" },
    ]) {
      await replaceSessionEntry(
        { agentId: "main", sessionKey },
        { sessionId, updatedAt: Date.now() },
      );
    }
  });

  afterEach(async () => {
    await state.cleanup();
  });

  it("refuses before posting when the destination cannot be started", async () => {
    await expect(prepare({}, { sessionsSend: undefined })).rejects.toThrow(/sessions_send/);
    await expect(prepare({ media: "https://example.com/a.png" })).rejects.toThrow(/text message/);
    await expect(prepare({ target: "channel:C99" })).rejects.toThrow(/no existing session/);
    await expect(prepare({}, { ownSessionKeys: [targetSessionKey] })).rejects.toThrow(
      /reply directly/,
    );
    await expect(prepare({ channel: undefined })).rejects.toThrow(/channel, target and message/);
    await expect(prepare({}, { channel: "discord" })).rejects.toThrow(/requested slack channel/);
    await expect(prepare({ target: "channel:shared-room" })).rejects.toThrow(/of its own/);
    await expect(
      prepare({ target: "user:U1" }, { ownSessionKeys: ["agent:main:other"] }),
    ).rejects.toThrow(/of its own/);
    await expect(prepare({})).resolves.toMatchObject({ sessionKey: targetSessionKey });
  });

  it("refuses a direct chat whose session an identity link shares with other channels", async () => {
    const linked = {
      ...config,
      session: {
        ...config.session,
        dmScope: "per-peer",
        identityLinks: { alex: ["slack:U1", "telegram:42"] },
      },
    } satisfies OpenClawConfig;
    await replaceSessionEntry(
      { agentId: "main", sessionKey: "agent:main:direct:alex" },
      { sessionId: "linked-session", updatedAt: Date.now() },
    );
    await expect(prepare({ target: "user:U1" }, { cfg: linked })).rejects.toThrow(/of its own/);
    const canonical = {
      ...config,
      session: {
        ...config.session,
        dmScope: "per-account-channel-peer",
        identityLinks: { u1: ["slack:U1", "slack:U2"] },
      },
    } satisfies OpenClawConfig;
    await replaceSessionEntry(
      { agentId: "main", sessionKey: "agent:main:slack:default:direct:u1" },
      { sessionId: "canonical-session", updatedAt: Date.now() },
    );
    await expect(prepare({ target: "user:U1" }, { cfg: canonical })).rejects.toThrow(/of its own/);
  });

  it("refuses a direct chat whose session other accounts share", async () => {
    const scoped = (dmScope: "per-channel-peer" | "per-account-channel-peer") =>
      ({ ...config, session: { ...config.session, dmScope } }) satisfies OpenClawConfig;
    for (const sessionKey of ["agent:main:slack:direct:u1", "agent:main:slack:default:direct:u1"]) {
      await replaceSessionEntry(
        { agentId: "main", sessionKey },
        { sessionId: sessionKey, updatedAt: 1 },
      );
    }
    await expect(
      prepare({ target: "user:U1" }, { cfg: scoped("per-channel-peer") }),
    ).rejects.toThrow(/of its own/);
    await expect(
      prepare({ target: "user:U1" }, { cfg: scoped("per-account-channel-peer") }),
    ).resolves.toMatchObject({ sessionKey: "agent:main:slack:default:direct:u1" });
  });

  it.each(["default account", "agent binding"])(
    "starts the isolated direct session selected by the %s",
    async (selection) => {
      const cfg: OpenClawConfig = {
        ...config,
        session: { ...config.session, dmScope: "per-account-channel-peer" },
        channels: { slack: { enabled: true, accounts: { default: {}, ops: {} } } },
        bindings:
          selection === "agent binding"
            ? [{ agentId: "main", match: { channel: "slack", accountId: "ops" } }]
            : [],
      };
      const registry = exactSlackRegistry();
      const slack = registry.channels.find((entry) => entry.plugin.id === "slack")!.plugin;
      slack.config.listAccountIds = () => ["default", "ops"];
      slack.config.defaultAccountId = () => (selection === "default account" ? "ops" : "default");
      const sendText = vi.fn().mockResolvedValue({ channel: "slack", messageId: "1700.2" });
      slack.outbound = { deliveryMode: "direct", sendText };
      setActivePluginRegistry(registry);
      setRuntimeConfigSnapshot(cfg);
      targetSessionKey = "agent:main:slack:ops:direct:u012345678";
      await replaceSessionEntry(
        { agentId: "main", sessionKey: targetSessionKey },
        { sessionId: "ops-session", updatedAt: Date.now() },
      );
      const actual = await vi.importActual<
        typeof import("../../infra/outbound/message-action-runner.js")
      >("../../infra/outbound/message-action-runner.js");
      mocks.dispatch.mockImplementationOnce(actual.runMessageAction);
      const details = await executeRun({ cfg, target: "user:U012345678" });
      expect(sendText).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ accountId: "ops", text: "Summarize" }),
      );
      expect(details.run).toMatchObject({ status: "started" });
      expect(agentCalls()).toEqual([
        expect.objectContaining({ sessionKey: targetSessionKey, accountId: "ops" }),
      ]);
    },
  );

  it("refuses a thread kept in the channel's session without allowThreadTargets", async () => {
    await expect(prepare({ threadId: "1700.9" })).rejects.toThrow(/allowThreadTargets/);
  });

  it("refuses to start the session that receives this session's completion report", async () => {
    await replaceSessionEntry(
      { agentId: "main", sessionKey: requesterSessionKey },
      {
        sessionId: "requester-session",
        updatedAt: Date.now(),
        completionOwnerSessionKey: targetSessionKey,
      },
    );
    await expect(prepare({})).rejects.toThrow(/completion report/);
  });

  it.each([
    { name: "failed post", deliveryStatus: "failed" as const, posted: false },
    { name: "post whose final text is unknown", deliveredText: "", posted: true },
    { name: "post the channel placed in a new thread", receiptThreadId: "1700.7", posted: true },
    { name: "partial post", deliveryStatus: "partial_failed" as const, posted: true },
    {
      name: "post to another conversation",
      routeKey: "agent:main:slack:channel:c99",
      posted: true,
    },
  ])("does not start the destination session after a $name", async (scenario) => {
    posts(
      postedResult(
        scenario.deliveryStatus ?? "sent",
        scenario.routeKey ?? targetSessionKey,
        undefined,
        scenario.deliveredText ?? "Summarize",
        scenario.receiptThreadId,
      ),
    );
    const details = await executeRun();
    expect(details.run).toMatchObject({ status: "not_started", posted: scenario.posted });
    expect(agentCalls()).toHaveLength(0);
  });

  it("refuses before posting when the send resolves the current thread instead", async () => {
    // Slack recovers the current thread for a send to its own channel without threadId.
    const parent = await resolveOutboundSessionRoute({
      cfg: config,
      channel: "slack",
      agentId: "main",
      target: "channel:C42",
    });
    if (!parent) {
      throw new Error("expected a Slack session route");
    }
    posts(postedResult("sent", targetSessionKey), { ...parent, threadId: "1700.5" });
    await expect(executeRun()).rejects.toThrow(/allowThreadTargets.*Nothing was sent/);
    expect(agentCalls()).toHaveLength(0);
  });

  it("refuses before posting when sessions_send is not callable", async () => {
    await expect(executeRun({ sessionsSendCallable: false })).rejects.toThrow(/sessions_send/);
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  it("reports a confirmed post whose destination turn is denied", async () => {
    posts(postedResult("sent", targetSessionKey));
    const details = await executeRun({
      sessionsSendConfig: { ...config, tools: { sessions: { visibility: "self" } } },
    });
    expect(details.run).toMatchObject({ status: "not_started", posted: true });
    expect(agentCalls()).toHaveLength(0);
  });

  it("stops the destination turn when the request is cancelled during admission", async () => {
    const controller = new AbortController();
    posts(postedResult("sent", targetSessionKey));
    callGateway.mockImplementationOnce(async () => {
      controller.abort();
      return { key: targetSessionKey, agentId: "main" };
    });
    const details = await executeRun({ signal: controller.signal });
    expect(details.run).not.toMatchObject({ status: "started" });
    expect(agentCalls()).toHaveLength(0);
  });

  it.each([
    { run: true, suffix: "" },
    { run: true, suffix: " [[tts:text]]Speech only[[/tts:text]]" },
    { run: false, suffix: "" },
  ])(
    "delivers a text request with automatic speech (run: $run, suffix: $suffix)",
    async ({ run, suffix }) => {
      const registry = exactSlackRegistry();
      const slack = registry.channels.find((entry) => entry.plugin.id === "slack")!.plugin;
      const sendText = vi.fn().mockResolvedValue({ channel: "slack", messageId: "1700.2" });
      const sendMedia = vi.fn().mockResolvedValue({ channel: "slack", messageId: "1700.3" });
      slack.outbound = { deliveryMode: "direct", sendText, sendMedia };
      setActivePluginRegistry(registry);
      const { runMessageAction } = await vi.importActual<
        typeof import("../../infra/outbound/message-action-runner.js")
      >("../../infra/outbound/message-action-runner.js");
      mocks.dispatch.mockImplementationOnce(runMessageAction);
      const cfg = { ...config, tts: { auto: "always" as const } };
      setRuntimeConfigSnapshot(cfg);
      const message = "Please check the weekly report.";
      mocks.synthesize.mockClear();
      const details = await executeRun({ cfg, message: message + suffix, run });
      if (!run) {
        expect(mocks.synthesize).toHaveBeenCalledOnce();
        expect(sendMedia).toHaveBeenCalledOnce();
        expect(sendText).not.toHaveBeenCalled();
        expect(agentCalls()).toHaveLength(0);
        return;
      }
      expect({
        text: sendText.mock.calls.length,
        media: sendMedia.mock.calls.length,
        run: details.run,
        turns: agentCalls().length,
      }).toMatchObject({ text: 1, media: 0, run: { status: "started" }, turns: 1 });
      expect(mocks.synthesize).not.toHaveBeenCalled();
      expect(sendText).toHaveBeenCalledWith(expect.objectContaining({ text: message }));
      expect(agentCalls()[0]).toMatchObject({
        sessionKey: targetSessionKey,
        message: expect.stringContaining(message),
      });
      expect(agentCalls()[0]?.message).not.toContain("Speech only");
    },
  );

  it("strips speech-only blocks on run=true when speech is off without injecting a notice", async () => {
    const registry = exactSlackRegistry();
    const slack = registry.channels.find((entry) => entry.plugin.id === "slack")!.plugin;
    const sendText = vi.fn().mockResolvedValue({ channel: "slack", messageId: "1700.2" });
    const sendMedia = vi.fn().mockResolvedValue({ channel: "slack", messageId: "1700.3" });
    slack.outbound = { deliveryMode: "direct", sendText, sendMedia };
    setActivePluginRegistry(registry);
    const { runMessageAction } = await vi.importActual<
      typeof import("../../infra/outbound/message-action-runner.js")
    >("../../infra/outbound/message-action-runner.js");
    mocks.dispatch.mockImplementationOnce(runMessageAction);
    const cfg = { ...config, tts: { auto: "off" as const } };
    setRuntimeConfigSnapshot(cfg);
    const message = "Please check the weekly report.";
    mocks.synthesize.mockClear();

    const details = await executeRun({
      cfg,
      message: `${message} [[tts:text]]Speech only[[/tts:text]]`,
      run: true,
    });
    expect({
      text: sendText.mock.calls.length,
      media: sendMedia.mock.calls.length,
      run: details.run,
      turns: agentCalls().length,
    }).toMatchObject({ text: 1, media: 0, run: { status: "started" }, turns: 1 });
    expect(mocks.synthesize).not.toHaveBeenCalled();
    expect(sendText).toHaveBeenCalledWith(expect.objectContaining({ text: message }));
    expect(agentCalls()[0]?.message).toContain(message);
    expect(agentCalls()[0]?.message).not.toContain("Speech only");
  });

  it.each(["off", "always"] as const)(
    "refuses a speech-only run=true send before posting or starting a turn (tts.auto: %s)",
    async (auto) => {
      const registry = exactSlackRegistry();
      const slack = registry.channels.find((entry) => entry.plugin.id === "slack")!.plugin;
      const sendText = vi.fn().mockResolvedValue({ channel: "slack", messageId: "1700.2" });
      const sendMedia = vi.fn().mockResolvedValue({ channel: "slack", messageId: "1700.3" });
      slack.outbound = { deliveryMode: "direct", sendText, sendMedia };
      setActivePluginRegistry(registry);
      const { runMessageAction } = await vi.importActual<
        typeof import("../../infra/outbound/message-action-runner.js")
      >("../../infra/outbound/message-action-runner.js");
      mocks.dispatch.mockImplementationOnce(runMessageAction);
      const cfg = { ...config, tts: { auto } };
      setRuntimeConfigSnapshot(cfg);
      mocks.synthesize.mockClear();

      await expect(
        executeRun({
          cfg,
          message: "[[tts:text]]Speech only[[/tts:text]]",
          run: true,
        }),
      ).rejects.toThrow("send requires text or media or location");
      expect(mocks.synthesize).not.toHaveBeenCalled();
      expect(sendText).not.toHaveBeenCalled();
      expect(sendMedia).not.toHaveBeenCalled();
      expect(agentCalls()).toHaveLength(0);
    },
  );

  it("starts one destination turn with the delivered text and answers in that conversation", async () => {
    // A send hook rewrote the requested "Summarize" before the channel received it.
    posts(postedResult("sent", targetSessionKey, "1700.1", "Summarize\nfrom the post"));
    const details = await executeRun();
    expect(mocks.dispatch).toHaveBeenCalledTimes(1);
    expect(mocks.dispatch.mock.calls[0]?.[0]).toMatchObject({ forceCoreDelivery: true });
    expect(details.run).toEqual({ status: "started", runId: "destination-run" });
    const agent = agentCalls();
    expect(agent).toHaveLength(1);
    expect(agent[0]).toMatchObject({
      sessionKey: targetSessionKey,
      message: expect.stringContaining("Summarize\nfrom the post"),
      deliver: true,
      channel: "slack",
      to: "channel:C42",
      threadId: "1700.1",
      inputProvenance: { kind: "inter_session", sourceSessionKey: requesterSessionKey },
    });
  });
});
