import { expect, it } from "vitest";
import { customNotice } from "./chat-notice-content.ts";

it.each([
  ["This session wasn’t archived. Ask OpenClaw to try again.", true, "couldn’t archive"],
  ["The scheduled session archive could not be confirmed.", undefined, "couldn’t confirm"],
])("shows the archive outcome from saved history without details: %s", (text, failure, shown) => {
  const notice = customNotice({ customType: "session-archive-failed" }, text, "archive");
  expect(notice.failure).toBe(failure);
  expect(notice.text).toContain(shown);
});
