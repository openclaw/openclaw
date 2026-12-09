import { expect, it } from "vitest";
import { compactEventEnvelope } from "./compact-event-envelope.js";

it("retains run liveness in negotiated compact session messages", () => {
  expect(
    compactEventEnvelope("session.message", {
      sessionKey: "agent:main:main",
      hasActiveRun: true,
      session: { private: "not part of the envelope" },
    }),
  ).toEqual({ sessionKey: "agent:main:main", hasActiveRun: true });
});
