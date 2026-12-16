import { expect, it } from "vitest";
import { isMemoryWriteBlocked, resolveMemoryStoreRefusal } from "./memory-write-refusal.js";

const ordinary = { sessionKey: "agent:main:direct:owner" };
const privateSession = { ...ordinary, privateSession: true };

it("blocks auto-capture in a private session", () => {
  expect(isMemoryWriteBlocked(privateSession)).toBe(true);
  expect(isMemoryWriteBlocked(ordinary)).toBe(false);
});

it("refuses memory_store in a private session with a private-session reason", () => {
  expect(resolveMemoryStoreRefusal(privateSession)?.details).toEqual({
    action: "rejected",
    reason: "private_session",
    status: "blocked",
  });
  expect(resolveMemoryStoreRefusal(ordinary)).toBeUndefined();
});
