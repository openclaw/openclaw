import { expect, it, vi } from "vitest";
import * as apiUsers from "./internal/api.users.js";
import { sendDiscordComponentMessage } from "./send.components.js";
import { sendMessageDiscord } from "./send.outbound.js";
import { makeDiscordRest } from "./send.test-harness.js";

it("W1_discord_dm_open_refuses_before_createUserDmChannel", async () => {
  const { rest, postMock } = makeDiscordRest();
  const createDmSpy = vi.spyOn(apiUsers, "createUserDmChannel");
  const blocked = new Error("Continuation effect blocked: blocked_by_inherited_unknown");

  try {
    await expect(
      sendMessageDiscord("user:987654321", "replacement dm", {
        rest,
        token: "test-token",
        cfg: { channels: { discord: { token: "test-token" } } } as never,
        onPlatformSendDispatch: () => {
          throw blocked;
        },
      }),
    ).rejects.toThrow(blocked);

    // First real external effect (`createUserDmChannel` -> POST /users/@me/channels) MUST have 0 calls!
    expect(createDmSpy).toHaveBeenCalledTimes(0);
    expect(postMock).toHaveBeenCalledTimes(0);
  } finally {
    createDmSpy.mockRestore();
  }
});

it("C13_item5_discord_components_dm_open_refuses_before_createUserDmChannel", async () => {
  const { rest, postMock } = makeDiscordRest();
  const createDmSpy = vi.spyOn(apiUsers, "createUserDmChannel");
  const blocked = new Error("Continuation effect blocked: blocked_by_inherited_unknown");

  try {
    await expect(
      sendDiscordComponentMessage(
        "user:987654321",
        { text: "component dm" } as never,
        {
          rest,
          token: "test-token",
          cfg: { channels: { discord: { token: "test-token" } } } as never,
          onPlatformSendDispatch: () => {
            throw blocked;
          },
        },
      ),
    ).rejects.toThrow(blocked);

    expect(createDmSpy).toHaveBeenCalledTimes(0);
    expect(postMock).toHaveBeenCalledTimes(0);
  } finally {
    createDmSpy.mockRestore();
  }
});
