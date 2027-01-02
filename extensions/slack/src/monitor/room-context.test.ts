import { expect, it } from "vitest";
import { resolveSlackChannelMetadata } from "./room-context.js";

it("does not include room metadata for direct messages", () => {
  expect(
    resolveSlackChannelMetadata({
      isRoomish: false,
      channelInfo: { topic: "ignore", purpose: "ignore" },
    }),
  ).toBeUndefined();
});
