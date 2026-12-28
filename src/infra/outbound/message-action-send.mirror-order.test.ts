import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withinTest } from "../../../test/helpers/promise.js";
import { createEnteredGate } from "../../agents/entered-gate.test-support.js";
import { jsonResult } from "../../agents/tools/common.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../../config/config.js";
import {
  loadExactSessionEntry,
  loadTranscriptEventsSync,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { isCanonicalSessionTranscriptEntry } from "../../config/sessions/transcript-tree.js";
import { withSessionTranscriptWriteAssertion } from "../../config/sessions/transcript-write-context.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import {
  captureGatewayRootWorkReleaseObserver,
  runWithGatewayIndependentRootWorkAdmission,
} from "../../process/gateway-work-admission.js";
import { withSessionTurn } from "../../sessions/session-controller.admission.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { sessionDeliveryOrigin } from "../../utils/delivery-context.read.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../../utils/message-channel.js";
import { buildOutboundBaseSessionKey } from "./base-session-key.js";
import { runMessageAction } from "./message-action-runner.js";

vi.mock("../../tts/tts.runtime.js", () => ({
  maybeApplyTtsToPayload: vi.fn(async (params: { payload: unknown }) => params.payload),
}));

const MAIN_SESSION_KEY = "agent:main:main";
const discordOrigin = { provider: "discord", from: "discord:operator" };

describe("confirmed outbound route and transcript ownership", () => {
  const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-mirror-order-");
  let storePath: string;
  let cfg: OpenClawConfig;
  let plugin: ChannelPlugin;
  const handleAction = vi.fn();
  const sendMedia = vi.fn();
  let executionMode: "local" | "gateway" = "local";
  const transcriptScope = () => ({
    agentId: "main",
    sessionKey: MAIN_SESSION_KEY,
    sessionId: "main-session",
    storePath,
  });
  const mainSessionOrigin = () =>
    sessionDeliveryOrigin(loadExactSessionEntry(transcriptScope())?.entry);
  const send = (params: Record<string, unknown> = { to: "user:12345", message: "hi" }) =>
    runMessageAction({
      cfg,
      action: "send",
      params: { channel: "testchat", ...params },
      agentId: "main",
      dryRun: false,
    });

  beforeEach(async () => {
    storePath = path.join(sessionDirs.make(), "sessions.json");
    cfg = {
      session: { store: storePath },
      channels: { testchat: { enabled: true } },
    } as OpenClawConfig;
    handleAction.mockReset();
    sendMedia.mockReset();
    plugin = {
      ...createChannelTestPluginBase({ id: "testchat" }),
      config: {
        listAccountIds: () => ["default"],
        resolveAccount: () => ({ enabled: true }),
        isConfigured: () => true,
      },
      actions: {
        describeMessageTool: () => ({ actions: ["send"] }),
        supportsAction: ({ action }) => action === "send",
        resolveExecutionMode: () => executionMode,
        handleAction,
      },
      outbound: {
        deliveryMode: "direct",
        sendMedia,
        sendText: async () => {
          throw new Error("unexpected core sendText");
        },
      },
    };
    setActivePluginRegistry(createTestRegistry([{ pluginId: "testchat", source: "test", plugin }]));
    await upsertSessionEntryCore(transcriptScope(), {
      sessionId: "main-session",
      updatedAt: 100,
      chatType: "direct",
      delivery: normalizeSessionDeliveryState({
        context: { channel: "discord", accountId: "default", to: "user:operator" },
        origin: { ...discordOrigin, accountId: "default" },
      }),
    });
  });

  afterEach(() => {
    setActivePluginRegistry(createTestRegistry([]));
  });

  it("leaves the main session route untouched when the send fails", async () => {
    handleAction.mockRejectedValue(
      new Error("testchat bot token missing. Set channels.testchat.botToken."),
    );

    await expect(send()).rejects.toThrow("token missing");

    expect(handleAction).toHaveBeenCalledOnce();
    expect(mainSessionOrigin()).toMatchObject(discordOrigin);
  });

  it("persists the outbound route after a successful send", async () => {
    handleAction.mockResolvedValue(jsonResult({ ok: true, messageId: "m1" }));

    const result = await send();

    expect(result.kind).toBe("send");
    expect(mainSessionOrigin()).toMatchObject({ provider: "testchat", from: "testchat:12345" });
  });

  it.each(["plugin", "core"] as const)(
    "records each confirmed %s media send once in its destination",
    async (handledBy) => {
      cfg = { ...cfg, session: { ...cfg.session, dmScope: "per-channel-peer" } };
      handleAction.mockResolvedValue(
        handledBy === "plugin" ? jsonResult({ ok: true, messageId: "media-send" }) : null,
      );
      sendMedia.mockResolvedValue({ channel: "testchat", messageId: "media-send" });
      const mediaUrls = ["https://example.com/one/chart.png", "https://example.com/two/chart.png"];
      for (const media of [...mediaUrls, mediaUrls[1]]) {
        const result = await send({ target: "user:12345", message: "Chart", media });
        expect(result.handledBy).toBe(handledBy);
      }
      const destinationKey = "agent:main:testchat:direct:12345";
      const destination = loadExactSessionEntry({
        ...transcriptScope(),
        sessionKey: destinationKey,
      });
      const rows = loadTranscriptEventsSync({
        ...transcriptScope(),
        sessionKey: destinationKey,
        sessionId: destination!.entry.sessionId,
      }).filter((event) => isCanonicalSessionTranscriptEntry(event) && event.type === "message");
      expect(rows).toHaveLength(3);
      for (const row of rows) {
        expect(row).toMatchObject({
          message: {
            model: "automation-result",
            content: [{ type: "text", text: "Chart\nchart.png" }],
          },
        });
      }
      expect(
        new Set(rows.map((row) => JSON.stringify(row).match(/"idempotencyKey":"([^"]+)"/)?.[1]))
          .size,
      ).toBe(3);
      expect(
        loadTranscriptEventsSync(transcriptScope()).filter(
          (event) => isCanonicalSessionTranscriptEntry(event) && event.type === "message",
        ),
      ).toEqual([]);
      expect(handledBy === "plugin" ? handleAction : sendMedia).toHaveBeenCalledTimes(3);
    },
  );

  describe("a scheduled job's send", () => {
    const CHAT = "agent:main:testchat:channel:12345";
    const THREAD = `${CHAT}:thread:11`;
    const DM = "agent:main:testchat:direct:12345";
    const TOPIC = `${MAIN_SESSION_KEY}:thread:12345:11`;
    const SAME_ID = `${DM}:thread:12345:12345`;
    const topic = { to: "user:12345", threadId: "11", session: { dmScope: "main" } } as const;
    type Job = {
      to?: string;
      threadId?: string;
      session?: OpenClawConfig["session"];
      boundTo?: string;
      owner?: string;
      exact?: boolean;
      receipt?: Record<string, unknown>;
      requesterAccountId?: string;
    };

    it.each<[number, string, string, Job]>([
      [1, "its own chat", CHAT, {}],
      [1, "its own thread", THREAD, { threadId: "11" }],
      [1, "its own thread that is a channel", CHAT, { threadId: "12345", receipt: {} }],
      [1, "its own direct-chat topic", TOPIC, topic],
      [0, "its own chat now bound to another agent", CHAT, { boundTo: "other" }],
      [0, "its own topic now of another agent", TOPIC, { ...topic, owner: "other" }],
      [0, "its own chat with a failing owner lookup", CHAT, { owner: "error" }],
      [0, "another chat", CHAT, { to: "channel:67890" }],
      [0, "another direct-chat topic", TOPIC, { ...topic, threadId: "12" }],
      [0, "the chat around its thread", THREAD, {}],
      [0, "the chat around a topic with the chat's id", SAME_ID, { to: "user:12345", receipt: {} }],
      [0, "its own plain direct chat", DM, { to: "user:12345" }],
      [0, "the shared main session", MAIN_SESSION_KEY, { ...topic, threadId: undefined }],
      [0, "an unconfirmed chat", CHAT, { exact: false }],
      [0, "its own chat with an unknown job account", CHAT, { requesterAccountId: undefined }],
      [0, "its own topic through a second bot", TOPIC, { ...topic, requesterAccountId: "second" }],
    ])("is saved %i times for %s", async (saved, _name, sessionKey, job) => {
      const { to = "channel:12345", threadId, boundTo, owner, exact = true, receipt } = job;
      const peer = { kind: "channel", id: "12345" } as const;
      const messaging: ChannelPlugin["messaging"] = {
        targetResolver: { looksLikeId: () => true },
        ...(owner && {
          prepareConversationRouteOwnersAsync: async (inputs) => {
            if (owner === "error") {
              throw new Error("owner lookup failed");
            }
            return inputs.map(() => () => ({ kind: "agent", agentId: owner }));
          },
        }),
        resolveOutboundSessionRoute: ({ target, currentSessionKey, ...route }) => {
          const [kind, id] = target.startsWith("channel:")
            ? (["channel", target.slice(8)] as const)
            : (["direct", target.slice(5)] as const);
          const key = { ...route, channel: "testchat", peer: { kind, id } };
          const baseSessionKey = buildOutboundBaseSessionKey(key);
          const thread =
            route.threadId ?? currentSessionKey?.split(":thread:")[1]?.split(":").at(-1);
          const suffix = kind === "direct" && thread ? `${id}:${thread}` : thread;
          return {
            sessionKey:
              suffix && suffix !== id ? `${baseSessionKey}:thread:${suffix}` : baseSessionKey,
            baseSessionKey,
            recipientSessionExact: exact,
            peer: { kind, id },
            chatType: kind,
            from: `testchat:${id}`,
            to: target,
            ...(thread ? { threadId: thread } : {}),
          };
        },
      };
      const jobPlugin = { ...plugin, messaging };
      setActivePluginRegistry(
        createTestRegistry([{ pluginId: "testchat", source: "test", plugin: jobPlugin }]),
      );
      handleAction.mockResolvedValue(jsonResult({ ok: true, messageId: "job-answer", receipt }));
      const target = { ...transcriptScope(), sessionKey, sessionId: "job-chat" };
      await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: 100 });
      await runMessageAction({
        cfg: {
          ...cfg,
          session: { ...cfg.session, dmScope: "per-channel-peer", ...job.session },
          agents: { entries: boundTo ? { main: {}, other: {} } : { main: {} } },
          bindings: boundTo
            ? [{ type: "route", agentId: boundTo, match: { channel: "testchat", peer } }]
            : [],
        },
        action: "send",
        params: { channel: "testchat", to, message: "job answer", ...(threadId && { threadId }) },
        agentId: "main",
        sessionKey,
        sessionId: target.sessionId,
        sourceReplySessionKey: sessionKey,
        messageActionAuthorization: {
          requesterAccountId: "requesterAccountId" in job ? job.requesterAccountId : "default",
          scheduled: { policy: { version: 1, mode: "trusted" }, assertCurrent: () => {} },
        },
        dryRun: false,
      });
      expect(handleAction).toHaveBeenCalledOnce();
      const answers = loadTranscriptEventsSync(target).filter((event) =>
        JSON.stringify(event).includes('"text":"job answer"'),
      );
      expect(answers).toHaveLength(saved);
    });
  });

  describe("Gateway-executed plugin sends", () => {
    const OTHER_SESSION_KEY = "agent:main:testchat:direct:12345";
    const gatewayRequest = vi.fn();
    const sendViaGateway = async (input: Partial<Parameters<typeof runMessageAction>[0]> = {}) => {
      let drained = Promise.resolve();
      const result = await runWithGatewayIndependentRootWorkAdmission(async () => {
        const observe = captureGatewayRootWorkReleaseObserver();
        if (!observe) {
          throw new Error("missing Gateway root admission");
        }
        drained = new Promise<void>((resolve) => {
          observe(() => resolve());
        });
        return runMessageAction({
          cfg,
          action: "send",
          params: { channel: "testchat", to: "user:12345", message: "card details" },
          agentId: "main",
          sessionKey: MAIN_SESSION_KEY,
          dryRun: false,
          gateway: {
            clientName: GATEWAY_CLIENT_NAMES.CLI,
            mode: GATEWAY_CLIENT_MODES.CLI,
            request: gatewayRequest,
          },
          ...input,
        });
      }, "gateway-mirror-test");
      return { result, drained };
    };
    const transcriptMessages = (sessionKey: string) => {
      const entry = loadExactSessionEntry({ ...transcriptScope(), sessionKey })?.entry;
      if (!entry?.sessionId) {
        return [];
      }
      return loadTranscriptEventsSync({
        ...transcriptScope(),
        sessionKey,
        sessionId: entry.sessionId,
      }).filter((event) => isCanonicalSessionTranscriptEntry(event) && event.type === "message");
    };

    beforeEach(() => {
      gatewayRequest.mockReset();
      gatewayRequest.mockResolvedValue({ ok: true, messageId: "gw-1" });
      executionMode = "gateway";
      cfg = { ...cfg, session: { ...cfg.session, dmScope: "per-channel-peer" } };
    });

    afterEach(() => {
      executionMode = "local";
    });

    it("does not write delegated history while the destination turn is active", async ({
      signal,
    }) => {
      const target = {
        ...transcriptScope(),
        sessionKey: OTHER_SESSION_KEY,
        sessionId: "destination",
      };
      await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: 100 });
      const turnGate = createEnteredGate();
      const turn = withSessionTurn(target, turnGate.wait);
      let drained = Promise.resolve();
      try {
        await withinTest(turnGate.entered, signal);
        const sent = await withinTest(
          withSessionTranscriptWriteAssertion(
            transcriptScope(),
            () => {},
            () => sendViaGateway(),
          ),
          signal,
        );
        drained = sent.drained;
        expect(sent.result.handledBy).toBe("plugin");
        expect(gatewayRequest).toHaveBeenCalledOnce();
        expect(handleAction).not.toHaveBeenCalled();
        expect(transcriptMessages(OTHER_SESSION_KEY)).toEqual([]);
        expect(transcriptMessages(MAIN_SESSION_KEY)).toEqual([]);
        turnGate.release();
        await withinTest(turn, signal);
        await withinTest(drained, signal);
      } finally {
        turnGate.release();
        await Promise.allSettled([turn, drained]);
      }
    });

    it.each([
      { name: "current source", input: { sessionKey: OTHER_SESSION_KEY } },
      { name: "source-reply override", input: { sourceReplySessionKey: OTHER_SESSION_KEY } },
      { name: "suppressed send", receipt: { status: "suppressed" } },
      { name: "failed send", receipt: { ok: false, error: "send failed", messageId: "attempt" } },
      { name: "dry-run receipt", receipt: { dryRun: true, messageId: "preview" } },
      {
        name: "partial delivery",
        receipt: { deliveryStatus: "partial_failed", sentBeforeError: true, messageId: "partial" },
      },
    ])("does not add destination history for $name", async ({ input, receipt }) => {
      if (receipt) {
        gatewayRequest.mockResolvedValueOnce(receipt);
      }
      const { drained } = await sendViaGateway(input);
      await drained;
      expect(gatewayRequest).toHaveBeenCalledOnce();
      expect(transcriptMessages(OTHER_SESSION_KEY)).toEqual([]);
    });
  });

  it.each([
    ["suppresses delivery", { status: "suppressed", reason: "cancelled_by_message_sending_hook" }],
    ["fails with an attempt ID", { ok: false, error: "send failed", messageId: "attempt-id" }],
    ["returns a dry-run receipt", { dryRun: true, messageId: "preview-id" }],
  ] as const)(
    "leaves the stored route and transcript untouched when a plugin %s",
    async (_name, payload) => {
      const transcriptBefore = loadTranscriptEventsSync(transcriptScope());
      handleAction.mockResolvedValue(jsonResult(payload));
      const result = await send({ to: "user:12345", message: "omitted" });
      expect(result.payload).toEqual(payload);
      expect.soft(mainSessionOrigin()).toMatchObject(discordOrigin);
      expect(loadTranscriptEventsSync(transcriptScope())).toEqual(transcriptBefore);
    },
  );
});
