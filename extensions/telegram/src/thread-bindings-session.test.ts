import { describe, expect, it } from "vitest";
import { toSessionBindingRecord } from "./thread-bindings-session.js";

describe("toSessionBindingRecord", () => {
  it("reports the binding's own lifetime over a stale copy in stored metadata", () => {
    const binding = toSessionBindingRecord(
      {
        accountId: "default",
        conversationId: "123",
        targetKind: "session",
        targetSessionKey: "agent:main:focus",
        boundAt: 1,
        lastActivityAt: 42,
        idleTimeoutMs: 60_000,
        maxAgeMs: 0,
        metadata: { idleTimeoutMs: 1_000, maxAgeMs: 5_000, lastActivityAt: 7, label: "kept" },
      },
      { idleTimeoutMs: 86_400_000, maxAgeMs: 0 },
    );
    expect(binding.metadata).toMatchObject({
      idleTimeoutMs: 60_000,
      maxAgeMs: 0,
      lastActivityAt: 42,
      label: "kept",
    });
  });
});
