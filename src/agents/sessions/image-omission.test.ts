import { expect, it } from "vitest";
import { makeAssistantMessageFixture } from "../test-helpers/assistant-message-fixtures.js";
import {
  findUnseenImageMessages,
  measureEntryBytes,
  planImageOmissions,
} from "./image-omission.js";
import type { SessionEntry } from "./session-manager-types.js";

const entry = (id: string, message: unknown) =>
  ({ type: "message", id, parentId: null, timestamp: "", message }) as SessionEntry;
const photo = (id: string) =>
  entry(id, {
    role: "user",
    content: [{ type: "image", data: "A".repeat(100), mimeType: "image/jpeg" }],
    timestamp: 1,
  });

it.each([
  ["a report from the Gateway", "openclaw", "stop", undefined],
  ["a cancelled reply", "anthropic", "aborted", undefined],
  ["a failed request", "anthropic", "error", ["seen", "latest"]],
  ["a reply from the model", "anthropic", "stop", ["seen", "latest"]],
] as const)("lets the latest image go after %s", (_name, provider, stopReason, expected) => {
  const plan = planImageOmissions(
    [
      photo("seen"),
      entry("reply", makeAssistantMessageFixture({ provider: "anthropic", stopReason: "stop" })),
      photo("latest"),
      entry("last", makeAssistantMessageFixture({ provider, stopReason })),
    ],
    new Set(),
    150,
  );
  expect(plan?.map(({ id }) => id)).toEqual(expected);
});

it.each([
  ["a failed request", "error", "kept", ["latest"]],
  ["a cancelled reply", "aborted", "kept", ["latest"]],
  ["a reply that stays in the history", "stop", "last", []],
  ["a failed request, when the image stays", "error", "latest", []],
  ["a failed request, when no message stays", "error", "new checkpoint", ["latest"]],
] as const)(
  "finds removed images without a completed reply after %s",
  (_name, stopReason, firstKept, expected) => {
    const entries = [
      photo("seen"),
      entry("reply", makeAssistantMessageFixture({ provider: "anthropic", stopReason: "stop" })),
      photo("latest"),
      entry("last", makeAssistantMessageFixture({ provider: "anthropic", stopReason })),
      entry("kept", { role: "user", content: "next", timestamp: 2 }),
    ];
    expect(findUnseenImageMessages(entries, firstKept)).toEqual(expected);
  },
);

it("finds the removed images again at a second compaction without a completed reply", () => {
  const failed = makeAssistantMessageFixture({ provider: "anthropic", stopReason: "error" });
  const entries = [
    photo("latest"),
    entry("failed", failed),
    {
      type: "compaction",
      id: "checkpoint",
      parentId: null,
      timestamp: "",
      summary: "",
      firstKeptEntryId: "retry",
      tokensBefore: 1,
    } satisfies SessionEntry,
    entry("retry", { role: "user", content: "again", timestamp: 2 }),
    entry("failed again", failed),
    entry("kept", { role: "user", content: "next", timestamp: 3 }),
  ];
  expect(findUnseenImageMessages(entries, "kept")).toEqual(["latest"]);
});

it.each([
  ["failed", "error", ["removed", "latest"]],
  ["completed", "stop", []],
] as const)(
  "reads images removed by the previous checkpoint after a %s reply",
  (_name, stopReason, expected) => {
    const entries = [
      {
        type: "compaction",
        id: "checkpoint",
        parentId: null,
        timestamp: "",
        summary: "",
        firstKeptEntryId: "checkpoint",
        tokensBefore: 1,
        details: { unseenImageMessages: ["removed"] },
      } satisfies SessionEntry,
      photo("latest"),
      entry("reply", makeAssistantMessageFixture({ provider: "anthropic", stopReason })),
      entry("kept", { role: "user", content: "next", timestamp: 3 }),
    ];
    expect(findUnseenImageMessages(entries, "kept")).toEqual(expected);
  },
);

it.each([
  ["photo", [{ type: "image", data: "A".repeat(100), mimeType: "image/jpeg" }]],
  ["photo saved without its data", [{ type: "image", mimeType: "image/png", omitted: true }]],
  ["plain text among the blocks", ["text", null, { type: "text", text: "ü" }]],
])("measures a stored %s like its serialized entry", (_name, content) => {
  const stored = entry("stored", { role: "toolResult", content, timestamp: 1 });
  expect(measureEntryBytes(stored)).toBe(Buffer.byteLength(JSON.stringify(stored), "utf8"));
});
