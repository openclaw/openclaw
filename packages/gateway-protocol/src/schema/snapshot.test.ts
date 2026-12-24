import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import { SnapshotSchema } from "./snapshot.js";

function snapshotWithPresence() {
  return {
    presence: [{ ts: 1 }],
    health: {},
    stateVersion: { presence: 1, health: 1 },
    uptimeMs: 1,
  };
}

describe("SnapshotSchema", () => {
  it("keeps the running Gateway's exposure optional for older Gateways", () => {
    const snapshot = snapshotWithPresence();
    expect(Value.Check(SnapshotSchema, snapshot)).toBe(true);
    expect(
      Value.Check(SnapshotSchema, { ...snapshot, bindHost: "0.0.0.0", tailscaleMode: "off" }),
    ).toBe(true);
    expect(Value.Check(SnapshotSchema, { ...snapshot, tailscaleMode: "public" })).toBe(false);
  });

  it.each(["accepting"])("accepts public suspension phase %s without lease tokens", (phase) => {
    const snapshot = { ...snapshotWithPresence(), suspension: { phase } };
    expect(Value.Check(SnapshotSchema, snapshot)).toBe(true);
    expect(
      Value.Check(SnapshotSchema, {
        ...snapshot,
        suspension: { phase, suspensionId: "private-token" },
      }),
    ).toBe(false);
  });
});
