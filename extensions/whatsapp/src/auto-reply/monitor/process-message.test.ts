import fs from "node:fs/promises";
import path from "node:path";
import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import { withTempDir } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestWebInboundMessage } from "../../inbound/test-message.test-helper.js";
import { editGroupHistory, type GroupHistoryEntry } from "./inbound-context.js";

const {
  resolvePolicyMock,
  buildContextMock,
  isControlCommandMessageMock,
  replyPlanParamsMock,
  runChannelInboundEventParamsMock,
  runMessageReceivedMock,
  shouldComputeCommandAuthorizedMock,
  trackBackgroundTaskMock,
  shouldLogVerboseMock,
  inboundInfoMock,
  inboundDebugMock,
  dmRouteTargetMock,
} = vi.hoisted(() => ({
  resolvePolicyMock: vi.fn(),
  buildContextMock: vi.fn(),
  isControlCommandMessageMock: vi.fn(() => false),
  replyPlanParamsMock: vi.fn(),
  runChannelInboundEventParamsMock: vi.fn(),
  runMessageReceivedMock: vi.fn(async () => undefined),
  shouldComputeCommandAuthorizedMock: vi.fn(() => false),
  trackBackgroundTaskMock: vi.fn(),
  shouldLogVerboseMock: vi.fn(() => false),
  inboundInfoMock: vi.fn(),
  inboundDebugMock: vi.fn(),
  dmRouteTargetMock: vi.fn<() => string | null>(() => null),
}));

vi.mock("openclaw/plugin-sdk/channel-inbound", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/channel-inbound")>();
  return {
    ...actual,
    runChannelInboundEvent: async (params: Parameters<typeof actual.runChannelInboundEvent>[0]) => {
      runChannelInboundEventParamsMock(params);
      return await actual.runChannelInboundEvent(params);
    },
  };
});

vi.mock("../../inbound-policy.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../inbound-policy.js")>()),
  resolveWhatsAppCommandAuthorized: async () => true,
  resolveWhatsAppInboundPolicy: resolvePolicyMock,
}));

vi.mock("./inbound-dispatch.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./inbound-dispatch.js")>();
  return {
    ...actual,
    prepareWhatsAppInboundContext: async (
      params: Parameters<typeof actual.prepareWhatsAppInboundContext>[0],
    ) => {
      const prepared = await actual.prepareWhatsAppInboundContext(params);
      return {
        ...prepared,
        ctxPayload: buildContextMock(params, prepared.ctxPayload),
      };
    },
    createWhatsAppReplyPlan: (...args: unknown[]) => {
      const params = args[0] as { replyResolver?: unknown };
      replyPlanParamsMock(params);
      return {
        dispatcherOptions: {},
        delivery: { deliver: async () => {} },
        replyOptions: {},
        replyResolver: params.replyResolver,
        finalize: () => true,
      };
    },
    resolveWhatsAppDmRouteTarget: dmRouteTargetMock,
    updateWhatsAppMainLastRoute: () => {},
  };
});

vi.mock("openclaw/plugin-sdk/plugin-runtime", () => ({
  getGlobalHookRunner: () => ({
    hasHooks: (hookName: string) => hookName === "message_received",
    runMessageReceived: runMessageReceivedMock,
  }),
}));

vi.mock("../../identity.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../identity.js")>()),
  getPrimaryIdentityId: () => null,
  getSelfIdentity: () => ({ e164: "+15550001111" }),
  getSenderIdentity: () => ({ name: "Alice", e164: "+15550002222" }),
}));

vi.mock("../loggers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../loggers.js")>()),
  whatsappInboundLog: { info: inboundInfoMock, debug: inboundDebugMock },
}));

vi.mock("./ack-reaction.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ack-reaction.js")>()),
  maybeSendAckReaction: async () => {},
}));

vi.mock("./inbound-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./inbound-context.js")>()),
  resolveVisibleWhatsAppReplyContext: () => null,
}));

vi.mock("./last-route.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./last-route.js")>()),
  trackBackgroundTask: trackBackgroundTaskMock,
}));

vi.mock("./runtime-api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./runtime-api.js")>()),
  createChannelMessageReplyPipeline: () => ({
    onModelSelected: () => {},
    responsePrefix: undefined,
  }),
  logVerbose: () => {},
  resolveInboundSessionEnvelopeContextAsync: async () => ({
    storePath: "/tmp",
    envelopeOptions: { includeTimestamp: false },
    previousTimestamp: undefined,
  }),
  resolvePinnedMainDmOwnerFromAllowlist: () => null,
  isControlCommandMessage: isControlCommandMessageMock,
  shouldComputeCommandAuthorized: shouldComputeCommandAuthorizedMock,
  shouldLogVerbose: shouldLogVerboseMock,
}));

import { clearInternalHooks, registerInternalHook } from "openclaw/plugin-sdk/hook-runtime";
import { attachWhatsAppIngressLifecycle } from "../../inbound/ingress-lifecycle.js";
import { blockedAdmission, createMonitorContext } from "./monitor.test-support.js";
import { processMessage } from "./process-message.js";

function makePolicy() {
  return {
    account: { accountId: "default", authDir: "/tmp/wa-test-auth", groups: {} },
    groupPolicy: "allowlist",
    configuredAllowFrom: [],
    groupAllowFrom: [],
    isSelfChat: false,
  };
}

const GROUP_JID = "123@g.us";

function makeBaseMsg(overrides: { body?: string; commandBody?: string } = {}) {
  const body = overrides.body ?? "hi";
  return createTestWebInboundMessage({
    event: { id: "msg1", timestamp: 1710000000 },
    payload: { body, commandBody: overrides.commandBody },
    platform: {
      chatJid: GROUP_JID,
      recipientJid: "+15550001111",
    },
    admission: {
      accountId: "default",
      conversation: { kind: "group", id: GROUP_JID },
      sender: { id: "+15550002222" },
      senderAccess: { reasonCode: "group_policy_allowed" },
    },
    group: { subject: "Test Group" },
  });
}

const baseRoute = {
  agentId: "main",
  channel: "whatsapp",
  accountId: "default",
  sessionKey: "agent:main:whatsapp:group:123@g.us",
  mainSessionKey: "agent:main:whatsapp:group:123@g.us",
  lastRoutePolicy: "main",
  matchedBy: "default",
} as const;

function callProcessMessage({
  replyLoggerInfo = () => {},
  ...overrides
}: Partial<Parameters<typeof processMessage>[0]> & {
  replyLoggerInfo?: () => void;
} = {}) {
  return processMessage({
    buildContext: buildChannelInboundEventContext,
    ...createMonitorContext(replyLoggerInfo),
    cfg: {},
    msg: makeBaseMsg(),
    route: baseRoute,
    groupHistoryKey: "whatsapp:default:group:123@g.us",
    groupHistoryLimit: 20,
    maxMediaBytes: 1024,
    ...overrides,
  });
}

describe("processMessage inbound context", () => {
  beforeEach(() => {
    buildContextMock.mockReset();
    isControlCommandMessageMock.mockReset().mockReturnValue(false);
    resolvePolicyMock.mockReset().mockReturnValue(makePolicy());
    replyPlanParamsMock.mockClear();
    runChannelInboundEventParamsMock.mockClear();
    runMessageReceivedMock.mockClear();
    shouldComputeCommandAuthorizedMock.mockReset().mockReturnValue(false);
    trackBackgroundTaskMock.mockClear();
    shouldLogVerboseMock.mockReset().mockReturnValue(false);
    inboundInfoMock.mockClear();
    inboundDebugMock.mockClear();
    dmRouteTargetMock.mockReset().mockReturnValue(null);
    clearInternalHooks();
    buildContextMock.mockImplementation(
      (params: { groupSystemPrompt?: string; combinedBody?: string }) => ({
        GroupSystemPrompt: params.groupSystemPrompt,
        Body: params.combinedBody ?? "",
      }),
    );
  });

  afterEach(clearInternalHooks);

  describe.each(["group", "direct"] as const)("%s system prompt selection", (kind) => {
    it.each<{
      name: string;
      targetId: string;
      entries?: Record<string, { systemPrompt?: string | null }>;
      expected?: string;
    }>([
      { name: "no target", targetId: "", entries: { "*": { systemPrompt: "wildcard" } } },
      { name: "absent map", targetId: "specific" },
      {
        name: "trimmed specific entry",
        targetId: "specific",
        entries: { specific: { systemPrompt: "  chosen  " }, "*": { systemPrompt: "wildcard" } },
        expected: "chosen",
      },
      {
        name: "wildcard fallback",
        targetId: "specific",
        entries: { "*": { systemPrompt: "wildcard" } },
        expected: "wildcard",
      },
      {
        name: "whitespace suppresses wildcard",
        targetId: "specific",
        entries: { specific: { systemPrompt: "   " }, "*": { systemPrompt: "wildcard" } },
      },
      { name: "missing prompt", targetId: "specific", entries: { specific: {} } },
      {
        name: "null falls back to wildcard",
        targetId: "specific",
        entries: { specific: { systemPrompt: null }, "*": { systemPrompt: "wildcard" } },
        expected: "wildcard",
      },
    ])("forwards $name into inbound context", async ({ targetId, entries, expected }) => {
      const otherMap = { "*": { systemPrompt: "wrong conversation kind" } };
      resolvePolicyMock.mockReturnValue({
        ...makePolicy(),
        account: {
          ...makePolicy().account,
          groups: kind === "group" ? entries : otherMap,
          direct: kind === "direct" ? entries : otherMap,
        },
      });
      await callProcessMessage({
        msg: createTestWebInboundMessage({ admission: { conversation: { kind, id: targetId } } }),
      });
      expect(buildContextMock.mock.calls[0]?.[0].groupSystemPrompt).toBe(expected);
    });
  });

  it("prefers the resolved DM route target over the conversation ID for prompts", async () => {
    dmRouteTargetMock.mockReturnValue("resolved-peer");
    resolvePolicyMock.mockReturnValue({
      ...makePolicy(),
      account: {
        ...makePolicy().account,
        direct: {
          "resolved-peer": { systemPrompt: "resolved peer prompt" },
          "+15551234567": { systemPrompt: "conversation prompt" },
        },
      },
    });
    await callProcessMessage({ msg: createTestWebInboundMessage() });
    expect(buildContextMock.mock.calls[0]?.[0].groupSystemPrompt).toBe("resolved peer prompt");
  });

  it("keeps generated media notices out of command input", async () => {
    isControlCommandMessageMock.mockReturnValue(true);
    shouldComputeCommandAuthorizedMock.mockReturnValue(true);

    await callProcessMessage({
      msg: makeBaseMsg({
        body: "/reset\n\n[whatsapp attachment unavailable]",
        commandBody: "/reset",
      }),
    });

    expect(shouldComputeCommandAuthorizedMock).toHaveBeenCalledWith("/reset", {});
    expect(isControlCommandMessageMock).toHaveBeenCalledWith("/reset", {});
    expect(buildContextMock.mock.calls[0]?.[0]).toMatchObject({
      bodyForAgent: "/reset\n\n[whatsapp attachment unavailable]",
      command: { kind: "text-slash", authorized: true, body: "/reset" },
      rawBody: "/reset",
    });
  });

  it("keeps inbound message content in agent context, not diagnostics", async () => {
    const body = "private WhatsApp message with a confidential quotation";
    const combinedBody = `[WhatsApp 123@g.us] Alice (+15550002222): ${body}`;
    shouldLogVerboseMock.mockReturnValue(true);
    const info = vi.fn();
    await callProcessMessage({ msg: makeBaseMsg({ body }), replyLoggerInfo: info });

    expect(buildContextMock.mock.calls[0]?.[0]).toMatchObject({
      bodyForAgent: body,
      combinedBody,
      rawBody: body,
    });
    for (const calls of [
      info.mock.calls,
      inboundInfoMock.mock.calls,
      inboundDebugMock.mock.calls,
    ]) {
      expect(JSON.stringify(calls)).not.toContain(body);
    }
    expect(inboundInfoMock).toHaveBeenCalledWith(
      expect.stringContaining(`${combinedBody.length} chars`),
    );
  });

  it("uses a late LID mapping for captured history without accepting another member's edit", async () => {
    await withTempDir("whatsapp-captured-history-", async (authDir) => {
      const policy = makePolicy();
      resolvePolicyMock.mockReturnValue({
        ...policy,
        groupPolicy: "open",
        account: { ...policy.account, authDir },
      });
      buildContextMock.mockImplementationOnce((_params, actual) => actual);
      const key = "whatsapp:default:group:123@g.us";
      const histories = new Map<string, GroupHistoryEntry[]>([
        [
          key,
          [{ sender: "Alice", body: "Thursday", id: "history-1", senderJid: "88000000001@lid" }],
        ],
      ]);
      await callProcessMessage({
        groupHistories: histories,
        dispatchReplyFromConfig: async ({ ctx }) => {
          const entry = ctx.InboundHistory?.[0];
          expect(entry?.body).toBe("Thursday");
          histories.delete(key);
          await fs.writeFile(
            path.join(authDir, "lid-mapping-88000000001_reverse.json"),
            JSON.stringify("+15550002222"),
          );
          expect(
            editGroupHistory(
              histories,
              key,
              authDir,
              { e164: "+15550003333" },
              "history-1",
              "Wrong member",
            ),
          ).toBe(false);
          expect(
            editGroupHistory(
              histories,
              key,
              authDir + "-other",
              { e164: "+15550002222" },
              "history-1",
              "Wrong account",
            ),
          ).toBe(false);
          expect(entry?.body).toBe("Thursday");
          expect(
            editGroupHistory(
              histories,
              key,
              authDir,
              { e164: "+15550002222" },
              "history-1",
              "Friday",
            ),
          ).toBe(true);
          expect(entry?.body).toBe("Friday");
          return { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } };
        },
      });
    });
  });

  it("keeps only group messages received after the turn read its history", async () => {
    const historyKey = "whatsapp:default:group:123@g.us";
    const first = {
      sender: "Alice (+15550002222)",
      body: "quiet pending context",
      timestamp: 1710000000,
      id: "quiet-msg-1",
      senderJid: "15550002222@s.whatsapp.net",
    };
    buildContextMock.mockImplementationOnce((_params, actual) => actual);
    const entries = [first];
    const groupHistories = new Map([[historyKey, entries]]);

    const later = { ...first, body: "meeting code is TULIP-4729", id: "later" };
    await callProcessMessage({
      groupHistories,
      dispatchReplyFromConfig: async ({ ctx, replyOptions }) => {
        const entry = ctx.InboundHistory?.[0];
        expect(entry?.messageId).toBe(first.id);
        expect(entry && replyOptions?.pendingGroupHistory?.senders.get(entry)).toEqual([
          "+15550002222",
          first.senderJid,
        ]);
        entries.push(later);
        return { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } };
      },
    });

    expect(buildContextMock.mock.calls[0]?.[0].combinedBody).toContain("quiet pending context");
    expect(groupHistories.get(historyKey)).toEqual([later]);
  });

  it("keeps a failed turn's history without replaying it to an overlapping mention", async () => {
    const key = "whatsapp:default:group:123@g.us";
    const first = { sender: "Alice", body: "first quiet marker" };
    const later = { sender: "Alice", body: "later quiet marker" };
    const entries = [first];
    const groupHistories = new Map([[key, entries]]);
    await expect(
      callProcessMessage({
        groupHistories,
        dispatchReplyFromConfig: async () => {
          entries.push(later);
          await callProcessMessage({ groupHistories });
          throw new Error("first dispatch failed");
        },
      }),
    ).rejects.toThrow("first dispatch failed");
    const overlap = buildContextMock.mock.lastCall?.[0].combinedBody;
    expect(overlap).toContain(later.body);
    expect(overlap).not.toContain(first.body);
    await callProcessMessage({ groupHistories });
    const retry = buildContextMock.mock.lastCall?.[0].combinedBody;
    expect(retry).toContain(first.body);
    expect(retry).not.toContain(later.body);
  });

  it.each([
    ["a command reply", "/help", { commandReply: true }],
    ["a full queue", "@bot follow up", { queueCapRejected: true }],
    ["a refused steer", "@bot follow up", { collaborativeSteeringRefused: true }],
    ["a blocked agent run", "@bot follow up", { beforeAgentRunBlocked: true }],
  ] as const)(
    "keeps pending messages for the next agent turn after %s",
    async (_case, body, result) => {
      const key = "whatsapp:default:group:123@g.us";
      const pending = { sender: "Alice", body: "The dispatch code is TULIP-4729" };
      const groupHistories = new Map([[key, [pending]]]);
      await callProcessMessage({
        msg: makeBaseMsg({ body }),
        groupHistories,
        dispatchReplyFromConfig: async () => ({
          ...result,
          queuedFinal: true,
          counts: { tool: 0, block: 0, final: 1 },
        }),
      });
      await callProcessMessage({ groupHistories });
      expect(buildContextMock.mock.lastCall?.[0].combinedBody).toContain(pending.body);
    },
  );

  it.each([true, false])(
    "emits canonical WhatsApp hooks only with explicit opt-in: %s",
    async (enabled) => {
      const internalReceived = vi.fn();
      registerInternalHook("message:received", internalReceived);
      buildContextMock.mockImplementationOnce(() => ({
        Body: "hi",
        BodyForCommands: "hi",
        RawBody: "hi",
        CommandBody: "hi",
        From: GROUP_JID,
        To: "+15550001111",
        SessionKey: baseRoute.sessionKey,
        AccountId: "default",
        MessageSid: "msg1",
        SenderId: "+15550002222",
        SenderName: "Alice",
        SenderE164: "+15550002222",
        Timestamp: 1710000000,
        Provider: "whatsapp",
        Surface: "whatsapp",
        SuppressMessageReceivedHooks: true,
        OriginatingChannel: "whatsapp",
        OriginatingTo: GROUP_JID,
        GroupSubject: "Test Group",
      }));

      await callProcessMessage({
        cfg: enabled ? { channels: { whatsapp: { pluginHooks: { messageReceived: true } } } } : {},
      });
      await Promise.resolve();
      await Promise.resolve();
      if (!enabled) {
        expect(runMessageReceivedMock).not.toHaveBeenCalled();
        expect(internalReceived).not.toHaveBeenCalled();
        return;
      }
      const metadata = {
        to: "+15550001111",
        provider: "whatsapp",
        surface: "whatsapp",
        threadId: undefined,
        senderId: "+15550002222",
        senderName: "Alice",
        senderUsername: undefined,
        senderE164: "+15550002222",
        guildId: undefined,
        channelName: undefined,
        topicName: undefined,
      };
      expect(runMessageReceivedMock).toHaveBeenCalledTimes(1);
      expect(runMessageReceivedMock).toHaveBeenCalledWith(
        {
          from: GROUP_JID,
          content: "hi",
          timestamp: 1710000000,
          threadId: undefined,
          messageId: "msg1",
          senderId: "+15550002222",
          sessionKey: baseRoute.sessionKey,
          runId: undefined,
          metadata: {
            ...metadata,
            originatingChannel: "whatsapp",
            originatingTo: GROUP_JID,
            messageId: "msg1",
          },
        },
        {
          channelId: "whatsapp",
          accountId: "default",
          conversationId: GROUP_JID,
          sessionKey: baseRoute.sessionKey,
          messageId: "msg1",
          senderId: "+15550002222",
        },
      );
      expect(internalReceived).toHaveBeenCalledTimes(1);
      const internalEvent = internalReceived.mock.calls[0]![0];
      expect(internalEvent.timestamp).toBeInstanceOf(Date);
      expect({ ...internalEvent, timestamp: undefined }).toEqual({
        type: "message",
        action: "received",
        sessionKey: baseRoute.sessionKey,
        context: {
          from: GROUP_JID,
          content: "hi",
          timestamp: 1710000000,
          channelId: "whatsapp",
          accountId: "default",
          conversationId: GROUP_JID,
          messageId: "msg1",
          metadata,
        },
        timestamp: undefined,
        messages: [],
      });
    },
  );

  it("passes one lifecycle and owning dispatcher through the portable turn boundary", async () => {
    buildContextMock.mockImplementationOnce(() => ({
      Body: "hi",
      RawBody: "hi",
      CommandBody: "hi",
      SessionKey: baseRoute.sessionKey,
      Provider: "whatsapp",
      Surface: "whatsapp",
    }));
    const lifecycle = {
      abortSignal: new AbortController().signal,
      onAdopted: vi.fn(async () => undefined),
      onDeferred: vi.fn(),
      onAbandoned: vi.fn(async () => undefined),
    };
    const dispatchReplyFromConfig = vi.fn(async () => ({
      queuedFinal: false,
      counts: { tool: 0, block: 0, final: 0 },
    }));
    const msg = attachWhatsAppIngressLifecycle(makeBaseMsg(), lifecycle as never);

    await callProcessMessage({ msg, dispatchReplyFromConfig });

    const runParams = runChannelInboundEventParamsMock.mock.calls[0]![0];
    const replyPlanParams = replyPlanParamsMock.mock.calls[0]![0];
    expect(runParams.turnAdoptionLifecycle).toBe(replyPlanParams.turnAdoptionLifecycle);
    expect(dispatchReplyFromConfig).toHaveBeenCalledOnce();
    expect(trackBackgroundTaskMock).toHaveBeenCalledTimes(1);
    expect(trackBackgroundTaskMock.mock.calls[0]?.[0]).toBeInstanceOf(Set);
    expect(trackBackgroundTaskMock.mock.calls[0]?.[1]).toBeInstanceOf(Promise);
    expect(runParams.raw).not.toHaveProperty("platform");
    expect(runParams.raw).not.toHaveProperty("admission");
  });

  // WhatsApp setup completes on this report, so group traffic and failed turns must not make it.
  it.each([
    { name: "a direct message the agent handled", group: false, fails: false, reported: 1 },
    { name: "a group message the agent handled", group: true, fails: false, reported: 0 },
    { name: "a direct message whose dispatch failed", group: false, fails: true, reported: 0 },
  ])("reports agent handling only for $name", async ({ group, fails, reported }) => {
    buildContextMock.mockImplementation(() => ({
      Body: "hi",
      RawBody: "hi",
      CommandBody: "hi",
      SessionKey: baseRoute.sessionKey,
      Provider: "whatsapp",
      Surface: "whatsapp",
    }));
    const dispatchReplyFromConfig = vi.fn(async () => {
      if (fails) {
        throw new Error("agent unavailable");
      }
      return { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } };
    });
    const onDirectDispatch = vi.fn();

    await callProcessMessage({
      msg: group ? makeBaseMsg() : createTestWebInboundMessage(),
      dispatchReplyFromConfig,
      onDirectDispatch,
    }).catch(() => false);

    expect(dispatchReplyFromConfig).toHaveBeenCalledOnce();
    expect(onDirectDispatch).toHaveBeenCalledTimes(reported);
  });

  it("drops blocked admission before session record and reply dispatch", async () => {
    const result = await callProcessMessage({
      msg: createTestWebInboundMessage({
        admission: blockedAdmission(),
      }),
    });

    expect(result).toBe(false);
    expect(buildContextMock).not.toHaveBeenCalled();
    expect(trackBackgroundTaskMock).not.toHaveBeenCalled();
    expect(replyPlanParamsMock).not.toHaveBeenCalled();
    expect(runMessageReceivedMock).not.toHaveBeenCalled();
  });
});
