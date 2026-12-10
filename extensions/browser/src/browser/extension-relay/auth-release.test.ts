import { expect, it, vi } from "vitest";
import { resolveRelayAuthRelease } from "../../../scripts/relay-auth-release.mjs";
import { effectiveBrowserRelayAuthRelease } from "./auth-release.js";

it("keeps an unqualified source runtime strict", () => {
  expect(effectiveBrowserRelayAuthRelease()).toEqual({
    phase: "strict",
    minimumAuthVersion: 3,
    v2ExpiresAt: null,
    rehearsal: false,
  });
});

it("enforces the build deadline without restarting or extending it", async () => {
  const builtAt = "2026-12-10T12:00:00.000Z";
  const deadline = Date.parse("2026-12-24T12:00:00.000Z");
  vi.stubGlobal("BROWSER_RELAY_AUTH_RELEASE", resolveRelayAuthRelease(undefined, true, builtAt));
  vi.resetModules();
  try {
    const { effectiveBrowserRelayAuthRelease: effective } = await import("./auth-release.js");
    expect(effective(deadline - 1)).toMatchObject({ minimumAuthVersion: 2, phase: "grace" });
    expect(effective(deadline)).toMatchObject({ minimumAuthVersion: 3, phase: "strict" });
    expect(effective(deadline + 1)).toMatchObject({
      minimumAuthVersion: 3,
      v2ExpiresAt: "2026-12-24T12:00:00.000Z",
    });
  } finally {
    vi.unstubAllGlobals();
    vi.resetModules();
  }
});
