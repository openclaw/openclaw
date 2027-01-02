import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createConsoleOAuthFixture,
  type ConsoleFetch,
} from "../test-support/opencode-console.test-support.js";
import { loginOpencodeConsole, refreshOpencodeConsoleCredential } from "./console-oauth.js";

const { guardedFetch, release } = vi.hoisted(() => ({
  guardedFetch: vi.fn<ConsoleFetch>(),
  release: vi.fn(async () => {}),
}));
// mock-isolation: every Console request is answered here; the real guarded fetch would reach opencode.ai.
vi.mock("openclaw/plugin-sdk/ssrf-runtime", () => ({ fetchWithSsrFGuard: guardedFetch }));

const { devicePayload, context, reply, expectDeviceLogin, expectTokenRefresh } =
  createConsoleOAuthFixture(guardedFetch, release);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-21T04:00:00Z"));
  guardedFetch.mockReset();
  release.mockClear();
});
afterEach(() => vi.useRealTimers());

it("signs in as OpenClaw's own Console client on Console's own origin, backing off on slow_down", () =>
  expectDeviceLogin(loginOpencodeConsole));

it("refuses a sign-in link to another site before showing it", async () => {
  reply({ ...devicePayload, verification_uri_complete: "https://evil.example/device" });
  const { ctx } = context();

  await expect(loginOpencodeConsole(ctx)).rejects.toThrow("invalid verification URL");
  expect(ctx.openUrl).not.toHaveBeenCalled();
  expect(ctx.prompter.note).not.toHaveBeenCalled();
});

it("stops on a denied sign-in without polling again", async () => {
  reply(devicePayload);
  reply({ error: "access_denied", error_description: "secret-response-value" }, 400);
  const { ctx } = context();

  const rejection = expect(loginOpencodeConsole(ctx)).rejects.toThrow("denied");
  await vi.advanceTimersByTimeAsync(1_000);
  await rejection;
  expect(guardedFetch).toHaveBeenCalledTimes(2);
});

it("refreshes with the stored refresh token and keeps the rotated one, never the old", () =>
  expectTokenRefresh("opencode", refreshOpencodeConsoleCredential));

it("rejects a refresh answer without a rotated refresh token", async () => {
  reply({ access_token: "access-test", expires_in: 3600 });

  await expect(
    refreshOpencodeConsoleCredential({
      type: "oauth",
      provider: "opencode",
      access: "a",
      refresh: "old-refresh",
      expires: 1,
    }),
  ).rejects.toThrow("invalid credentials");
});
