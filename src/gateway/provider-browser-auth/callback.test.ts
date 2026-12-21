import fs from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ProviderAuthFailure } from "../../plugins/provider-auth-failure.js";
import {
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../../process/gateway-work-admission.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { captureGatewayAuthPolicy } from "../auth-policy.js";
import { setOpenClawIdClawOriginResolver } from "../openclaw-id/claw-origin.js";
import {
  createProviderBrowserAuthSession,
  handleProviderOAuthCallback,
  PROVIDER_OAUTH_CALLBACK_PATH,
} from "../provider-browser-auth.js";
import { createRequest, createResponse } from "../server-http.test-harness.js";
import { prepareTailscalePublishedOrigin } from "../tailscale-published-origin.js";

let clearOrigin: () => void;
let closeSession: () => void;
function publishOrigin() {
  return prepareTailscalePublishedOrigin({ origin: "https://gateway.example", mode: "serve" });
}
beforeEach(() => {
  resetGatewayWorkAdmission();
  clearOrigin = publishOrigin();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setOpenClawIdClawOriginResolver(undefined);
  closeSession?.();
  clearOrigin();
  resetGatewayWorkAdmission();
  clearRuntimeConfigSnapshot();
});

const authorization = {
  state: "login-state",
  timeoutMs: 60_000,
  buildAuthorizationUrl: (redirectUrl: string) =>
    `https://provider.example/authorize?callback_url=${encodeURIComponent(`${redirectUrl}?state=login-state`)}`,
};

function createSession(params: Parameters<typeof createProviderBrowserAuthSession>[0]) {
  const session = createProviderBrowserAuthSession(params);
  closeSession = session.close;
  return session;
}

async function startLogin(timeoutMs = 60_000, onRefusal?: (failure: ProviderAuthFailure) => void) {
  const opened = createDeferredCore<string>();
  const session = createSession({
    openUrl: async (url) => opened.resolve(url),
    onRefusal,
  });
  const result = session.authorize({ ...authorization, timeoutMs });
  return { session, result, opened: await opened.promise };
}

function callback(query: string, method = "GET") {
  const response = createResponse();
  handleProviderOAuthCallback(
    createRequest({ path: `${PROVIDER_OAUTH_CALLBACK_PATH}?${query}`, method }),
    response.res,
  );
  return response;
}

it("does not consume a pending login for malformed or unrelated responses", async () => {
  const login = await startLogin();
  for (const query of [
    "state=other&code=wrong",
    "state=login-state",
    "state=login-state&state=other&code=wrong",
    "state=login-state&code=one&code=two",
    "state=login-state&code=one&error=denied",
    "state=login-state&code=one&iss=https%3A%2F%2Fprovider.example&iss=https%3A%2F%2Fother.example",
  ]) {
    expect(callback(query).res.statusCode).toBeGreaterThanOrEqual(400);
  }
  expect(callback("state=login-state&code=valid", "POST").res.statusCode).toBe(400);
  const response = callback("state=login-state&code=valid");
  expect(response.res.statusCode).toBe(200);
  expect(response.getBody()).not.toMatch(/valid|login-state/);
  expect(response.setHeader).toHaveBeenCalledWith("Referrer-Policy", "no-referrer");
  await expect(login.result).resolves.toEqual({ code: "valid", state: "login-state" });
  const retained = login.session.authorize;
  login.session.close();
  await expect(retained(authorization)).rejects.toThrow("closed");
});

it("preserves the exact issuer from an accepted browser callback", async () => {
  const login = await startLogin();
  const response = callback(
    "state=login-state&code=valid&iss=https%3A%2F%2Fprovider.example%2Ftenant%2F",
  );
  expect(response.res.statusCode).toBe(200);
  await expect(login.result).resolves.toEqual({
    code: "valid",
    state: "login-state",
    iss: "https://provider.example/tenant/",
  });
});

it("keeps the sign-in open after a provider denial so the user can go back and allow", async () => {
  const refusals: ProviderAuthFailure[] = [];
  const login = await startLogin(60_000, (failure) => refusals.push(failure));
  const response = callback("state=login-state&error=denied&error_description=%3Cscript%3Esecret");
  expect(response.res.statusCode).toBe(400);
  expect(refusals).toMatchObject([{ reason: "consent_denied" }]);
  expect(response.getBody()).toMatch(/Go back to the sign-in page and allow access/);
  expect(response.getBody()).not.toMatch(/script|secret/);
  expect(callback("state=login-state&code=allowed").res.statusCode).toBe(200);
  await expect(login.result).resolves.toEqual({ code: "allowed", state: "login-state" });
});

it.each(["restart", "origin", "timer", "deadline"])("rejects %s callbacks", async (event) => {
  const login = await startLogin(event === "timer" ? 20 : 60_000);
  const rejected =
    event === "restart"
      ? expect(login.result).rejects.toThrow()
      : expect(login.result).rejects.toMatchObject({ reason: "timed_out" });
  if (event === "restart") {
    markGatewayRestartDraining();
  }
  if (event === "origin") {
    clearOrigin = publishOrigin();
  }
  if (event === "deadline") {
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_001);
  }
  if (event === "timer") {
    await rejected;
  }
  expect(callback("state=login-state&code=stale").res.statusCode).toBe(410);
  await rejected;
});

it.each<[string | undefined, string, boolean, boolean]>([
  ["https://gateway.example", "gateway.example", false, true],
  ["https://work.example:8447", "work.example:8447", false, true],
  ["http://localhost:18789", "localhost:18789", true, true],
  ["http://127.0.0.1:18789", "127.0.0.1:18789", true, true],
  ["http://[::1]:18789", "[::1]:18789", true, true],
  [undefined, "", false, false],
  ["http://localhost:3000", "localhost:18789", true, false],
  ["http://localhost:18789", "localhost:18789", false, false],
  ["https://other.example", "gateway.example", false, false],
  ["https://work.example:8447", "work.example:8448", false, false],
  ["https://work.example/path", "work.example", false, false],
  ["http://192.168.1.2:18789", "192.168.1.2:18789", true, false],
  ["file://localhost", "localhost", true, false],
])("checks served browser origin %s", async (origin, requestHost, isLocalClient, allowed) => {
  if (origin !== "https://gateway.example") {
    clearOrigin();
  }
  const browserOrigin = origin ? { origin, requestHost, isLocalClient } : undefined;
  const openUrl = vi.fn();
  const session = createSession({ browserOrigin, openUrl });
  expect(session.available).toBe(allowed);
  if (allowed) {
    await expect(
      session.authorizePrepared({
        timeoutMs: authorization.timeoutMs,
        prepare: (redirectUrl) => ({ result: redirectUrl }),
      }),
    ).resolves.toBe(`${origin}${PROVIDER_OAUTH_CALLBACK_PATH}`);
  } else {
    await expect(session.authorize(authorization)).rejects.toThrow("HTTPS address");
    expect(openUrl).not.toHaveBeenCalled();
  }
});

it("keeps Docker HTTP callbacks local to the publishing host", async () => {
  vi.stubEnv("OPENCLAW_CONTAINER_PUBLISHED_GATEWAY_PORT", "127.0.0.1:29683");
  vi.spyOn(fs, "accessSync").mockReturnValue(undefined);
  vi.spyOn(fs, "readFileSync").mockReturnValue("eth0 00000000 010012AC 0003 0 0 0 00000000");
  const browserOrigin = {
    origin: "http://127.0.0.1:29683",
    requestHost: "127.0.0.1:29683",
    isLocalClient: false,
    directOperatorIp: "172.18.0.1",
  };
  const openUrl = async (url: string) => {
    expect(new URL(url).searchParams.get("callback_url")).toBe(
      `${browserOrigin.origin}${PROVIDER_OAUTH_CALLBACK_PATH}?state=login-state`,
    );
    expect(callback("state=login-state&code=valid").res.statusCode).toBe(200);
  };
  const session = createSession({ browserOrigin, openUrl });
  await expect(session.authorize(authorization)).resolves.toMatchObject({ code: "valid" });
  expect(browserOrigin.isLocalClient).toBe(false);
  session.close();
  const sibling = { ...browserOrigin, directOperatorIp: "172.18.0.3" };
  const denied = createSession({ browserOrigin: sibling, openUrl });
  expect(denied.available).toBe(false);
  denied.close();
  vi.stubEnv("OPENCLAW_CONTAINER_PUBLISHED_GATEWAY_PORT", "29683");
  expect(createSession({ browserOrigin, openUrl }).available).toBe(false);
});

it("requires the initiating browser cookie without consuming another browser's callback", async () => {
  const opened = createDeferredCore<string>();
  const session = createSession({
    openUrl: async (url) => opened.resolve(url),
    browserBinding: { cookieName: "link-browser", cookieValue: "random-browser-proof" },
  });
  const result = session.authorize(authorization);
  await opened.promise;
  for (const cookie of [
    undefined,
    "link-browser=wrong",
    "link-browser=random-browser-proof; link-browser=wrong",
  ]) {
    const response = createResponse();
    handleProviderOAuthCallback(
      createRequest({
        path: PROVIDER_OAUTH_CALLBACK_PATH + "?state=login-state&code=valid",
        method: "GET",
        headers: cookie ? { cookie } : {},
      }),
      response.res,
    );
    expect(response.res.statusCode).toBe(403);
  }
  const response = createResponse();
  handleProviderOAuthCallback(
    createRequest({
      path: PROVIDER_OAUTH_CALLBACK_PATH + "?state=login-state&code=valid",
      method: "GET",
      headers: { cookie: "link-browser=random-browser-proof" },
    }),
    response.res,
  );
  expect(response.res.statusCode).toBe(200);
  await expect(result).resolves.toMatchObject({ code: "valid" });
  expect(callback("state=login-state&code=valid").res.statusCode).toBe(410);
});

const proxyOrigin = "https://control.example.com";
const proxyBrowser = { origin: proxyOrigin, requestHost: "gateway.internal:18789" };
const proxyConfig: OpenClawConfig = {
  gateway: {
    publicOrigin: proxyOrigin,
    trustedProxies: ["127.0.0.1"],
    auth: { mode: "trusted-proxy", trustedProxy: { userHeader: "x-forwarded-user" } },
  },
};
const proxyPrincipal = {
  role: "operator",
  authMethod: "trusted-proxy" as const,
  verifiedIdentity: "operator@example.com",
  browserOrigin: proxyBrowser,
};

it.each([
  [proxyOrigin, undefined],
  [proxyOrigin + ":443", undefined],
  [proxyOrigin + "/", undefined],
  [proxyOrigin, "publicOrigin"],
  [proxyOrigin, "proxy-policy"],
] as const)(
  "binds a trusted-proxy callback to current public-origin authority (%s, %s)",
  async (publicOrigin, change) => {
    const config = { gateway: { ...proxyConfig.gateway, publicOrigin } };
    setRuntimeConfigSnapshot(config);
    const opened = createDeferredCore<string>();
    const session = createSession({
      browserOrigin: proxyBrowser,
      authPolicy: captureGatewayAuthPolicy(config, proxyPrincipal),
      openUrl: async (url) => opened.resolve(url),
    });
    expect(session.available).toBe(true);
    const result = session.authorize(authorization);
    const url = new URL(await opened.promise);
    expect(url.searchParams.get("callback_url")).toBe(
      proxyOrigin + PROVIDER_OAUTH_CALLBACK_PATH + "?state=login-state",
    );
    if (change) {
      setRuntimeConfigSnapshot({
        gateway: {
          ...proxyConfig.gateway,
          ...(change === "publicOrigin"
            ? { publicOrigin: "https://replacement.example" }
            : { trustedProxies: [] }),
          controlUi: { allowedOrigins: [proxyOrigin] },
        },
      });
      const rejected = expect(result).rejects.toThrow("Sign-in timed out.");
      expect(callback("state=login-state&code=stale").res.statusCode).toBe(410);
      await rejected;
    } else {
      expect(callback("state=login-state&code=valid").res.statusCode).toBe(200);
      await expect(result).resolves.toEqual({ code: "valid", state: "login-state" });
    }
  },
);

it.each([
  [undefined, proxyOrigin],
  ["token", proxyOrigin],
  ["trusted-proxy", "https://different.example"],
] as const)(
  "requires trusted-proxy authentication and the exact public origin (%s, %s)",
  async (authMethod, publicOrigin) => {
    const config = {
      gateway: {
        ...proxyConfig.gateway,
        publicOrigin,
        controlUi: { allowedOrigins: [proxyOrigin] },
      },
    };
    setRuntimeConfigSnapshot(config);
    const authPolicy = authMethod
      ? captureGatewayAuthPolicy(config, { ...proxyPrincipal, authMethod })
      : undefined;
    const openUrl = vi.fn();
    const session = createSession({ browserOrigin: proxyBrowser, authPolicy, openUrl });
    expect(session.available).toBe(false);
    await expect(session.authorize(authorization)).rejects.toThrow("HTTPS address");
    expect(openUrl).not.toHaveBeenCalled();
  },
);

const clawOrigin = "https://josh.claw.example";
const tunnelBrowser = {
  origin: clawOrigin,
  requestHost: "127.0.0.1:18789",
  openclawIdTunnel: true,
};

it.each([
  ["tunnel", tunnelBrowser, false, true],
  ["cookie-bound tunnel", tunnelBrowser, true, false],
  ["direct", { ...tunnelBrowser, openclawIdTunnel: false }, false, false],
  ["other tunnel origin", { ...tunnelBrowser, origin: "https://other.claw.example" }, false, false],
] as const)(
  "checks the linked OpenClaw ID claw origin (%s)",
  async (_name, browserOrigin, cookieBound, allowed) => {
    clearOrigin();
    setOpenClawIdClawOriginResolver(() => clawOrigin);
    const opened = createDeferredCore<string>();
    const session = createSession({
      browserOrigin,
      openUrl: async (url) => opened.resolve(url),
      ...(cookieBound
        ? { browserBinding: { cookieName: "link-browser", cookieValue: "browser-proof" } }
        : {}),
    });
    expect(session.available).toBe(allowed);
    const result = session.authorize(authorization);
    if (!allowed) {
      await expect(result).rejects.toMatchObject({ reason: "secure_origin_unavailable" });
      return;
    }
    expect(new URL(await opened.promise).searchParams.get("callback_url")).toBe(
      `${clawOrigin}${PROVIDER_OAUTH_CALLBACK_PATH}?state=login-state`,
    );
    expect(callback("state=login-state&code=valid").res.statusCode).toBe(200);
    await expect(result).resolves.toEqual({ code: "valid", state: "login-state" });
  },
);

it("expires a tunnel sign-in when the claw is unlinked", async () => {
  clearOrigin();
  setOpenClawIdClawOriginResolver(() => clawOrigin);
  const opened = createDeferredCore<string>();
  const session = createSession({
    browserOrigin: tunnelBrowser,
    openUrl: async (url) => opened.resolve(url),
  });
  const result = session.authorize(authorization);
  await opened.promise;
  setOpenClawIdClawOriginResolver(undefined);
  const rejected = expect(result).rejects.toMatchObject({ reason: "timed_out" });
  expect(callback("state=login-state&code=stale").res.statusCode).toBe(410);
  await rejected;
});
