import { expect, it } from "vitest";
import type { GetReplyOptions } from "./get-reply-options.types.js";
import { publicChannelTurn, publicReplyOptions } from "./public-reply-options.js";

it("strips the host-owned scheduledToolPolicy from public reply options", () => {
  const options = {
    replyExpectation: "optional",
    scheduledToolPolicy: { version: 1, mode: "trusted" },
  } as unknown as GetReplyOptions;
  const filtered = publicReplyOptions(options);
  expect(filtered).toBeDefined();
  expect(filtered).not.toHaveProperty("scheduledToolPolicy");
  expect(filtered).not.toHaveProperty("replyExpectation");

  const turn = publicChannelTurn({ replyOptions: options });
  expect(turn.replyOptions).not.toHaveProperty("scheduledToolPolicy");
});
