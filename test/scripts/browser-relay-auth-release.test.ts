import { afterEach, expect, it, vi } from "vitest";
import { resolveRelayAuthRelease } from "../../extensions/browser/scripts/relay-auth-release.mjs";
import { resolveBuildIdentityEnvironment } from "../../scripts/lib/build-identity.mts";
import { TSDOWN_UNIFIED_CACHE_ENV } from "../../scripts/tsdown-build.mts";
import { normalizeBuildTimestamp, resolveBuildInfo } from "../../scripts/write-build-info.ts";
import { importFreshModule } from "../../src/plugin-sdk/test-helpers/import-fresh.js";

afterEach(() => vi.unstubAllEnvs());

const builtAt = "2026-12-10T12:00:00.000Z";
const deadline = "2026-12-24T12:00:00.000Z";
const grace = (v2ExpiresAt = deadline) =>
  JSON.stringify({
    phase: "rehearsal",
    effectivePhase: "grace",
    clockAt: builtAt,
    v2ExpiresAt,
  });

it("binds ordinary relay grace to the canonical package build timestamp", () => {
  const env = resolveBuildIdentityEnvironment({
    commitLabel: "fixture",
    env: {},
    now: () => new Date(builtAt),
    readGitCommit: () => "a".repeat(40),
  });
  const info = resolveBuildInfo({ env });
  expect(info.builtAt).toBe(builtAt);
  expect(resolveRelayAuthRelease(undefined, true, normalizeBuildTimestamp(info.builtAt))).toEqual({
    minimumAuthVersion: 2,
    v2ExpiresAt: deadline,
    phase: "grace",
    rehearsal: false,
  });
  expect(TSDOWN_UNIFIED_CACHE_ENV).toContain("OPENCLAW_BUILD_TIMESTAMP");
});

it("keeps unstamped source strict and rejects invalid canonical build timestamps", () => {
  expect(resolveRelayAuthRelease()).toEqual({
    minimumAuthVersion: 3,
    v2ExpiresAt: null,
    phase: "strict",
    rehearsal: false,
  });
  expect(() => normalizeBuildTimestamp("2026-02-30T00:00:00Z")).toThrow("valid ISO-8601");
});

it("allows only bounded private rehearsals and never accepts them for release builds", () => {
  expect(resolveRelayAuthRelease(grace())).toMatchObject({
    minimumAuthVersion: 2,
    v2ExpiresAt: deadline,
    rehearsal: true,
    clockAt: builtAt,
  });
  expect(
    resolveRelayAuthRelease(
      JSON.stringify({
        phase: "rehearsal",
        effectivePhase: "strict",
        clockAt: deadline,
      }),
    ),
  ).toMatchObject({ minimumAuthVersion: 3, v2ExpiresAt: null, rehearsal: true });
  expect(() => resolveRelayAuthRelease(grace(), true)).toThrow("not publishable");
  for (const invalid of [builtAt, "2026-12-24T12:00:00.001Z", "2026-12-24"]) {
    expect(() => resolveRelayAuthRelease(grace(invalid))).toThrow("controlled-clock");
  }
  expect(() => resolveRelayAuthRelease('{"phase":"grace"}')).toThrow("not publishable");
});

it("stamps the same bounded policy into the executable tsdown configurations", async () => {
  vi.stubEnv("OPENCLAW_BUILD_TIMESTAMP", builtAt);
  vi.stubEnv("OPENCLAW_CONTROL_UI_RELEASE_BUILD", "1");
  const { default: selected } = await importFreshModule<typeof import("../../tsdown.config.ts")>(
    import.meta.url,
    "../../tsdown.config.ts?browser-relay-build-deadline",
  );
  const configs = Array.isArray(selected) ? selected : [selected];
  const values = configs.flatMap((config) =>
    config.define &&
    (config.define.WORKER_DEPLOY_BUILD === "false" || "WORKER_DEPLOY_VERSION" in config.define)
      ? [config.define.BROWSER_RELAY_AUTH_RELEASE]
      : [],
  );
  expect(values.length).toBeGreaterThan(0);
  expect(new Set(values)).toEqual(
    new Set([
      JSON.stringify({
        minimumAuthVersion: 2,
        v2ExpiresAt: deadline,
        phase: "grace",
        rehearsal: false,
      }),
    ]),
  );
});
