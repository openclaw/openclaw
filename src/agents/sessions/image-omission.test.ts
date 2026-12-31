import { expect, it } from "vitest";
import { makeAssistantMessageFixture } from "../test-helpers/assistant-message-fixtures.js";
import { planImageOmissions } from "./image-omission.js";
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
  ["a report from the Gateway", "openclaw", undefined],
  ["a reply from the model", "anthropic", ["seen", "latest"]],
])("treats an image as seen after %s", (_name, provider, expected) => {
  const plan = planImageOmissions(
    [
      photo("seen"),
      entry("reply", makeAssistantMessageFixture({ provider: "anthropic", stopReason: "stop" })),
      photo("latest"),
      entry("last", makeAssistantMessageFixture({ provider, stopReason: "stop" })),
    ],
    new Set(),
    150,
  );
  expect(plan?.map(({ id }) => id)).toEqual(expected);
});
