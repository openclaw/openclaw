import { expect, it } from "vitest";
import { matchesSequencedLocalEcho } from "./chat-local-echo.ts";

it("accepts a durable native echo without envelope correlation", () => {
  const row = { id: "message", sendId: "local", isImported: false };
  expect(matchesSequencedLocalEcho("local", {}, row)).toBe(true);
  expect(matchesSequencedLocalEcho("local", { runId: "other" }, row)).toBe(false);
  expect(matchesSequencedLocalEcho("local", {}, { ...row, id: null })).toBe(false);
  expect(matchesSequencedLocalEcho("local", {}, { ...row, isImported: true })).toBe(false);
  expect(matchesSequencedLocalEcho("local", {}, { ...row, sendId: "other" })).toBe(false);
});
