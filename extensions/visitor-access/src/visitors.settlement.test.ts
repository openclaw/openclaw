import { assert, describe, expect, it, vi } from "vitest";
import {
  DAY_MS,
  NOW,
  useVisitorFixtures,
  visitorFixture,
  visitorGrant,
} from "./visitors.test-support.js";

describe("Visitor grant termination outcomes", () => {
  useVisitorFixtures();

  it("commits revocation with an unconfirmed Stop and never revives the ended grant", async () => {
    const original = visitorGrant("outcome@example.com");
    assert(original.grantId);
    const fixture = visitorFixture({ grants: [original], emails: [original.email] });
    await fixture.service.initialize();
    const authority = fixture.authorize([original.email]);
    assert(authority);
    await fixture.invite({ email: original.email, days: 3 });
    expect(fixture.authorize([original.email])?.grantId).toBe(original.grantId);
    expect(fixture.terminateGrant).not.toHaveBeenCalled();
    fixture.terminateGrant.mockResolvedValueOnce({
      status: "unconfirmed",
      workerIds: ["worker-A"],
    });

    const result = await fixture.revoke({ grantId: original.grantId });
    expect(result.details).toMatchObject({
      outcome: "revoked",
      stop: { status: "unconfirmed", workerIds: ["worker-A"] },
    });
    expect(result.text).toContain(
      "Background-command termination on worker worker-A is unconfirmed",
    );
    expect(result.text).toContain("use placement Stop or reclaim");
    expect(result.text).toContain("Access remains revoked.");
    expect(authority.signal.aborted).toBe(true);
    expect(fixture.authorize([original.email])).toBeUndefined();
    expect(fixture.grants.has(original.email)).toBe(false);
    const restarted = visitorFixture({
      grants: [...fixture.grants.values()],
      emails: fixture.emails(),
    });
    await restarted.service.initialize();
    expect(restarted.authorize([original.email])).toBeUndefined();
    expect(restarted.terminateGrant).not.toHaveBeenCalled();
    await restarted.invite({ email: original.email, days: 2 });
    const replacement = restarted.authorize([original.email]);
    assert(replacement?.grantId);
    expect(replacement.grantId).not.toBe(original.grantId);
    expect(restarted.resume([original.email], original.grantId)).toBeUndefined();
    expect(restarted.resume([original.email], replacement.grantId)).toBeDefined();
  });

  it.each(["provider", "local expiry", "local deletion"] as const)(
    "does not report success after %s failure",
    async (mode) => {
      const original = visitorGrant("failure@example.com");
      const fixture = visitorFixture({ grants: [original], emails: [original.email] });
      await fixture.service.initialize();
      if (mode === "provider") {
        fixture.cloudflare.failWrites = true;
      }
      if (mode === "local expiry") {
        vi.spyOn(fixture.store, "register").mockRejectedValueOnce(
          new Error("local expiry write failed"),
        );
      }
      if (mode === "local deletion") {
        vi.spyOn(fixture.store, "delete").mockRejectedValueOnce(new Error("local deletion failed"));
      }
      await expect(fixture.revoke({ grantId: original.grantId })).rejects.toThrow();
      expect(fixture.grants.has(original.email)).toBe(true);
      const restarted = visitorFixture({
        grants: [...fixture.grants.values()],
        emails: fixture.emails(),
      });
      await restarted.service.initialize();
      if (mode === "local expiry") {
        expect(restarted.authorize([original.email])).toBeDefined();
      } else {
        expect(restarted.authorize([original.email])).toBeUndefined();
      }
      if (mode === "provider") {
        expect(fixture.emails()).toContain(original.email);
      }
      if (mode === "local deletion") {
        expect(fixture.emails()).not.toContain(original.email);
      }
    },
  );

  it("reconciles an expired grant after restart without retrying process Stop", async () => {
    const ended = visitorGrant("expired@example.com", { expiresAt: NOW - 1 });
    const active = visitorGrant("active@example.com", { expiresAt: NOW + DAY_MS });
    const fixture = visitorFixture({
      grants: [ended, active],
      emails: [ended.email, active.email],
    });
    await fixture.service.initialize();
    expect(fixture.authorize([ended.email])).toBeUndefined();
    fixture.cloudflare.failWrites = true;
    await expect(fixture.service.sweep()).rejects.toThrow();
    expect(fixture.grants.get(ended.email)).toEqual(ended);
    fixture.cloudflare.failWrites = false;
    await fixture.service.sweep();
    expect(fixture.grants.has(ended.email)).toBe(false);
    expect(fixture.authorize([active.email])?.grantId).toBe(active.grantId);
    expect(fixture.terminateGrant).not.toHaveBeenCalled();
  });
});
