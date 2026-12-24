import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import type { MsgContext } from "../auto-reply/templating.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { loadTranscriptEvents, replaceSessionEntry } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { installDeliveryQueueTmpDirHooks } from "../infra/outbound/delivery-queue.test-helpers.js";
import { createEmptyPluginRegistry } from "../plugins/registry.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import { createOutboundTestPlugin, createTestRegistry } from "../test-utils/channel-plugins.js";
import { sendTranscriptEcho } from "./echo-transcript.js";

describe("Telegram transcript echo durable ownership", () => {
  const fixtures = installDeliveryQueueTmpDirHooks();
  const sendText = vi.fn();

  beforeEach(() => {
    vi.stubEnv("OPENCLAW_STATE_DIR", fixtures.tmpDir());
    sendText.mockReset().mockResolvedValue({ channel: "telegram", messageId: "echo-fixture" });
    setActivePluginRegistry(
      createTestRegistry([
        {
          pluginId: "telegram",
          source: "test",
          plugin: createOutboundTestPlugin({
            id: "telegram",
            outbound: {
              deliveryMode: "direct",
              sendText: async (params) => {
                await params.onPlatformSendDispatch?.();
                return await sendText(params);
              },
            },
          }),
        },
      ]),
    );
  });

  afterEach(() => {
    resetPluginRuntimeStateForTest();
    setActivePluginRegistry(createEmptyPluginRegistry());
    vi.unstubAllEnvs();
  });

  function echo(overrides: Partial<MsgContext> = {}, cfg: OpenClawConfig = {}) {
    return sendTranscriptEcho({
      cfg,
      ctx: {
        Provider: "telegram",
        AccountId: "account-fixture",
        OriginatingTo: "telegram:-100123:topic:7",
        MessageThreadId: 7,
        MessageSid: "42",
        ...overrides,
      },
      transcript: "identical synthetic transcript",
    });
  }

  it("sends once for concurrent processing and a replay after completion", async () => {
    const started = createDeferred();
    const finish = createDeferred<{ channel: "telegram"; messageId: string }>();
    sendText.mockImplementationOnce(async () => {
      started.resolve();
      return await finish.promise;
    });

    const first = echo({ OriginatingTo: "telegram:group:-100123:topic:7" });
    await Promise.race([
      started.promise,
      first.then(() => {
        throw new Error("echo returned before reaching the fake adapter");
      }),
    ]);
    try {
      await echo();
      expect(sendText).toHaveBeenCalledOnce();
    } finally {
      finish.resolve({ channel: "telegram", messageId: "first-echo" });
      await first;
    }

    await echo({ OriginatingTo: "telegram:-100123" });
    await echo({ OriginatingTo: "telegram:-100123:direct-topic:7" });
    expect(sendText).toHaveBeenCalledOnce();
  });

  it("records the echo once, under the agent that received the voice note", async () => {
    const storePath = path.join(fixtures.tmpDir(), "agents", "{agentId}", "sessions.json");
    const sessionKey = "agent:beta:telegram:account-fixture:direct:123";
    const cfg: OpenClawConfig = {
      session: { store: storePath, dmScope: "per-account-channel-peer" },
      agents: { ownership: "explicit", entries: { alpha: {}, beta: {} } },
      bindings: [
        { agentId: "alpha", match: { channel: "telegram", accountId: "account-fixture" } },
        {
          agentId: "beta",
          match: {
            channel: "telegram",
            accountId: "account-fixture",
            peer: { kind: "direct", id: "123" },
          },
        },
      ],
    };
    const ctx = { OriginatingTo: "telegram:123", MessageThreadId: undefined };
    const agentStore = resolveSessionStorePathCore(storePath, { agentId: "beta" });
    await replaceSessionEntry(
      { agentId: "beta", sessionKey, storePath: agentStore },
      {
        sessionId: "beta-session",
        updatedAt: 1,
        chatType: "direct",
        delivery: {
          kind: "external",
          context: { channel: "telegram", to: "telegram:123", accountId: "account-fixture" },
          route: {
            channel: "telegram",
            accountId: "account-fixture",
            target: { to: "telegram:123" },
          },
          origin: { provider: "telegram", to: "telegram:123", accountId: "account-fixture" },
        },
      },
    );

    await echo({ ...ctx, SessionKey: sessionKey }, cfg);
    await echo({ ...ctx, SessionKey: sessionKey }, cfg);

    const events = await loadTranscriptEvents({
      agentId: "beta",
      sessionId: "beta-session",
      sessionKey,
      storePath: agentStore,
    });
    expect(
      events.filter((event) => JSON.stringify(event).includes("identical synthetic transcript")),
    ).toHaveLength(1);
  });

  it("preserves separate source messages, accounts, and chats with identical transcripts", async () => {
    await echo();
    await echo({ MessageSid: "43" });
    await echo({ AccountId: "second-account" });
    await echo({ OriginatingTo: "telegram:-100456:topic:7" });
    expect(sendText).toHaveBeenCalledTimes(4);
  });
});
