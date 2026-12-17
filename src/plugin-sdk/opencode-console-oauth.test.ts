import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OAuthCredential } from "../agents/auth-profiles/types.js";
import type { ProviderAuthContext } from "../plugins/types.js";
import {
  loginOpencodeConsole,
  refreshOpencodeConsoleCredential,
} from "./opencode-console-oauth.js";

const { guardedFetch, release } = vi.hoisted(() => ({
  guardedFetch: vi.fn(),
  release: vi.fn(async () => {}),
}));
// mock-isolation: every Console request is answered here; the real guarded fetch would reach opencode.ai.
vi.mock("../infra/net/fetch-guard.js", () => ({ fetchWithSsrFGuard: guardedFetch }));

const devicePayload = {
  device_code: "device-secret",
  user_code: "ABCD-EFGH",
  verification_uri: "/console/device",
  verification_uri_complete: "/console/device?user_code=ABCD-EFGH&client_id=openclaw",
  expires_in: 600,
  interval: 1,
};
const tokenPayload = {
  access_token: "access-test",
  refresh_token: "refresh-test",
  expires_in: 3600,
  org_id: "wrk_test",
};
const reply = (payload: unknown, status = 200) =>
  guardedFetch.mockResolvedValueOnce({ response: Response.json(payload, { status }), release });
const request = (index: number) => guardedFetch.mock.calls[index]![0];
const body = (index: number) => JSON.parse(request(index).init.body as string);

function context() {
  const progress = { update: vi.fn(), stop: vi.fn() };
  const unexpected = async () => {
    throw new Error("OpenCode Console sign-in must not ask for text or selection");
  };
  const ctx: ProviderAuthContext = {
    config: {},
    runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
    prompter: {
      intro: vi.fn(async () => {}),
      outro: vi.fn(async () => {}),
      note: vi.fn(async () => {}),
      select: unexpected,
      multiselect: unexpected,
      text: unexpected,
      confirm: unexpected,
      progress: vi.fn(() => progress),
    },
    isRemote: false,
    openUrl: vi.fn(async () => {}),
    oauth: {
      createVpsAwareHandlers: () => {
        throw new Error("OpenCode Console sign-in must use its device grant");
      },
    },
  };
  return { ctx, progress };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-21T04:00:00Z"));
  guardedFetch.mockReset();
  release.mockClear();
});
afterEach(() => vi.useRealTimers());

it.each(["opencode", "opencode-go"] as const)(
  "signs in as OpenClaw's own Console client for %s on Console's own origin, backing off on slow_down",
  async (auditContextPrefix) => {
    reply(devicePayload);
    reply({ error: "authorization_pending" }, 400);
    reply({ error: "slow_down" }, 400);
    reply(tokenPayload);
    const { ctx, progress } = context();

    const result = loginOpencodeConsole(ctx, { auditContextPrefix });
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.openUrl).toHaveBeenCalledWith(
      "https://opencode.ai/console/device?user_code=ABCD-EFGH&client_id=openclaw",
    );
    await vi.advanceTimersByTimeAsync(2_000);
    expect(guardedFetch).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(5_999);
    expect(guardedFetch).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);

    await expect(result).resolves.toEqual({
      access: "access-test",
      refresh: "refresh-test",
      expires: Date.now() + 3_300_000,
    });
    expect(request(0)).toMatchObject({
      url: "https://opencode.ai/console/auth/device/code",
      requireHttps: true,
      policy: { hostnameAllowlist: ["opencode.ai"] },
      auditContext: `${auditContextPrefix}.console-oauth.code`,
    });
    expect(body(0)).toEqual({ client_id: "openclaw", supports_org_scope: true });
    expect(request(3)).toMatchObject({
      url: "https://opencode.ai/console/auth/device/token",
      auditContext: `${auditContextPrefix}.console-oauth.token`,
    });
    expect(body(3)).toEqual({
      client_id: "openclaw",
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: "device-secret",
    });
    expect(progress.stop).toHaveBeenCalledWith("OpenCode Console sign-in complete");
  },
);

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

it.each(["opencode", "opencode-go"] as const)(
  "refreshes %s with the stored refresh token and keeps the rotated one, never the old",
  async (provider) => {
    reply({ ...tokenPayload, refresh_token: "rotated-refresh" });
    const credential: OAuthCredential = {
      type: "oauth",
      provider,
      access: "old-access",
      refresh: "old-refresh",
      expires: 1,
    };

    await expect(
      refreshOpencodeConsoleCredential(credential, { auditContextPrefix: provider }),
    ).resolves.toEqual({
      ...credential,
      access: "access-test",
      refresh: "rotated-refresh",
      expires: Date.now() + 3_300_000,
    });
    expect(request(0)).toMatchObject({
      auditContext: `${provider}.console-oauth.token`,
    });
    expect(body(0)).toEqual({
      client_id: "openclaw",
      grant_type: "refresh_token",
      refresh_token: "old-refresh",
    });
  },
);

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
