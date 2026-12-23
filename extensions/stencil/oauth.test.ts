import type { ProviderAuthContext } from "openclaw/plugin-sdk/plugin-entry";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loginStencilOAuth, refreshStencilOAuthCredential } from "./oauth.js";

const { guardedFetch } = vi.hoisted(() => ({ guardedFetch: vi.fn() }));
vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>()),
  fetchWithSsrFGuard: guardedFetch,
}));

const reply = (payload: unknown, status = 200) =>
  guardedFetch.mockResolvedValueOnce({
    response: Response.json(payload, { status }),
    release: async () => {},
  });
const device = (overrides: Record<string, unknown> = {}) =>
  reply({
    device_code: "device-secret",
    user_code: "ABCD-EFGH",
    verification_uri: "https://auth.stencil.so/device",
    verification_uri_complete: "https://auth.stencil.so/device?user_code=ABCD-EFGH",
    expires_in: 120,
    interval: 1,
    ...overrides,
  });
const formAt = (index: number) =>
  Object.fromEntries(guardedFetch.mock.calls[index]![0].init.body) as Record<string, string>;

function context() {
  const unexpected = async () => {
    throw new Error("omp pass sign-in must not ask for text or selection");
  };
  const deviceCode = vi.fn(async () => {});
  const openUrl = vi.fn(async () => {});
  const ctx: ProviderAuthContext = {
    config: {},
    runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
    prompter: {
      intro: async () => {},
      outro: async () => {},
      note: async () => {},
      select: unexpected,
      multiselect: unexpected,
      text: unexpected,
      confirm: unexpected,
      progress: () => ({ update: vi.fn(), stop: vi.fn() }),
      deviceCode,
    },
    isRemote: true,
    openUrl,
    oauth: {
      createVpsAwareHandlers: () => {
        throw new Error("omp pass sign-in must use its device grant");
      },
    },
  };
  return { ctx, deviceCode, openUrl };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-22T12:00:00Z"));
  guardedFetch.mockReset();
});
afterEach(() => vi.useRealTimers());

it("opens the prefilled approval page, polls, and honors slow_down", async () => {
  device();
  reply({ error: "authorization_pending" }, 400);
  reply({ error: "slow_down" }, 400);
  reply({ access_token: "access", refresh_token: "refresh", expires_in: 3600 });
  reply({ sub: "account-1", preferred_username: "tester" });
  const { ctx, deviceCode, openUrl } = context();
  const result = loginStencilOAuth(ctx);
  await vi.advanceTimersByTimeAsync(7_999);
  expect(guardedFetch).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1);
  await expect(result).resolves.toEqual({
    access: "access",
    refresh: "refresh",
    expires: Date.now() + 3_540_000,
    accountId: "account-1",
    displayName: "tester",
  });
  expect(guardedFetch.mock.calls[4]![0]).toMatchObject({
    url: "https://auth.stencil.so/oauth/userinfo",
    init: { headers: { Authorization: "Bearer access" } },
  });
  expect(openUrl).toHaveBeenCalledWith("https://auth.stencil.so/device?user_code=ABCD-EFGH");
  expect(deviceCode).toHaveBeenCalledWith(expect.objectContaining({ code: "ABCD-EFGH" }));
  expect(formAt(0).scope).toBe("openid profile offline_access inference");
  expect(formAt(1)).toMatchObject({
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    device_code: "device-secret",
  });
});

it.each([
  ["access_denied", "The sign-in code was denied."],
  ["expired_token", "The sign-in code expired before it was approved."],
  ["server_error", "HTTP 400"],
])("stops on %s", async (error, message) => {
  device();
  reply({ error }, 400);
  const rejection = expect(loginStencilOAuth(context().ctx)).rejects.toThrow(message);
  await vi.advanceTimersByTimeAsync(1_000);
  await rejection;
  expect(guardedFetch).toHaveBeenCalledTimes(2);
});

it("survives dropped connections before and after approval", async () => {
  const dropped = () =>
    guardedFetch.mockRejectedValueOnce(
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
      }),
    );
  device();
  dropped();
  reply({ error: "temporarily_unavailable" }, 503);
  reply({ access_token: "access", refresh_token: "refresh", expires_in: 3600 });
  dropped();
  reply({ sub: "account-1" });
  const result = loginStencilOAuth(context().ctx);
  await vi.advanceTimersByTimeAsync(60_000);
  await expect(result).resolves.toMatchObject({ access: "access", accountId: "account-1" });
  // The approved device code is exchanged once; only the account lookup repeats.
  expect(guardedFetch).toHaveBeenCalledTimes(6);
});

it("finishes the account lookup when the code expires right after approval", async () => {
  device({ expires_in: 3 });
  reply({ error: "authorization_pending" }, 400);
  reply({ access_token: "access", refresh_token: "refresh", expires_in: 3600 });
  reply({ error: "temporarily_unavailable" }, 503);
  reply({ sub: "account-1" });
  const result = expect(loginStencilOAuth(context().ctx)).resolves.toMatchObject({
    access: "access",
    accountId: "account-1",
  });
  await vi.advanceTimersByTimeAsync(60_000);
  await result;
});

it("stops a failing account lookup without blaming the approved code", async () => {
  device({ expires_in: 3 });
  reply({ access_token: "access", refresh_token: "refresh", expires_in: 3600 });
  guardedFetch.mockImplementation(async () => ({
    response: Response.json({ error: "temporarily_unavailable" }, { status: 503 }),
    release: async () => {},
  }));
  const rejection = expect(loginStencilOAuth(context().ctx)).rejects.toThrow(
    "could not load your account",
  );
  await vi.advanceTimersByTimeAsync(61_000);
  await rejection;
});

it("rejects a sign-in without the account id that token rotation needs", async () => {
  device();
  reply({ access_token: "access", refresh_token: "refresh", expires_in: 3600 });
  reply({ preferred_username: "tester" });
  const rejection = expect(loginStencilOAuth(context().ctx)).rejects.toThrow("no account id");
  await vi.advanceTimersByTimeAsync(1_000);
  await rejection;
});

it("never opens an approval page outside stencil.so", async () => {
  device({ verification_uri: "https://stencil.so.example.com/device" });
  const { ctx, openUrl } = context();
  await expect(loginStencilOAuth(ctx)).rejects.toThrow("invalid device authorization");
  expect(openUrl).not.toHaveBeenCalled();
});

it.each([undefined, "rotated"])("refreshes with refresh token %s", async (refreshToken) => {
  reply({ access_token: "new-access", refresh_token: refreshToken, expires_in: 3600 });
  await expect(
    refreshStencilOAuthCredential({
      type: "oauth",
      provider: "stencil",
      access: "old-access",
      refresh: "old-refresh",
      expires: 1,
      accountId: "account-1",
    }),
  ).resolves.toMatchObject({
    access: "new-access",
    refresh: refreshToken ?? "old-refresh",
    accountId: "account-1",
  });
  expect(formAt(0)).toMatchObject({ grant_type: "refresh_token", refresh_token: "old-refresh" });
});
