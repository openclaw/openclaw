import { Routes } from "discord-api-types/v10";
import { describe, expect, it, vi } from "vitest";
import { RequestClient } from "../internal/discord.js";
import { sendTyping } from "./typing.js";

describe("sendTyping", () => {
  function setup(configuredMs?: number) {
    const rest = new RequestClient("test-token");
    const post = vi.spyOn(rest, "post");
    const cfg =
      configuredMs === undefined
        ? undefined
        : { timeouts: { "plugin.discord.typing-start": configuredMs } };
    return { post, send: () => sendTyping({ cfg, rest, channelId: "12345" }) };
  }

  it("uses the direct Discord typing REST endpoint", async () => {
    const { post, send } = setup();
    post.mockResolvedValue(undefined);
    await send();
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(Routes.channelTyping("12345"));
  });

  it.each([
    { configuredMs: undefined, expectedMs: 5_000 },
    { configuredMs: 20, expectedMs: 20 },
    { configuredMs: 7_000, expectedMs: 7_000 },
    { configuredMs: 0, expectedMs: 5_000 },
  ])(
    "times out a stalled typing request after $expectedMs ms (configured: $configuredMs)",
    async ({ configuredMs, expectedMs }) => {
      vi.useFakeTimers();
      try {
        const { post, send } = setup(configuredMs);
        post.mockReturnValue(new Promise(() => {}));
        const onError = vi.fn();
        const pending = send().catch(onError);
        await vi.advanceTimersByTimeAsync(expectedMs - 1);
        expect(onError).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(onError).toHaveBeenCalledWith(
          new Error(`discord typing start timed out after ${expectedMs}ms`),
        );
        await pending;
      } finally {
        vi.useRealTimers();
      }
    },
  );
});
