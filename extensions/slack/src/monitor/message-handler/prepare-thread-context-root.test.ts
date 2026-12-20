import { describe, expect, it } from "vitest";
import {
  hasSlackThreadHistoryMedia,
  isSlackThreadAuthorCurrentBot,
} from "./prepare-thread-context-root.js";

describe("isSlackThreadAuthorCurrentBot", () => {
  const identity = { botUserId: "U_BOT", botId: "B1" };

  it.each([
    ["matches the configured bot user id", identity, { userId: "U_BOT" }, true],
    ["matches the configured bot id", identity, { botId: "B1" }, true],
    ["does not match a different bot id", identity, { botId: "B2" }, false],
    ["does not match a regular user", identity, { userId: "U1" }, false],
    ["returns false when identity has no bot ids", {}, { userId: "U_BOT", botId: "B1" }, false],
  ] as const)("%s", (_name, botIdentity, author, expected) => {
    expect(isSlackThreadAuthorCurrentBot({ identity: botIdentity, author })).toBe(expected);
  });
});

it.each([
  [
    "ordinary root unfurl",
    {
      attachments: [
        { from_url: "https://example.test/", image_url: "https://example.test/preview.png" },
      ],
    },
    true,
    false,
  ],
  ["flagged root unfurl", { attachments: [{ is_msg_unfurl: true }] }, true, false],
  ["root files", { files: [{ id: "F1" }] }, true, true],
  [
    "forwarded root",
    {
      attachments: [
        {
          from_url: "https://example.test/",
          is_share: true,
          image_url: "https://example.test/image.png",
        },
      ],
    },
    true,
    true,
  ],
  [
    "non-unfurl root media",
    { attachments: [{ image_url: "https://example.test/image.png" }] },
    true,
    true,
  ],
  ["other message unfurl", { attachments: [{ from_url: "https://example.test/" }] }, false, true],
] as const)(
  "classifies the history media exception for %s",
  (_name, message, currentBotRoot, expected) => {
    expect(hasSlackThreadHistoryMedia(message, currentBotRoot)).toBe(expected);
  },
);
