import { assert, describe, expect, it, vi } from "vitest";
import {
  DAY_MS,
  NOW,
  useVisitorFixtures,
  visitorFixture,
  visitorGrant,
} from "./visitors.test-support.js";

describe("Visitor replacement settlement", () => {
  useVisitorFixtures();

  it("retains the ended durable grant until replacement settlement succeeds", async () => {
    const original = visitorGrant("settlement@example.com");
    const fixture = visitorFixture({ grants: [original], emails: [original.email] });
    await fixture.service.initialize();
    const authority = fixture.authorize([original.email]);
    assert(authority);
    vi.setSystemTime(NOW + DAY_MS + 1);
    fixture.terminateGrant.mockRejectedValueOnce(new Error("worker unavailable"));

    await expect(fixture.invite({ email: original.email, days: 2 })).rejects.toThrow(
      "worker unavailable",
    );
    expect(fixture.grants.get(original.email)).toEqual(original);
    expect(authority.signal.aborted).toBe(true);
    expect(fixture.authorize([original.email])).toBeUndefined();
    const restarted = visitorFixture({
      grants: [...fixture.grants.values()],
      emails: fixture.emails(),
    });
    await restarted.service.initialize();
    expect(restarted.authorize([original.email])).toBeUndefined();

    await fixture.invite({ email: original.email, days: 2 });
    const replacement = fixture.authorize([original.email]);
    assert(replacement);
    expect(replacement.grantId).not.toBe(original.grantId);
    expect(fixture.grants.get(original.email)?.grantId).toBe(replacement.grantId);
    expect(fixture.terminateGrant).toHaveBeenNthCalledWith(2, original.grantId);
  });

  it.each(["revoke", "sweep"] as const)(
    "keeps failed %s settlement retryable after restart",
    async (mode) => {
      const original = visitorGrant("ended@example.com");
      const fixture = visitorFixture({ grants: [original], emails: [original.email] });
      await fixture.service.initialize();
      if (mode === "sweep") {
        vi.setSystemTime(NOW + DAY_MS + 1);
      }
      fixture.terminateGrant.mockRejectedValueOnce(new Error("worker unavailable"));
      const end = () =>
        mode === "revoke" ? fixture.revoke({ grantId: original.grantId }) : fixture.service.sweep();

      await expect(end()).rejects.toThrow("worker unavailable");
      expect(fixture.grants.get(original.email)?.grantId).toBe(original.grantId);
      expect(fixture.grants.get(original.email)?.expiresAt).toBeLessThanOrEqual(Date.now());
      expect(fixture.authorize([original.email])).toBeUndefined();
      const restarted = visitorFixture({
        grants: [...fixture.grants.values()],
        emails: fixture.emails(),
      });
      await restarted.service.initialize();
      expect(restarted.authorize([original.email])).toBeUndefined();
      await end();
      expect(fixture.grants.has(original.email)).toBe(false);
      expect(fixture.terminateGrant).toHaveBeenNthCalledWith(2, original.grantId);
    },
  );

  it("starts with an unavailable expired grant and leaves cleanup retryable", async () => {
    const ended = visitorGrant("expired@example.com", { expiresAt: NOW - 1 });
    const active = visitorGrant("active@example.com");
    const fixture = visitorFixture({
      grants: [ended, active],
      emails: [ended.email, active.email],
    });
    fixture.terminateGrant.mockRejectedValueOnce(new Error("worker unavailable"));

    await expect(fixture.service.initialize()).resolves.toBeUndefined();
    expect(fixture.authorize([ended.email])).toBeUndefined();
    expect(fixture.authorize([active.email])?.grantId).toBe(active.grantId);
    await expect(fixture.service.sweep()).rejects.toThrow("worker unavailable");
    expect(fixture.grants.get(ended.email)).toEqual(ended);
    await fixture.service.sweep();
    expect(fixture.grants.has(ended.email)).toBe(false);
    expect(fixture.authorize([active.email])?.grantId).toBe(active.grantId);
  });
});
