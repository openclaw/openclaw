import { afterEach, expect, it, vi } from "vitest";
import { resolveAuthLabel } from "./pair-command-auth.js";

afterEach(() => vi.unstubAllEnvs());

it.each(["environment", "mixed"])(
  "labels the Gateway password mode with %s credentials",
  (source) => {
    vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", "fixture-token");
    vi.stubEnv("OPENCLAW_GATEWAY_PASSWORD", source === "environment" ? "fixture-password" : "");
    const auth = source === "mixed" ? { password: "fixture-password" } : {};
    expect(resolveAuthLabel({ gateway: { auth } })).toEqual({ label: "password" });
  },
);

it.each(["token", "password"] as const)("keeps an explicit %s mode", (mode) => {
  vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", "fixture-token");
  vi.stubEnv("OPENCLAW_GATEWAY_PASSWORD", "fixture-password");
  expect(resolveAuthLabel({ gateway: { auth: { mode } } })).toEqual({ label: mode });
});

it("keeps the missing-credentials message", () => {
  vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", "");
  vi.stubEnv("OPENCLAW_GATEWAY_PASSWORD", "");
  expect(resolveAuthLabel({ gateway: { auth: {} } })).toEqual({
    error: "Gateway auth is not configured (no token or password).",
  });
});
