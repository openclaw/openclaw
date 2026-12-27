import { Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProtectedCommandGate } from "./protected-command-gate.js";

const approved = {
  approvalId: "approval",
  requesterId: "person",
  hostId: "gateway",
  executable: "/example/command",
  argv: ["a", "b"],
  cwd: "/example",
};

function setup() {
  const consumeAllowOnce = vi.fn(async () => true);
  const assertCurrent = vi.fn();
  const writes: string[] = [];
  const openApprovedStdin = vi.fn(
    () =>
      new Writable({
        write(chunk: Buffer, _encoding, callback) {
          writes.push(chunk.toString());
          callback();
        },
      }),
  );
  const gate = createProtectedCommandGate({
    approved,
    expiresAtMs: Date.now() + 1_000,
    consumeAllowOnce,
    assertCurrent,
    openApprovedStdin,
  });
  return { gate, consumeAllowOnce, assertCurrent, openApprovedStdin, writes };
}

afterEach(() => vi.restoreAllMocks());

describe("protected command gate", () => {
  it.each([
    { approvalId: "other" },
    { requesterId: "other" },
    { hostId: "other" },
    { executable: "/other/command" },
    { argv: ["a b"] },
    { argv: ["a", "b", ""] },
    { cwd: "/other" },
  ])("rejects a changed binding: %j", async (change) => {
    const h = setup();
    const input = Buffer.from("synthetic");
    expect(await h.gate.submit({ ...approved, ...change }, input)).toBe("denied");
    expect(input.every((byte) => byte === 0)).toBe(true);
    expect(h.consumeAllowOnce).not.toHaveBeenCalled();
    expect(h.openApprovedStdin).not.toHaveBeenCalled();
  });

  it("claims concurrently at most once and waits for consumption before opening stdin", async () => {
    const h = setup();
    let release!: (decision: boolean) => void;
    h.consumeAllowOnce.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const first = h.gate.submit(approved, Buffer.from("synthetic"));
    expect(await h.gate.submit(approved, Buffer.from("duplicate"))).toBe("denied");
    expect(h.openApprovedStdin).not.toHaveBeenCalled();
    release(true);
    expect(await first).toBe("written");
    expect(await h.gate.submit(approved, Buffer.from("replay"))).toBe("denied");
    expect(h.consumeAllowOnce).toHaveBeenCalledTimes(1);
    expect(h.openApprovedStdin).toHaveBeenCalledExactlyOnceWith(approved, {
      assertCurrent: expect.any(Function),
    });
    expect(h.writes.join("")).toBe("synthetic\n");
  });

  it.each(["expired", "expires during consumption", "cancelled", "revoked", "not approved"])(
    "never opens stdin when %s",
    async (scenario) => {
      const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
      const h = setup();
      if (scenario === "expired") {
        now.mockReturnValue(2_000);
      }
      if (scenario === "expires during consumption") {
        h.consumeAllowOnce.mockImplementationOnce(async () => {
          now.mockReturnValue(2_000);
          return true;
        });
      }
      if (scenario === "cancelled") {
        h.consumeAllowOnce.mockImplementationOnce(async () => {
          h.gate.cancel();
          return true;
        });
      }
      if (scenario === "revoked") {
        h.assertCurrent
          .mockImplementationOnce(() => {})
          .mockImplementationOnce(() => {
            throw new Error("revoked");
          });
      }
      if (scenario === "not approved") {
        h.consumeAllowOnce.mockResolvedValueOnce(false);
      }
      expect(await h.gate.submit(approved, Buffer.from("synthetic"))).toBe("denied");
      expect(h.openApprovedStdin).not.toHaveBeenCalled();
    },
  );

  it("destroys stdin without writing after authority expires during startup", async () => {
    const opening = Promise.withResolvers<Writable>();
    const started = Promise.withResolvers<void>();
    const write = vi.fn();
    const stdin = new Writable({ write });
    const assertCurrent = vi.fn();
    const gate = createProtectedCommandGate({
      approved,
      expiresAtMs: Date.now() + 60_000,
      consumeAllowOnce: async () => true,
      assertCurrent,
      openApprovedStdin: () => {
        started.resolve();
        return opening.promise;
      },
    });
    const input = Buffer.from("synthetic");
    const outcome = gate.submit(approved, input);
    await started.promise;
    assertCurrent.mockImplementation(() => {
      throw new Error("revoked during startup");
    });
    opening.resolve(stdin);
    expect(await outcome).toBe("unconfirmed");
    expect(stdin.destroyed).toBe(true);
    expect(write).not.toHaveBeenCalled();
    expect(input.every((byte) => byte === 0)).toBe(true);
  });

  it("rejects malformed input before consuming approval", async () => {
    const h = setup();
    const input = Buffer.from("synthetic\n");
    expect(await h.gate.submit(approved, input)).toBe("invalid");
    expect(input.every((byte) => byte === 0)).toBe(true);
    expect(h.consumeAllowOnce).not.toHaveBeenCalled();
    expect(h.openApprovedStdin).not.toHaveBeenCalled();
  });
});
