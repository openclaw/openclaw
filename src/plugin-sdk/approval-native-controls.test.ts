import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { createNativeApprovalControlRegistry } from "./approval-runtime.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("native approval controls", () => {
  it.each([
    { releaseClaimOnLookupExpiry: false, expiry: "lookup", next: "in-flight" },
    { releaseClaimOnLookupExpiry: true, expiry: "lookup", next: "settled" },
    { releaseClaimOnLookupExpiry: false, expiry: "sweep", next: "settled" },
  ] as const)(
    "preserves claim cleanup for $expiry with releaseClaimOnLookupExpiry=$releaseClaimOnLookupExpiry",
    async ({ releaseClaimOnLookupExpiry, expiry, next }) => {
      vi.useFakeTimers();
      vi.setSystemTime(1_000);
      const controls = createNativeApprovalControlRegistry({ releaseClaimOnLookupExpiry });
      const finish = createDeferred();
      controls.register({ token: "rebound", expiresAtMs: 2_000 });
      const pending = controls.settle("rebound", () => finish.promise);
      try {
        vi.setSystemTime(2_000);
        if (expiry === "sweep") {
          controls.pruneExpired(2_000);
        } else {
          expect(controls.get("rebound")).toBeNull();
        }
        controls.register({ token: "rebound", expiresAtMs: 3_000 });
        const result = await controls.settle("rebound", async () => "replacement");
        expect(result.kind).toBe(next);
      } finally {
        finish.resolve();
        await pending;
      }
    },
  );

  it("binds reviewed affirmative actions to the delivered request until settlement or cleanup", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const controls = createNativeApprovalControlRegistry.forReviewedLogin();
    const other = createNativeApprovalControlRegistry.forReviewedLogin();
    const action = {
      type: "approval",
      approvalId: "request",
      approvalKind: "exec",
      decision: "allow-once",
      reviewedOperation: "dynamic-login",
    } as const;
    const view = {
      approvalId: "request",
      approvalKind: "exec",
      expiresAtMs: 2_000,
      actions: [
        { action },
        { action: { ...action, decision: "deny" } },
        { action: { ...action, decision: "allow-always", reviewedOperation: undefined } },
        { action: { ...action, approvalId: "other", decision: "allow-always" } },
      ],
    } as const;
    const bind = (requestId: string) =>
      controls.bindPending(requestId, view, "nonce", "account", "room", "message");
    const key = controls.key("nonce", "account", "room", "message", "allow-once");
    expect(bind("other")).toBeNull();
    expect(controls.get(key)).toBeNull();
    expect(bind("request")).toEqual([key]);
    expect(other.get(key)).toBeNull();
    expect(
      controls.get(controls.key("nonce", "other", "room", "message", "allow-once")),
    ).toBeNull();
    expect(await controls.settle(key, async (entry) => entry.approvalId)).toMatchObject({
      kind: "settled",
      result: "request",
    });
    expect(controls.get(key)).toBeNull();
    controls.unregister(bind("request") ?? []);
    expect(controls.get(key)).toBeNull();
    expect(bind("request")).toEqual([key]);
    vi.setSystemTime(2_000);
    expect(controls.get(key)).toBeNull();
    expect(bind("request")).toEqual([]);
  });

  it("keeps plugin registries independent even when tokens coincide", async () => {
    type Binding = { token: string; expiresAtMs: number; approvalId: string };
    const first = createNativeApprovalControlRegistry<Binding>({
      releaseClaimOnLookupExpiry: true,
    });
    const second = createNativeApprovalControlRegistry<Binding>({
      releaseClaimOnLookupExpiry: false,
    });
    const binding = { token: "same-token", expiresAtMs: Date.now() + 60_000 };
    first.register({ ...binding, approvalId: "first" });
    second.register({ ...binding, approvalId: "second" });

    await expect(
      first.settle(binding.token, async (entry) => entry.approvalId),
    ).resolves.toMatchObject({
      kind: "settled",
      result: "first",
    });
    expect(second.get(binding.token)?.approvalId).toBe("second");
    await expect(
      second.settle(binding.token, async (entry) => entry.approvalId),
    ).resolves.toMatchObject({
      kind: "settled",
      result: "second",
    });
  });
});
