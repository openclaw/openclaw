import { expect, it } from "vitest";
import { sendMessageDiscord } from "./send.outbound.js";
import { makeDiscordRest } from "./send.test-harness.js";

it("W1_discord_dm_open_refuses_before_createUserDmChannel", async () => {
  const { rest, postMock } = makeDiscordRest();
  const blocked = new Error("Continuation effect blocked: blocked_by_inherited_unknown");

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

  // First real external effect (POST /users/@me/channels via createUserDmChannel) MUST have 0 calls!
  expect(postMock).toHaveBeenCalledTimes(0);
});
