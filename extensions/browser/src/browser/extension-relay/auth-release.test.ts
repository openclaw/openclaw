import { describe, expect, it } from "vitest";
import { resolveRelayAuthRelease } from "../../../scripts/relay-auth-release.mjs";

describe("browser relay release activation", () => {
  const release = {
    phase: "strict",
    extensionVersion: "client-fixture",
    mcporterVersion: "client-fixture",
    clientsAvailableAt: "2026-01-01T00:00:00Z",
    graceReleasedAt: "2026-01-05T00:00:00Z",
  };
  it("keeps unstamped builds in grace and refuses premature enforcement", () => {
    expect(resolveRelayAuthRelease().phase).toBe("grace");
    expect(
      resolveRelayAuthRelease('{"phase":"strict-rehearsal"}', undefined, false, true),
    ).toMatchObject({
      phase: "strict",
      rehearsal: true,
      clientsAvailableAt: null,
    });
    expect(() =>
      resolveRelayAuthRelease('{"phase":"strict-rehearsal"}', undefined, true, true),
    ).toThrow("not a publishable release");
    expect(() => resolveRelayAuthRelease(JSON.stringify(release), "2026-02-03T23:59:59Z")).toThrow(
      "cannot be built before",
    );
    expect(resolveRelayAuthRelease(JSON.stringify(release), "2026-02-04T00:00:00Z")).toMatchObject({
      phase: "strict",
      strictNotBefore: "2026-02-04T00:00:00.000Z",
    });
    expect(() =>
      resolveRelayAuthRelease(JSON.stringify({ ...release, mcporterVersion: undefined })),
    ).toThrow("both published client versions");
  });
});
