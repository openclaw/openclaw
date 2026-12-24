import {
  addTestHook,
  createEmptyPluginRegistry,
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useTelegramHttpFixture } from "../send.telegram-http.test-support.js";
import { deliverReplies } from "./delivery.js";

describe("telegram message hook session key", () => {
  const fixture = useTelegramHttpFixture();

  afterEach(() => {
    resetGlobalHookRunner();
    vi.restoreAllMocks();
  });

  async function observeHooks(options: Partial<Parameters<typeof deliverReplies>[0]>) {
    const seen: Record<"message_sending" | "message_sent", Array<string | undefined>> = {
      message_sending: [],
      message_sent: [],
    };
    const sentRunIds: Array<{ event?: string; context?: string }> = [];
    const registry = createEmptyPluginRegistry();
    for (const hookName of ["message_sending", "message_sent"] as const) {
      addTestHook({
        registry,
        pluginId: "session-key-proof",
        hookName,
        handler: (event: { runId?: string }, ctx: { sessionKey?: string; runId?: string }) => {
          seen[hookName].push(ctx?.sessionKey);
          if (hookName === "message_sent") {
            sentRunIds.push({ event: event.runId, context: ctx.runId });
          }
        },
      });
    }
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
    return { ...seen, sentRunIds };
  }

  it("forwards the runtime session key to both hooks and the producing run to message_sent", async () => {
    expect(
      await observeHooks({
        sessionKeyForInternalHooks: "agent:main:telegram:direct:123",
        runId: "run-1",
      }),
    ).toEqual({
      message_sending: ["agent:main:telegram:direct:123"],
      message_sent: ["agent:main:telegram:direct:123"],
      sentRunIds: [{ event: "run-1", context: "run-1" }],
    });
  });

  it("keeps the policy session key out of the hook session key", async () => {
    expect(await observeHooks({ policySessionKey: "agent:main:telegram:group:456" })).toEqual({
      message_sending: [undefined],
      message_sent: [undefined],
      sentRunIds: [{ event: undefined, context: undefined }],
    });
  });
});
