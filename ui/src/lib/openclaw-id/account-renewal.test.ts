/* @vitest-environment jsdom */
import { afterEach, expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationGateway } from "../../app/gateway.ts";

const ACCOUNT = "openclaw.openclawId.account";
const jwt = (claims: Record<string, unknown>) => `header.${btoa(JSON.stringify(claims))}.signature`;
const ISSUER = "https://id.example.test/api/auth";
const expired = {
  sub: "acct-1",
  email: "person@example.test",
  name: "Person",
  exp: Math.floor(Date.now() / 1000) - 60,
  idToken: jwt({ iss: ISSUER, n: 1 }),
  refreshToken: "rt-1",
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// One account module per test over isolated storage, and a connected Gateway whose client
// answers `refresh` for the given sign-in route.
async function browser(
  route: "popup" | "device",
  refresh: (params: unknown) => unknown,
  issuerUrl = ISSUER,
) {
  vi.resetModules();
  const entries = new Map<string, string>([[ACCOUNT, JSON.stringify(expired)]]);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key),
  });
  const assign = vi.fn();
  const documentWindow = Object.assign(new EventTarget(), {
    location: { origin: "http://localhost:18790", href: "http://localhost:18790/", assign },
    history: { replaceState: vi.fn() },
    setTimeout,
    clearTimeout,
  });
  vi.stubGlobal("window", documentWindow);
  const request = vi.fn(async (method: string, params: { action?: string }) => {
    if (method === "openclawId.status") {
      return { accountSignIn: route, services: { issuerUrl } };
    }
    if (params.action?.endsWith("_refresh")) {
      return refresh(params);
    }
    return { revoked: true };
  });
  // SAFETY: renewal reads only the snapshot and subscribe; the client only answers request.
  const client = { request } as unknown as GatewayBrowserClient;
  const gateway = {
    snapshot: { phase: "connected", client },
    subscribe: () => () => {},
  } as unknown as ApplicationGateway;
  const account = await import("./account.ts");
  const renewal = await import("./account-renewal.ts");
  return { account, renewal, gateway, client, request, entries, assign };
}

it.each(["popup", "device"] as const)(
  "renews an expired ID token through the %s route and keeps the rotated refresh token",
  async (route) => {
    const renewedToken = jwt({ iss: ISSUER, n: 2 });
    const { account, renewal, gateway, request } = await browser(route, () => ({
      account: { sub: "acct-1", email: "person@example.test", name: "Person", exp: 4_102_444_800 },
      idToken: renewedToken,
      refreshToken: "rt-2",
    }));
    expect(account.openClawIdAccount()).toBeNull();
    const custody = account.guardOpenClawIdAccount(expired);
    const stop = renewal.bindOpenClawIdAccountRenewal(gateway);
    await vi.waitFor(() => expect(account.openClawIdAccount()?.idToken).toBe(renewedToken));
    // Work started before renewal keeps the same account.
    expect(custody).not.toThrow();
    expect(account.openClawIdAccount()?.refreshToken).toBe("rt-2");
    expect(request).toHaveBeenCalledWith(
      route === "popup" ? "openclawId.authority" : "openclawId.account",
      { action: route === "popup" ? "account_refresh" : "device_refresh", refreshToken: "rt-1" },
    );
    stop();
  },
);

it("forgets the account when the issuer ended the sign-in", async () => {
  const { account, renewal, gateway, entries } = await browser("popup", () => {
    throw Object.assign(new Error("signed out"), { details: { code: "signed_out" } });
  });
  const stop = renewal.bindOpenClawIdAccountRenewal(gateway);
  await vi.waitFor(() => expect(entries.has(ACCOUNT)).toBe(false));
  expect(account.renewableOpenClawIdAccount()).toBeNull();
  stop();
});

it("keeps the refresh token for the next connection when the issuer is unreachable", async () => {
  const { renewal, gateway, entries, request } = await browser("popup", () => {
    throw Object.assign(new Error("down"), { details: { code: "issuer_unavailable" } });
  });
  const stop = renewal.bindOpenClawIdAccountRenewal(gateway);
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
  expect(JSON.parse(entries.get(ACCOUNT) ?? "null")).toMatchObject({ refreshToken: "rt-1" });
  stop();
});

it("never sends the refresh token to a Gateway configured for another issuer", async () => {
  const refresh = vi.fn();
  const { renewal, gateway, entries, request } = await browser(
    "popup",
    refresh,
    "https://other-issuer.example.test/api/auth",
  );
  const stop = renewal.bindOpenClawIdAccountRenewal(gateway);
  await vi.waitFor(() => expect(request).toHaveBeenCalledWith("openclawId.status", {}));
  await new Promise((resolve) => {
    setTimeout(resolve, 10);
  });
  expect(refresh).not.toHaveBeenCalled();
  expect(JSON.parse(entries.get(ACCOUNT) ?? "null")).toMatchObject({ refreshToken: "rt-1" });
  stop();
});

it("revokes the refresh token before ending the issuer session at sign-out", async () => {
  const { account, renewal, client, request, assign, entries } = await browser(
    "device",
    () => ({}),
  );
  await account.signOutOfOpenClawId((token) =>
    renewal.revokeOpenClawIdRefreshToken(client, "device", token),
  );
  expect(entries.has(ACCOUNT)).toBe(false);
  expect(request).toHaveBeenCalledWith("openclawId.account", {
    action: "device_revoke",
    refreshToken: "rt-1",
  });
  expect(request.mock.invocationCallOrder[0]).toBeLessThan(assign.mock.invocationCallOrder[0]!);
  expect(new URL(assign.mock.calls[0]![0]).pathname).toBe("/logout");
});
