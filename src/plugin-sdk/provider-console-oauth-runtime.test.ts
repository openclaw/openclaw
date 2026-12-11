import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { registerSingleProviderPlugin } from "../test-utils/plugin-registration.js";
import type { ProviderAuthContext } from "./plugin-entry.js";
import type { OAuthCredential } from "./provider-auth.js";
import { createOpencodeConsoleAuth } from "./provider-console-oauth-runtime.js";

const { guardedFetch, release } = vi.hoisted(() => ({
  guardedFetch: vi.fn(),
  release: vi.fn(async () => {}),
}));
// mock-isolation: every Console request is answered here; the real guarded fetch would reach opencode.ai.
vi.mock("./ssrf-runtime.js", () => ({ fetchWithSsrFGuard: guardedFetch }));

const providers = ["opencode", "opencode-go"] as const;
const registeredProviders = await Promise.all(
  providers.map(async (pluginId) => {
    const { default: plugin } = await loadBundledPluginFacade<{
      default: Parameters<typeof registerSingleProviderPlugin>[0];
    }>({ pluginId, artifactBasename: "index.js" });
    return registerSingleProviderPlugin(plugin);
  }),
);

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

it("keeps interleaved provider sign-ins and refresh chains separate", async () => {
  const auth = registeredProviders.map((provider) => {
    const method = provider.auth.find((candidate) => candidate.id === "oauth");
    if (!method || !provider.refreshOAuth) {
      throw new Error("Console sign-in and refresh must be registered");
    }
    return { login: method.run, refresh: provider.refreshOAuth };
  });
  for (const provider of providers) {
    reply({ ...devicePayload, device_code: `${provider}-device` });
  }
  for (const provider of providers) {
    reply({
      ...tokenPayload,
      access_token: `${provider}-access`,
      refresh_token: `${provider}-refresh`,
    });
  }
  const logins = Promise.all(
    auth.map((client) => client.login({ ...context().ctx, credentialOnly: true })),
  );
  await vi.advanceTimersByTimeAsync(1_000);
  const credentials = (await logins).map((result, index) => {
    expect(result.profiles[0]?.profileId).toBe(`${providers[index]}:default`);
    const credential = result.profiles[0]?.credential;
    if (credential?.type !== "oauth") {
      throw new Error("Console sign-in must return an OAuth credential");
    }
    return credential;
  });
  for (const index of [1, 0]) {
    const provider = providers[index]!;
    expect(body(index + 2).device_code).toBe(`${provider}-device`);
    expect(credentials[index]).toMatchObject({
      access: `${provider}-access`,
      refresh: `${provider}-refresh`,
    });
    reply({ ...tokenPayload, refresh_token: `${provider}-rotated` });
    const rotated = await auth[index]!.refresh(credentials[index]!);
    expect(rotated).toMatchObject({ provider, refresh: `${provider}-rotated` });
    expect(body(guardedFetch.mock.calls.length - 1).refresh_token).toBe(`${provider}-refresh`);
    expect(request(guardedFetch.mock.calls.length - 1).auditContext).toBe(
      `${provider}.console-oauth.token`,
    );
    expect(credentials[index]!.refresh).toBe(`${provider}-refresh`);
  }
});

describe.each(["opencode", "opencode-go"] as const)("%s Console sign-in", (providerId) => {
  const auth = createOpencodeConsoleAuth(providerId);

  it("signs in as OpenClaw's own Console client on Console's own origin, backing off on slow_down", async () => {
    reply(devicePayload);
    reply({ error: "authorization_pending" }, 400);
    reply({ error: "slow_down" }, 400);
    reply(tokenPayload);
    const { ctx, progress } = context();

    const result = auth.login(ctx);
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
      auditContext: `${providerId}.console-oauth.code`,
      requireHttps: true,
      policy: { hostnameAllowlist: ["opencode.ai"] },
    });
    expect(body(0)).toEqual({ client_id: "openclaw", supports_org_scope: true });
    expect(request(3).url).toBe("https://opencode.ai/console/auth/device/token");
    expect(body(3)).toEqual({
      client_id: "openclaw",
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: "device-secret",
    });
    expect(progress.stop).toHaveBeenCalledWith("OpenCode Console sign-in complete");
  });

  it("refuses a sign-in link to another site before showing it", async () => {
    reply({ ...devicePayload, verification_uri_complete: "https://evil.example/device" });
    const { ctx } = context();

    await expect(auth.login(ctx)).rejects.toThrow("invalid verification URL");
    expect(ctx.openUrl).not.toHaveBeenCalled();
    expect(ctx.prompter.note).not.toHaveBeenCalled();
  });

  it("stops on a denied sign-in without polling again", async () => {
    reply(devicePayload);
    reply({ error: "access_denied", error_description: "secret-response-value" }, 400);
    const { ctx } = context();

    const rejection = expect(auth.login(ctx)).rejects.toThrow("denied");
    await vi.advanceTimersByTimeAsync(1_000);
    await rejection;
    expect(guardedFetch).toHaveBeenCalledTimes(2);
  });

  it("stops cancelled approval without requesting a token", async () => {
    reply(devicePayload);
    const { ctx, progress } = context();
    const controller = new AbortController();
    const rejection = expect(auth.login({ ...ctx, signal: controller.signal })).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await rejection;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(guardedFetch).toHaveBeenCalledTimes(1);
    expect(progress.stop).toHaveBeenCalledWith("OpenCode Console sign-in stopped");
  });

  it("stops when the device code expires before the next poll", async () => {
    reply({ ...devicePayload, expires_in: 1 });
    const { ctx, progress } = context();
    const rejection = expect(auth.login(ctx)).rejects.toThrow("code expired");
    await vi.advanceTimersByTimeAsync(1_000);
    await rejection;
    expect(guardedFetch).toHaveBeenCalledTimes(1);
    expect(progress.stop).toHaveBeenCalledWith("OpenCode Console sign-in stopped");
  });

  it("refreshes with the stored refresh token and keeps the rotated one, never the old", async () => {
    reply({ ...tokenPayload, refresh_token: "rotated-refresh" });
    const credential: OAuthCredential = {
      type: "oauth",
      provider: providerId,
      access: "old-access",
      refresh: "old-refresh",
      expires: 1,
    };

    await expect(auth.refresh(credential)).resolves.toEqual({
      ...credential,
      access: "access-test",
      refresh: "rotated-refresh",
      expires: Date.now() + 3_300_000,
    });
    expect(body(0)).toEqual({
      client_id: "openclaw",
      grant_type: "refresh_token",
      refresh_token: "old-refresh",
    });
  });

  it("rejects a refresh answer without a rotated refresh token", async () => {
    reply({ access_token: "access-test", expires_in: 3600 });

    await expect(
      auth.refresh({
        type: "oauth",
        provider: providerId,
        access: "a",
        refresh: "old-refresh",
        expires: 1,
      }),
    ).rejects.toThrow("invalid credentials");
  });
});
