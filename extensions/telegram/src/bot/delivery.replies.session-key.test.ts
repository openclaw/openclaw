import {
  addTestHook,
  createEmptyPluginRegistry,
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { LocalMediaAccessError } from "openclaw/plugin-sdk/web-media";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { useTelegramHttpFixture } from "../send.telegram-http.test-support.js";
import { deliverReplies, emitTelegramMessageSentHooks } from "./delivery.js";

describe("telegram message hook session key", () => {
  const fixture = useTelegramHttpFixture();
  const sent = vi.fn();

  afterEach(() => {
    resetGlobalHookRunner();
    vi.restoreAllMocks();
  });

  async function observeSessionKeys(
    options: Partial<Parameters<typeof deliverReplies>[0]>,
  ): Promise<Record<"message_sending" | "message_sent", Array<string | undefined>>> {
    const seen = { message_sending: [], message_sent: [] } as Record<
      "message_sending" | "message_sent",
      Array<string | undefined>
    >;
    sent.mockClear();
    const registry = createEmptyPluginRegistry();
    for (const hookName of ["message_sending", "message_sent"] as const) {
      addTestHook({
        registry,
        pluginId: "session-key-proof",
        hookName,
        handler: (_event: unknown, ctx: { sessionKey?: string }) => {
          seen[hookName].push(ctx?.sessionKey);
        },
      });
    }
    addTestHook({ registry, pluginId: "run-proof", hookName: "message_sent", handler: sent });
    initializeGlobalHookRunner(registry);
    await deliverReplies({
      cfg: fixture.cfg,
      bot: fixture.bot,
      runtime: fixture.runtime,
      chatId: "123",
      token: fixture.cfg.channels.telegram.botToken,
      replyToMode: "off",
      textLimit: 4000,
      replies: [{ text: "hello" }],
      ...options,
    });
    await vi.waitFor(() => expect(seen.message_sent).toHaveLength(1));
    if (options.runId) {
      const correlated = expect.objectContaining({ runId: options.runId });
      expect(sent).toHaveBeenCalledWith(correlated, correlated);
    } else {
      const call = sent.mock.calls[0];
      assert.isDefined(call);
      for (const value of call) {
        expect(value).not.toHaveProperty("runId");
      }
    }
    return seen;
  }

  it("forwards the runtime session key to message_sending and message_sent", async () => {
    expect(
      await observeSessionKeys({
        sessionKeyForInternalHooks: "agent:main:telegram:direct:123",
        runId: "run-public",
      }),
    ).toEqual({
      message_sending: ["agent:main:telegram:direct:123"],
      message_sent: ["agent:main:telegram:direct:123"],
    });
  });

  it("reports the accepted text but not the missing attachment on a direct final", async () => {
    await observeSessionKeys({
      runId: "run-fallback",
      replies: [{ text: "Report", mediaUrl: "missing.pdf" }],
      mediaLoader: async () => {
        throw new LocalMediaAccessError("not-found", "missing attachment");
      },
    });
    expect(sent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        success: true,
        messageId: "1",
        outcome: "partial_failed",
        receipt: expect.objectContaining({
          platformMessageIds: ["1"],
          parts: [expect.objectContaining({ platformMessageId: "1" })],
        }),
      }),
      expect.objectContaining({ runId: "run-fallback" }),
    );
  });

  it("reports partial delivery for an accepted reaction and failed media without fallback text", async () => {
    const registry = createEmptyPluginRegistry();
    const observe = vi.fn();
    addTestHook({ registry, pluginId: "reaction", hookName: "message_sent", handler: observe });
    initializeGlobalHookRunner(registry);
    emitTelegramMessageSentHooks({ chatId: "123", content: "", success: true, mediaFailed: true });
    await vi.waitFor(() => expect(observe).toHaveBeenCalledOnce());
    const event = observe.mock.calls[0]?.[0];
    assert.isDefined(event);
    expect(event).toMatchObject({ success: true, outcome: "partial_failed" });
    expect(event).not.toHaveProperty("receipt");
  });

  it("reports an accepted reaction before a media transport error", async () => {
    await expect(
      observeSessionKeys({
        replies: [
          {
            mediaUrl: "report.pdf",
            channelData: { telegram: { reaction: { replyToId: 42, emoji: "👍" } } },
          },
        ],
        mediaLoader: async () => {
          throw new Error("transport interrupted");
        },
      }),
    ).rejects.toThrow("transport interrupted");
    expect(fixture.requests.map(({ method }) => method)).toEqual(["setMessageReaction"]);
    await vi.waitFor(() => expect(sent).toHaveBeenCalledOnce());
    const event = sent.mock.calls[0]?.[0];
    assert.isDefined(event);
    expect(event).toMatchObject({ success: false, outcome: "partial_failed" });
    expect(event).not.toHaveProperty("receipt");
  });

  it("keeps the policy session key out of the hook session key", async () => {
    expect(await observeSessionKeys({ policySessionKey: "agent:main:telegram:group:456" })).toEqual(
      {
        message_sending: [undefined],
        message_sent: [undefined],
      },
    );
  });
});
