import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import type { MsgContext } from "../auto-reply/templating.js";
import {
  evaluateSessionFreshness,
  resolveSessionResetPolicy,
} from "../config/sessions/reset-policy.js";
import {
  loadSessionEntryReadOnly,
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../config/sessions/session-accessor.js";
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

  function echo(overrides: Partial<MsgContext> = {}) {
    return sendTranscriptEcho({
      cfg: {},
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

  it("records a paired echo once without hiding an expired idle window", async () => {
    const storePath = path.join(fixtures.tmpDir(), "agents", "main", "sessions", "sessions.json");
    const sessionKey = "agent:main:main";
    const lastInteractionAt = Date.now() - 72_000;
    await replaceSessionEntry(
      { agentId: "main", sessionKey, storePath },
      {
        sessionId: "expired-session",
        updatedAt: lastInteractionAt,
        sessionStartedAt: lastInteractionAt,
        lastInteractionAt,
        lastActivityAt: lastInteractionAt,
      },
    );

    const sendPairedEcho = () =>
      sendTranscriptEcho({
        cfg: { session: { store: storePath } },
        ctx: {
          Provider: "telegram",
          AccountId: "account-fixture",
          OriginatingTo: "telegram:-100123:topic:7",
          MessageThreadId: 7,
          MessageSid: "42",
        },
        transcript: "identical synthetic transcript",
        preserveIdleDeadline: true,
      });
    await sendPairedEcho();
    await sendPairedEcho();

    expect(sendText).toHaveBeenCalledOnce();
    const entry = loadSessionEntryReadOnly({ sessionKey, storePath });
    expect(entry?.lastInteractionAt).toBe(lastInteractionAt);
    expect(entry?.lastActivityAt).toBeGreaterThan(lastInteractionAt);
    const freshness = evaluateSessionFreshness({
      updatedAt: entry?.updatedAt ?? 0,
      sessionStartedAt: entry?.sessionStartedAt,
      lastInteractionAt: entry?.lastInteractionAt,
      now: Date.now(),
      policy: resolveSessionResetPolicy({
        sessionCfg: { reset: { mode: "idle", idleMinutes: 1 } },
        resetType: "direct",
      }),
    });
    expect(freshness).toMatchObject({ fresh: false, staleReason: "idle" });
    const events = await loadTranscriptEvents({
      agentId: "main",
      sessionKey,
      sessionId: "expired-session",
      storePath,
    });
    expect(JSON.stringify(events).split("identical synthetic transcript")).toHaveLength(2);
  });

  it("preserves separate source messages, accounts, and chats with identical transcripts", async () => {
    await echo();
    await echo({ MessageSid: "43" });
    await echo({ AccountId: "second-account" });
    await echo({ OriginatingTo: "telegram:-100456:topic:7" });
    expect(sendText).toHaveBeenCalledTimes(4);
  });
});
