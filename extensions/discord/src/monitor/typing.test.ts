// Discord tests cover typing plugin behavior.
import { Routes } from "discord-api-types/v10";
import { describe, expect, it, vi } from "vitest";
import { RequestClient } from "../internal/discord.js";
import { sendTyping } from "./typing.js";

describe("sendTyping", () => {
  function setup() {
    const rest = new RequestClient("test-token");
    const post = vi.spyOn(rest, "post");
    return { post, send: () => sendTyping({ rest, channelId: "12345" }) };
  }

  it("uses the direct Discord typing REST endpoint", async () => {
    const { post, send } = setup();
    post.mockResolvedValue(undefined);
    await send();
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(Routes.channelTyping("12345"));
  });

  it("times out when the typing endpoint hangs", async () => {
    vi.useFakeTimers();
    try {
      const { post, send } = setup();
      post.mockReturnValue(new Promise(() => {}));
      const rejection = expect(send()).rejects.toThrow("discord typing start timed out");
      await vi.advanceTimersByTimeAsync(5_000);

      await rejection;
    } finally {
      vi.useRealTimers();
    }
  });
});
