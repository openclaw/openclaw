import { expect, it } from "vitest";
import { buildTelegramMessageContextForTest } from "./bot-message-context.test-harness.js";
import { createTelegramLinkCode } from "./link-code.js";

it.each([
  {
    name: "ignores a Start message sent for setup",
    payload: createTelegramLinkCode(),
    kept: false,
  },
  { name: "keeps other Start messages", payload: "campaign", kept: true },
])("$name", async ({ payload, kept }) => {
  const ctx = await buildTelegramMessageContextForTest({
    message: {
      chat: { id: 1234, type: "private", first_name: "Pat" },
      from: { id: 1234, is_bot: false, first_name: "Pat" },
      message_id: 12,
      date: 1_700_000_012,
      text: `/start ${payload}`,
    },
  });
  expect(Boolean(ctx)).toBe(kept);
});
