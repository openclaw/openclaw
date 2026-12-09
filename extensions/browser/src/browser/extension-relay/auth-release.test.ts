import { describe, expect, it } from "vitest";
import { resolveRelayAuthRelease } from "../../../scripts/relay-auth-release.mjs";
import { effectiveBrowserRelayAuthRelease } from "./auth-release.js";

describe("browser relay release activation", () => {
  const rehearsal = JSON.stringify({
    phase: "rehearsal",
    effectivePhase: "grace",
    clockAt: "2030-01-01T00:00:00.000Z",
    v2ExpiresAt: "2030-01-02T00:00:00.000Z",
  });
  it("keeps unqualified builds strict and rejects date self-attestation", () => {
    expect(resolveRelayAuthRelease()).toEqual({
      phase: "strict",
      minimumAuthVersion: 3,
      v2ExpiresAt: null,
      rehearsal: false,
    });
    expect(effectiveBrowserRelayAuthRelease().minimumAuthVersion).toBe(3);
    expect(() =>
      resolveRelayAuthRelease('{"phase":"grace","clientsAvailableAt":"2020-01-01"}'),
    ).toThrow("qualified release plan");
  });
  it("supports only explicitly nonpublishable clock rehearsals", () => {
    expect(resolveRelayAuthRelease(rehearsal)).toMatchObject({
      minimumAuthVersion: 2,
      rehearsal: true,
      v2ExpiresAt: "2030-01-02T00:00:00.000Z",
    });
    expect(() => resolveRelayAuthRelease(rehearsal, undefined, true)).toThrow("not publishable");
    expect(() =>
      resolveRelayAuthRelease(rehearsal.replace("2030-01-02T00:00:00.000Z", "2030-01-02")),
    ).toThrow("controlled-clock");
  });
});
