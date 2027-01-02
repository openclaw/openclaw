import { expect, it, vi } from "vitest";
import { markSessionSharingAuthorityUnknown } from "./session-accessor.sqlite-entry-cache-publication-state.js";

const warn = vi.hoisted(() => vi.fn());

vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (name: string) => ({ ...actual.createSubsystemLogger(name), warn }),
  };
});

it("warns once that a session needs a restart, without naming its chat", () => {
  const sessionKey = "agent:main:telegram:direct:123456789";
  markSessionSharingAuthorityUnknown("restart-warning-fixture", sessionKey);
  markSessionSharingAuthorityUnknown("restart-warning-fixture", sessionKey);

  expect(warn).toHaveBeenCalledOnce();
  const message = String(warn.mock.calls[0]?.[0]);
  expect(message).toContain("needs a Gateway restart");
  expect(message).not.toContain("123456789");
});
