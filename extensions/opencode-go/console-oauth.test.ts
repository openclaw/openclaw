import { afterEach, beforeEach, it, vi } from "vitest";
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

const { expectDeviceLogin, expectTokenRefresh } = createConsoleOAuthFixture(guardedFetch, release);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-21T04:00:00Z"));
  guardedFetch.mockReset();
  release.mockClear();
});
afterEach(() => vi.useRealTimers());

it("signs in as OpenClaw's own Console client on Console's own origin, backing off on slow_down", () =>
  expectDeviceLogin(loginOpencodeConsole));

it("refreshes with the stored refresh token and keeps the rotated one, never the old", () =>
  expectTokenRefresh("opencode-go", refreshOpencodeConsoleCredential));
