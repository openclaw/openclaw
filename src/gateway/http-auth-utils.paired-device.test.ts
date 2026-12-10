import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { ServerResponse } from "node:http";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { getRuntimeConfig } from "../config/io.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { verifyDeviceBootstrapToken } from "../infra/device-bootstrap.js";
import { approveDevicePairing } from "../infra/device-pairing-approval.js";
import { deviceAuthTokenForWire } from "../infra/device-pairing-token-utils.js";
import * as deviceTokens from "../infra/device-pairing-tokens.js";
import { getPairedDevice, requestDevicePairing } from "../infra/device-pairing.js";
import * as tailscale from "../infra/tailscale.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  getActivePluginRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "../plugins/runtime.js";
import { getPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import {
  ensureCanonicalUserProfileForEmail,
  mergeCanonicalUserProfiles,
  setCanonicalUserProfileRole,
} from "../state/user-profile-writes.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  assertAssistantMediaPolicyCurrent,
  createAssistantMediaTicket,
  resolveAssistantMediaPolicy,
  verifyAssistantMediaTicket,
} from "./assistant-media-policy.js";
import { captureGatewayAuthPolicy } from "./auth-policy.js";
import { createGatewayAuthRateLimiter } from "./auth-rate-limit.js";
import { resolveGatewayAuthForConfig } from "./auth-resolve.js";
import { assertGatewayAuthConfigured } from "./auth.js";
import { handleControlUiAssistantMediaRequest } from "./control-ui-assistant-media-http.js";
import { setControlUiPluginAuthCookie } from "./control-ui-plugin-auth-cookie.js";
import { ScopeUpgradeCoordinator } from "./device-scope-upgrade.js";
import {
  authorizeControlUiPluginCookieRequest,
  prepareControlUiPluginCookieRequest,
  resolveControlUiPluginAuthCookieGeneration,
} from "./http-auth-plugin-cookie.js";
import {
  authorizeControlUiReadRequestOrReply,
  checkGatewayHttpRequestAuth,
  resolveSharedSecretHttpOperatorScopes,
} from "./http-auth-utils.js";
import { markGatewayIngressTransport } from "./ingress-attribution.js";
import { authorizeOperatorScopesForMethod } from "./method-scopes.js";
import { handleOpenAiModelsHttpRequest } from "./models-http.js";
import { readStoredClaw, writeStoredClaw } from "./openclaw-id/claw-store.js";
import {
  setDeviceTokenBindingOwner,
  setDeviceTokenBindingsLoading,
} from "./openclaw-id/device-token-binding.js";
import { linkedClaw } from "./openclaw-id/openclaw-id.test-support.js";
import { createOpenClawIdService } from "./openclaw-id/service.js";
import { setOpenClawIdTunnelPrincipalResolver } from "./openclaw-id/tunnel-principal.js";
import { normalizeOperatorScopeList } from "./operator-scopes.js";
import { verifyGatewayDeviceToken } from "./person-device-token.js";
import { createRemoteControlUiIngressTestContext } from "./remote-control-ui.test-support.js";
import {
  AUTH_TOKEN,
  createRequest,
  createResponse,
  sendRequest,
  withGatewayServer,
} from "./server-http.test-harness.js";
import { deviceHandlers } from "./server-methods/devices.js";
import type { GatewayRequestHandlerOptions } from "./server-methods/types.js";
import { createGatewayTestRegistry } from "./server/__tests__/test-utils.js";
import { createGatewayPluginRequestHandler } from "./server/plugins-http.js";
import {
  resolveConnectAuthDecision,
  resolveConnectAuthState,
} from "./server/ws-connection/auth-context.js";
import {
  completeGatewayConnectDeviceTokens,
  createGatewayConnectDeviceTokenPreparation,
} from "./server/ws-connection/connect-device-tokens.js";
import { resolveGatewayConnectProfileAdmission } from "./server/ws-connection/connect-user-profile.js";
import { resolveSharedGatewaySessionGeneration } from "./server/ws-shared-generation.js";
import { makeMockHttpResponse } from "./test-http-response.js";

function profileRequest(token: string, method = "PUT", headers: Record<string, string> = {}) {
  return { path: "/profile", method, authorization: `Bearer ${token}`, headers };
}

async function approveBrowser(scopes: string[], deviceId = "browser", publicKey = "fixture-key") {
  const request = await requestDevicePairing({
    deviceId,
    publicKey,
    role: "operator",
    scopes,
    clientId: "openclaw-control-ui",
    clientMode: "webchat",
  });
  await approveDevicePairing(request.request.requestId, { callerScopes: ["operator.admin"] });
}

async function issuePersonalBrowser(
  cfg: OpenClawConfig,
  user: string,
  profileId: string,
  scopes: string[],
  options: {
    deviceId?: string;
    publicKey?: string;
    deviceScopes?: string[];
    authMethod?: "tailscale" | "trusted-proxy";
    authModeOverride?: "token" | "trusted-proxy";
  } = {},
) {
  const {
    deviceId = "browser",
    publicKey = "fixture-key",
    deviceScopes = scopes,
    authMethod = "tailscale",
  } = options;
  await approveBrowser(deviceScopes, deviceId, publicKey);
  const token = await deviceTokens.ensureDeviceToken({
    deviceId,
    role: "operator",
    scopes,
    person: {
      profileId,
      deviceScopes,
      authPolicy: captureGatewayAuthPolicy(cfg, {
        role: "operator",
        authMethod,
        authModeOverride: options.authModeOverride,
        verifiedIdentity: user,
      }),
    },
  });
  assert(token?.person);
  return token;
}

type BrowserTokenState = Parameters<typeof createGatewayConnectDeviceTokenPreparation>[1] &
  Parameters<typeof completeGatewayConnectDeviceTokens>[0];
async function completeBrowserToken(
  cfg: OpenClawConfig,
  profileId: string,
  user: string,
  scopes: string[],
  finalScopes: string[],
  overrides: Partial<BrowserTokenState> = {},
) {
  const state: BrowserTokenState = {
    role: "operator",
    authMethod: "tailscale",
    authResult: { ok: true, method: "tailscale", user },
    authPolicy: captureGatewayAuthPolicy(cfg, {
      role: "operator",
      authMethod: "tailscale",
      verifiedIdentity: user,
    }),
    device: {
      id: "browser",
      publicKey: "fixture-key",
      signature: "signature",
      signedAt: 1,
      nonce: "nonce",
    },
    isControlUi: true,
    isBrowserOperatorUi: true,
    isWebchat: true,
    trustedProxyAuthOk: false,
    sessionUsesSharedGatewayAuth: false,
    handoffBootstrapProfile: null,
    scopes,
    deviceToken: null,
    bootstrapDeviceTokens: [],
    ...overrides,
  };
  state.prepareDeviceTokens = createGatewayConnectDeviceTokenPreparation(
    {
      configSnapshot: cfg,
      hasBrowserOriginHeader: true,
      handler: { ingressAttribution: { kind: "direct" }, clients: [] },
    },
    state,
    true,
    state.device ? await getPairedDevice(state.device.id) : null,
  );
  await completeGatewayConnectDeviceTokens(
    state,
    { profileId, isCurrent: () => true },
    finalScopes,
  );
  return state;
}

async function authenticateBrowser(
  req: Parameters<typeof resolveConnectAuthState>[0]["req"],
  token: string,
  scopes: string[],
  options: {
    auth?: Parameters<typeof resolveConnectAuthState>[0]["resolvedAuth"];
    field?: "token" | "deviceToken";
    deviceId?: string;
    publicKey?: string;
    trustedProxies?: string[];
  } = {},
) {
  const {
    auth = AUTH_TOKEN,
    field = "deviceToken",
    deviceId = "browser",
    publicKey = "fixture-key",
    trustedProxies = [],
  } = options;
  return resolveConnectAuthDecision({
    state: await resolveConnectAuthState({
      resolvedAuth: auth,
      connectAuth: { [field]: token },
      hasDeviceIdentity: true,
      req,
      trustedProxies,
      allowRealIpFallback: false,
    }),
    hasDeviceIdentity: true,
    deviceId,
    publicKey,
    role: "operator",
    scopes,
    verifyBootstrapToken: verifyDeviceBootstrapToken,
    verifyDeviceToken: verifyGatewayDeviceToken,
  });
}

function readBrowser(
  req: Parameters<typeof authorizeControlUiReadRequestOrReply>[0]["req"],
  cfg: OpenClawConfig,
  auth = AUTH_TOKEN,
  requiredOperatorMethod?: string,
) {
  return authorizeControlUiReadRequestOrReply({
    req,
    res: createResponse(req).res,
    cfg,
    auth,
    trustedProxies: cfg.gateway?.trustedProxies,
    requiredOperatorMethod,
  });
}

function personalCookie(
  cfg: OpenClawConfig,
  generation: string | undefined,
  profileId: string,
  pairedDeviceAccess: Parameters<typeof setControlUiPluginAuthCookie>[2]["pairedDeviceAccess"],
  scopes = ["operator.read"],
) {
  const response = createResponse();
  setControlUiPluginAuthCookie(
    response.res,
    [
      {
        pluginId: "example",
        path: "/plugins/example",
        match: "prefix",
        scopes: normalizeOperatorScopeList(scopes) ?? [],
      },
    ],
    {
      generation: resolveControlUiPluginAuthCookieGeneration(generation, cfg),
      profileId,
      pairedDeviceAccess,
    },
  );
  const cookies = response.setHeader.mock.calls.find(([name]) => name === "Set-Cookie")?.[1];
  const cookie = Array.isArray(cookies) ? cookies[0] : cookies;
  assert(typeof cookie === "string");
  return createRequest({ path: "/plugins/example", headers: { cookie: cookie.split(";", 1)[0]! } });
}

function readPersonalCookie(
  req: ReturnType<typeof personalCookie>,
  generation: string | undefined,
  auth = resolveGatewayAuthForConfig({ config: getRuntimeConfig() }),
) {
  return prepareControlUiPluginCookieRequest(req, {
    requestPath: "/plugins/example",
    auth,
    authGeneration: generation,
    res: createResponse(req).res,
  });
}

async function pairBrowser(scopes: string[], auth = AUTH_TOKEN, controlUi = true) {
  const identity = { deviceId: "browser", role: "operator", scopes };
  const requested = await requestDevicePairing({
    ...identity,
    publicKey: "fixture-key",
    ...(controlUi ? { clientId: "openclaw-control-ui", clientMode: "webchat" } : {}),
  });
  await approveDevicePairing(requested.request.requestId, { callerScopes: scopes });
  const token = await deviceTokens.ensureDeviceToken({
    ...identity,
    issuer: {
      kind: "shared-gateway-auth",
      generation: resolveSharedGatewaySessionGeneration(auth, [])!,
    },
  });
  expect(token).not.toBeNull();
  return token!.token;
}

function expectUnauthorized(response: ReturnType<typeof createResponse>) {
  expect(response.res.statusCode).toBe(401);
  expect(JSON.parse(response.getBody())).toEqual({
    error: { message: "Unauthorized", type: "unauthorized" },
  });
}

it.each(["operator.admin", "operator.read"])(
  "createGatewayHttpServer plugin PUT/POST enforces paired %s scopes and refuses revoked tokens",
  async (scope) => {
    await withOpenClawTestState({ label: "plugin-device-auth" }, async () => {
      const token = await pairBrowser([scope]);
      const registry = createGatewayTestRegistry();
      registry.httpRoutes.push({
        pluginId: "profile",
        source: "fixture",
        path: "/profile",
        match: "exact",
        auth: "gateway",
        gatewayRuntimeScopeSurface: "trusted-operator",
        handler: async (_req, res) => {
          const runtime = getPluginRuntimeGatewayRequestScope();
          const granted = runtime?.client?.connect.scopes ?? [];
          const allowed = authorizeOperatorScopesForMethod("set-heartbeats", granted).allowed;
          res.statusCode = allowed ? 200 : 403;
          res.end(JSON.stringify({ scopes: granted }));
          return true;
        },
      });
      const handlePluginRequest = createGatewayPluginRequestHandler({
        registry,
        log: createSubsystemLogger("test/plugin-device-auth"),
      });
      await withGatewayServer({
        prefix: "plugin-device-auth-",
        resolvedAuth: AUTH_TOKEN,
        overrides: {
          handlePluginRequest,
          shouldEnforcePluginGatewayAuth: (path) => path.pathname === "/profile",
        },
        run: async (server) => {
          const isAdmin = scope === "operator.admin";
          const expectedScopes = isAdmin
            ? ["operator.admin", "operator.read", "operator.write"]
            : ["operator.read"];
          for (const method of ["PUT", "POST"]) {
            const response = await sendRequest(
              server,
              profileRequest(token, method, { "x-openclaw-scopes": "operator.admin" }),
            );
            expect(response.res.statusCode).toBe(isAdmin ? 200 : 403);
            expect(JSON.parse(response.getBody())).toEqual({ scopes: expectedScopes });
          }
          await deviceTokens.revokeDeviceToken({ deviceId: "browser", role: "operator" });
          for (const credential of [token, "wrong-token"]) {
            const rejected = await sendRequest(server, profileRequest(credential));
            expectUnauthorized(rejected);
          }
        },
      });
    });
  },
);

it("keeps a paired device token self-scoped for device.pair.list on plugin routes", async () => {
  await withOpenClawTestState({ label: "plugin-device-self-scope" }, async () => {
    const token = await pairBrowser(["operator.pairing", "operator.read"]);
    const admin = await requestDevicePairing({
      deviceId: "admin-phone",
      role: "operator",
      scopes: ["operator.admin"],
      publicKey: "admin-key",
    });
    await approveDevicePairing(admin.request.requestId, { callerScopes: ["operator.admin"] });
    const registry = createGatewayTestRegistry();
    registry.httpRoutes.push({
      pluginId: "admin",
      source: "fixture",
      path: "/admin",
      match: "exact",
      auth: "gateway",
      gatewayRuntimeScopeSurface: "trusted-operator",
      handler: async (_req, res) => {
        let listed: unknown;
        await deviceHandlers["device.pair.list"]!({
          req: { type: "req", id: "list", method: "device.pair.list", params: {} },
          params: {},
          client: getPluginRuntimeGatewayRequestScope()?.client ?? null,
          respond: (_ok: boolean, payload: unknown) => {
            listed = payload;
          },
          context: {},
          isWebchatConnect: () => false,
        } as unknown as GatewayRequestHandlerOptions);
        res.end(JSON.stringify(listed));
        return true;
      },
    });
    const handlePluginRequest = createGatewayPluginRequestHandler({
      registry,
      log: createSubsystemLogger("test/plugin-device-self-scope"),
    });
    await withGatewayServer({
      prefix: "plugin-device-self-scope-",
      resolvedAuth: AUTH_TOKEN,
      overrides: {
        handlePluginRequest,
        shouldEnforcePluginGatewayAuth: (path) => path.pathname === "/admin",
      },
      run: async (server) => {
        const listedBy = async (credential: string) => {
          const response = await sendRequest(server, {
            path: "/admin",
            method: "POST",
            authorization: `Bearer ${credential}`,
          });
          expect(response.res.statusCode).toBe(200);
          const listed = JSON.parse(response.getBody());
          return listed.paired.map((device: { deviceId: string }) => device.deviceId).toSorted();
        };
        // Same answer as the device's WebSocket session: its own entry only.
        expect(await listedBy(token)).toEqual(["browser"]);
        // The shared secret is not a device and still sees every pairing.
        expect(await listedBy(AUTH_TOKEN.token!)).toEqual(["admin-phone", "browser"]);
      },
    });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  setDeviceTokenBindingOwner(undefined);
  setDeviceTokenBindingsLoading(Promise.resolve());
  setOpenClawIdTunnelPrincipalResolver(undefined);
});

// Status of an ordinary-ingress Control UI read with `token`, or null when authorized.
async function ordinaryReadStatus(token: string): Promise<number | null> {
  const req = createRequest({ path: "/control-ui-config.json", authorization: `Bearer ${token}` });
  const res = new ServerResponse(req);
  try {
    const authorized = await authorizeControlUiReadRequestOrReply({
      req,
      res,
      auth: AUTH_TOKEN,
      cfg: {},
      getRuntimeConfig: () => ({}),
    });
    return authorized ? null : res.statusCode;
  } finally {
    res.destroy();
    req.destroy();
  }
}

it("keeps a saved tunnel-bound token refused on HTTP after a Gateway start with the switch off", async () => {
  await withOpenClawTestState({ label: "openclaw-id-http-restart-off" }, async () => {
    const token = await pairBrowser(["operator.admin"]);
    const claw = await linkedClaw({ read: readStoredClaw, write: writeStoredClaw });
    await claw.authority.bindToken("browser", "operator", claw.w1);
    // A new service over the saved claw record stands for the restarted Gateway.
    const service = createOpenClawIdService({
      getConfig: () => ({ enabled: false }),
      getStateDir: () => "/nonexistent/openclaw-id-test",
      getGatewayServer: () => undefined,
      log: { info: () => {}, warn: () => {} },
    });
    const loaded = service.loadTokenBindings();
    const early = ordinaryReadStatus(token);
    await loaded;
    expect(await early).toBe(401);
    expect(await ordinaryReadStatus(token)).toBe(401);
    await service.stop();
  });
});

it("refuses tunnel-bound HTTP tokens outside the tunnel and token fallback for removed peers", async () => {
  await withOpenClawTestState({ label: "openclaw-id-http-binding" }, async () => {
    const token = await pairBrowser(["operator.admin"]);
    const peerKey = `iroh:${"ac".repeat(32)}`;
    setDeviceTokenBindingOwner({
      lookup: () => peerKey,
      record: async () => {},
      forget: async () => {},
      reportMismatch: () => {},
    });
    setOpenClawIdTunnelPrincipalResolver(async () => undefined);
    for (const tunnel of [false, true]) {
      const req = createRequest({
        path: "/control-ui-config.json",
        authorization: `Bearer ${token}`,
      });
      if (tunnel) {
        markGatewayIngressTransport(req, {
          kind: "openclaw-id-tunnel",
          peerKey,
          clientIp: "fd69:726f:6800::1",
        });
      }
      const res = new ServerResponse(req);
      try {
        expect(
          await authorizeControlUiReadRequestOrReply({
            req,
            res,
            auth: AUTH_TOKEN,
            cfg: {},
            getRuntimeConfig: () => ({}),
          }),
        ).toBeNull();
        expect(res.statusCode).toBe(401);
      } finally {
        res.destroy();
        req.destroy();
      }
    }
  });
});

it("authenticates remote HTTP reads only from the grant and refuses reusable credentials", async () => {
  await withOpenClawTestState({ label: "remote-http-device-ceiling" }, async () => {
    const token = await pairBrowser(["operator.admin"], AUTH_TOKEN, false);
    for (const credential of [token, AUTH_TOKEN.token!, undefined]) {
      const req = createRequest({
        path: "/control-ui-config.json",
        ...(credential ? { authorization: `Bearer ${credential}` } : {}),
        headers: { origin: "https://ui.example.test" },
        host: "ui.example.test",
      });
      markGatewayIngressTransport(req, {
        kind: "remote-forwarded",
        context: createRemoteControlUiIngressTestContext({
          operatorScopeCeiling: ["operator.read"],
          frameAncestors: [],
        }),
      });
      const res = new ServerResponse(req);
      try {
        const result = await authorizeControlUiReadRequestOrReply({
          req,
          res,
          auth: AUTH_TOKEN,
          cfg: {},
          getRuntimeConfig: () => ({}),
        });
        if (credential === undefined) {
          expect(result?.authMethod).toBe("remote-ingress");
          expect(result?.operatorScopes).toEqual(["operator.read"]);
        } else {
          expect(result).toBeNull();
          expect(res.statusCode).toBe(401);
        }
      } finally {
        res.destroy();
        req.destroy();
      }
    }
  });
});

it("retains the original read-only ceiling when config.set is requested", async () => {
  await withOpenClawTestState({ label: "paired-config-ceiling" }, async () => {
    const token = await pairBrowser(["operator.read"]);
    const req = createRequest({
      path: "/__openclaw__/assistant-media",
      authorization: `Bearer ${token}`,
    });
    const res = new ServerResponse(req);
    try {
      const admitted = await authorizeControlUiReadRequestOrReply({
        req,
        res,
        auth: AUTH_TOKEN,
        cfg: {},
        getRuntimeConfig: () => ({}),
        requiredOperatorMethod: "config.set",
      });
      expect(admitted).toBeNull();
      expect(res.statusCode).toBe(403);
    } finally {
      res.destroy();
      req.destroy();
    }
  });
});

it.each(["personal replacement", "tunnel binding"] as const)(
  "retires saved media and plugin bytes after %s",
  async (change) => {
    await withOpenClawTestState({ label: "legacy-saved-access" }, async (state) => {
      const cfg: OpenClawConfig = {
        gateway: { auth: { ...AUTH_TOKEN, allowTailscale: true } },
        agents: { defaults: { workspace: state.workspaceDir } },
      };
      setRuntimeConfigSnapshot(cfg);
      const legacy = await pairBrowser(["operator.read"]);
      const marker = "legacy protected bytes";
      const source = join(state.workspaceDir, "legacy.txt");
      await fs.writeFile(source, marker);
      const media = async (query: Record<string, string>, token?: string) => {
        const req = createRequest({
          path:
            "/__openclaw__/assistant-media?" + new URLSearchParams({ source, ...query }).toString(),
          ...(token ? { authorization: "Bearer " + token } : {}),
        });
        const { res } = makeMockHttpResponse();
        Object.assign(res, { req });
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
        await handleControlUiAssistantMediaRequest(req, res, {
          auth: AUTH_TOKEN,
          cfg,
          config: cfg,
          agentId: "main",
        });
        await finished(res);
        return { status: res.statusCode, body: Buffer.concat(chunks).toString() };
      };
      const metadata = await media({ meta: "1" }, legacy);
      expect(metadata.status).toBe(200);
      const ticket = JSON.parse(metadata.body).mediaTicket as string;
      expect(await media({ mediaTicket: ticket })).toEqual({ status: 200, body: marker });
      const req = createRequest({ path: "/plugins/example", authorization: "Bearer " + legacy });
      const admitted = await readBrowser(req, cfg);
      assert(admitted?.authenticatedUserProfile);
      const generation = resolveSharedGatewaySessionGeneration(AUTH_TOKEN, []);
      const cookieReq = personalCookie(
        cfg,
        generation,
        admitted.authenticatedUserProfile.profileId,
        admitted.pairedDeviceAccess,
      );
      const registry = createGatewayTestRegistry();
      registry.httpRoutes.push({
        pluginId: "example",
        source: "fixture",
        path: "/plugins/example",
        match: "prefix",
        auth: "gateway",
        gatewayRuntimeScopeSurface: "trusted-operator",
        handler: async (_req, res) => {
          res.end(marker);
          return true;
        },
      });
      const handlePluginRequest = createGatewayPluginRequestHandler({
        registry,
        log: createSubsystemLogger("test/legacy-saved-access"),
      });
      await withGatewayServer({
        prefix: "legacy-saved-access-",
        resolvedAuth: AUTH_TOKEN,
        overrides: {
          handlePluginRequest,
          shouldEnforcePluginGatewayAuth: (path) => path.pathname === "/plugins/example",
        },
        run: async (server) => {
          setRuntimeConfigSnapshot(cfg);
          const plugin = (token?: string) =>
            sendRequest(server, {
              path: "/plugins/example",
              ...(token
                ? { authorization: "Bearer " + token }
                : { headers: { cookie: String(cookieReq.headers.cookie) } }),
            });
          expect((await plugin()).getBody()).toBe(marker);
          let currentToken = AUTH_TOKEN.token;
          if (change === "tunnel binding") {
            const claw = await linkedClaw({ read: readStoredClaw, write: writeStoredClaw });
            await claw.authority.bindToken("browser", "operator", claw.w1);
            const service = createOpenClawIdService({
              getConfig: () => ({ enabled: false }),
              getStateDir: () => state.stateDir,
              getGatewayServer: () => undefined,
              log: { info: () => {}, warn: () => {} },
            });
            onTestFinished(() => service.stop());
            await service.loadTokenBindings();
          } else {
            const user = "cutover@example.test";
            const profile = await ensureCanonicalUserProfileForEmail(user);
            const personal = await completeBrowserToken(
              cfg,
              profile.id,
              user,
              ["operator.read"],
              ["operator.read"],
            );
            assert(personal.deviceToken);
            currentToken = personal.deviceToken.token;
          }
          expect((await media({}, legacy)).status).toBe(401);
          const savedMedia = await media({ mediaTicket: ticket });
          expect.soft(savedMedia.status).toBe(404);
          expect.soft(savedMedia.body).not.toContain(marker);
          expect.soft((await plugin()).getBody()).not.toContain(marker);
          expect(await media({}, currentToken)).toEqual({ status: 200, body: marker });
          expect((await plugin(currentToken)).getBody()).toBe(marker);
          expect(await media({}, AUTH_TOKEN.token)).toEqual({ status: 200, body: marker });
          expect((await plugin(AUTH_TOKEN.token)).getBody()).toBe(marker);
        },
      });
    });
  },
);

it("keeps a person's browser grant and saved reads personal and capped", async () => {
  await withOpenClawTestState({ label: "person-device-token" }, async () => {
    const user = "person@example.test";
    const browserOrigin = {
      origin: "https://gateway.example.test",
      requestHost: "gateway.example.test",
      isLocalClient: false,
    };
    const cfg: OpenClawConfig = {
      gateway: {
        auth: {
          mode: "token",
          token: AUTH_TOKEN.token,
          allowTailscale: true,
          identityScopes: { [user]: ["operator.read"] },
        },
        controlUi: { allowedOrigins: [browserOrigin.origin] },
        roles: {
          default: "reader",
          definitions: {
            reader: { sessions: { others: "view" }, agents: "*", scopes: ["operator.read"] },
            denied: { sessions: { others: "invited" }, agents: "*", scopes: [] },
          },
        },
      },
    };
    setRuntimeConfigSnapshot(cfg);
    const profile = await ensureCanonicalUserProfileForEmail(user);
    const identity = { deviceId: "browser", role: "operator", scopes: ["operator.admin"] };
    await approveBrowser(identity.scopes, identity.deviceId, "key");
    const generation = resolveSharedGatewaySessionGeneration(AUTH_TOKEN, [])!;
    const old = await deviceTokens.ensureDeviceToken({
      ...identity,
      issuer: { kind: "shared-gateway-auth", generation },
    });
    assert(old);
    const pairedBefore = await getPairedDevice(identity.deviceId);
    const state = await completeBrowserToken(
      cfg,
      profile.id,
      user,
      identity.scopes,
      ["operator.read"],
      {
        authPolicy: captureGatewayAuthPolicy(cfg, {
          role: "operator",
          authMethod: "tailscale",
          verifiedIdentity: user,
          browserOrigin,
        }),
        device: {
          id: identity.deviceId,
          publicKey: "key",
          signature: "signature",
          signedAt: 1,
          nonce: "nonce",
        },
      },
    );
    const token = state.deviceToken?.token;
    expect(token).toBeTruthy();
    assert(token);
    const { verifyHistoricalPairedDeviceToken } =
      await import("../infra/device-pairing-older-reader.test-support.js");
    expect(
      verifyHistoricalPairedDeviceToken(pairedBefore, {
        ...identity,
        token: old.token,
        requiredSharedGatewaySessionGeneration: generation,
      }),
    ).toMatchObject({ ok: true });
    assert(pairedBefore);
    const unknownIssuer = {
      ...pairedBefore,
      tokens: { operator: { ...old, issuer: { kind: "person-device", generation: "synthetic" } } },
    };
    expect(
      verifyHistoricalPairedDeviceToken(unknownIssuer, { ...identity, token: old.token }),
    ).toMatchObject({ ok: true });
    const stored = (await getPairedDevice(identity.deviceId))?.tokens?.operator;
    assert(stored?.person);
    expect(stored.scopes).toEqual(["operator.read"]);
    expect(stored.person.profileId).toBe(profile.id);
    expect(
      verifyHistoricalPairedDeviceToken(await getPairedDevice(identity.deviceId), {
        ...identity,
        token,
        scopes: ["operator.read"],
      }),
    ).toMatchObject({ ok: false, reason: "token-mismatch" });
    expect(
      await deviceTokens.verifyDeviceToken({
        ...identity,
        token: old.token,
        requiredSharedGatewaySessionGeneration: generation,
      }),
    ).toMatchObject({ ok: false });
    expect(await verifyGatewayDeviceToken({ ...identity, token })).toMatchObject({ ok: false });
    const req = createRequest({
      path: "/__openclaw__/assistant-media?meta=1",
      authorization: `Bearer ${token}`,
    });
    const decision = await authenticateBrowser(req, token, ["operator.read"], { publicKey: "key" });
    expect(decision).toMatchObject({
      authOk: true,
      authMethod: "device-token",
      authResult: { deviceTokenPerson: { profileId: profile.id } },
    });
    const requestAuth = await readBrowser(req, cfg);
    expect(requestAuth).toMatchObject({
      operatorScopes: ["operator.read"],
      authenticatedUserProfile: { profileId: profile.id },
    });
    assert(requestAuth);
    const policy = await resolveAssistantMediaPolicy({ config: cfg, requestAuth });
    assert(policy);
    const { mediaTicket } = createAssistantMediaTicket({
      source: "fixture.png",
      reader: policy.reader,
    });
    policy.release();
    const saved = verifyAssistantMediaTicket(mediaTicket ?? null, "fixture.png", undefined);
    assert(saved);
    const makeCookieRequest = (access: Parameters<typeof personalCookie>[3]) =>
      personalCookie(cfg, generation, profile.id, access);
    const cookieReq = makeCookieRequest(requestAuth.pairedDeviceAccess);
    expect(await readPersonalCookie(cookieReq, generation)).not.toBeNull();
    await setCanonicalUserProfileRole(profile.id, "denied");
    expect(
      await resolveAssistantMediaPolicy({ config: cfg, reader: saved.reader }),
    ).toBeUndefined();
    expect(
      authorizeControlUiPluginCookieRequest(cookieReq, {
        auth: resolveGatewayAuthForConfig({ config: getRuntimeConfig() }),
        requestPath: "/plugins/example",
        authGeneration: generation,
      })?.requestAuth.controlUiPluginGrants.every((grant) => grant.scopes.length === 0),
    ).toBe(true);
    await setCanonicalUserProfileRole(profile.id, "reader");
    const rotated = await deviceTokens.rotateDeviceToken({
      deviceId: identity.deviceId,
      role: "operator",
    });
    assert(rotated.ok);
    expect(
      await resolveAssistantMediaPolicy({ config: cfg, reader: saved.reader }),
    ).toBeUndefined();
    expect(
      authorizeControlUiPluginCookieRequest(cookieReq, {
        auth: resolveGatewayAuthForConfig({ config: getRuntimeConfig() }),
        requestPath: "/plugins/example",
        authGeneration: generation,
      }),
    ).toBeNull();
    expect(
      await verifyGatewayDeviceToken({
        ...identity,
        token: deviceAuthTokenForWire(rotated.entry),
        scopes: ["operator.read"],
      }),
    ).toMatchObject({ ok: true, person: { profileId: profile.id } });
    expect(await deviceTokens.rotateDeviceToken({ ...identity })).toMatchObject({ ok: false });
    const narrow = {
      deviceId: "narrow-browser",
      role: "operator",
      scopes: ["operator.sessions.read"],
    };
    await approveBrowser(narrow.scopes, narrow.deviceId, "narrow-key");
    const identityGrant = await deviceTokens.ensureDeviceToken({
      ...narrow,
      scopes: ["operator.read"],
      person: { ...stored.person, deviceScopes: narrow.scopes },
    });
    assert(identityGrant);
    expect(
      await verifyGatewayDeviceToken({
        ...narrow,
        token: deviceAuthTokenForWire(identityGrant),
        scopes: ["operator.read"],
        requiredSharedGatewaySessionGeneration: generation,
      }),
    ).toMatchObject({ ok: true });
    const narrowReq = createRequest({
      path: "/__openclaw__/assistant-media?meta=1",
      authorization: `Bearer ${deviceAuthTokenForWire(identityGrant)}`,
    });
    const narrowAuth = await readBrowser(narrowReq, cfg);
    assert(narrowAuth?.pairedDeviceAccess);
    const narrowReader = { ...saved.reader, pairedDeviceAccess: narrowAuth.pairedDeviceAccess };
    const narrowPolicy = await resolveAssistantMediaPolicy({ config: cfg, reader: narrowReader });
    assert(narrowPolicy);
    narrowPolicy.release();
    const narrowCookie = makeCookieRequest(narrowAuth.pairedDeviceAccess);
    expect(await readPersonalCookie(narrowCookie, generation)).not.toBeNull();
    setRuntimeConfigSnapshot({
      ...cfg,
      gateway: {
        ...cfg.gateway,
        controlUi: { allowedOrigins: ["https://replacement.example.test"] },
      },
    });
    expect(
      await verifyGatewayDeviceToken({
        ...narrow,
        token: deviceAuthTokenForWire(identityGrant),
        scopes: ["operator.read"],
      }),
    ).toMatchObject({ ok: false, reason: "person-policy-changed" });
    expect(
      await resolveAssistantMediaPolicy({ config: cfg, reader: narrowReader }),
    ).toBeUndefined();
    setRuntimeConfigSnapshot(cfg);
    const memberState = await completeBrowserToken(
      cfg,
      profile.id,
      user,
      identity.scopes,
      ["operator.read"],
      {
        device: state.device,
        authMethod: "trusted-proxy",
        authResult: {
          ok: true,
          method: "trusted-proxy",
          user,
          openclawId: {
            kind: "member",
            peerKey: "iroh:fixture",
            accountId: "member",
            role: "viewer",
          },
        },
      },
    );
    expect(memberState.deviceToken).toBeNull();
    expect(
      await verifyGatewayDeviceToken({
        ...identity,
        token: deviceAuthTokenForWire(rotated.entry),
        scopes: ["operator.read"],
      }),
    ).toMatchObject({ ok: false, reason: "token-revoked" });
    setRuntimeConfigSnapshot({
      ...cfg,
      gateway: { ...cfg.gateway, auth: { ...cfg.gateway?.auth, identityScopes: {} } },
    });
    expect(
      await verifyGatewayDeviceToken({
        ...narrow,
        token: deviceAuthTokenForWire(identityGrant),
        scopes: ["operator.read"],
      }),
    ).toMatchObject({ ok: false, reason: "person-policy-changed" });
    expect(
      await resolveAssistantMediaPolicy({ config: cfg, reader: narrowReader }),
    ).toBeUndefined();
    expect(
      authorizeControlUiPluginCookieRequest(narrowCookie, {
        auth: resolveGatewayAuthForConfig({ config: getRuntimeConfig() }),
        requestPath: "/plugins/example",
        authGeneration: generation,
      }),
    ).toBeNull();
    await closeStateDatabaseForTest();
    const reopened = await getPairedDevice(narrow.deviceId);
    expect(reopened?.tokens?.operator?.person).toEqual(identityGrant.person);
    expect(
      verifyHistoricalPairedDeviceToken(reopened, {
        ...narrow,
        token: deviceAuthTokenForWire(identityGrant),
        scopes: ["operator.read"],
      }),
    ).toMatchObject({ ok: false, reason: "token-mismatch" });
  });
});

it.each(["tailscale", "trusted-proxy"] as const)(
  "keeps ambient %s Control UI reads below a personal browser grant",
  async (method) => {
    await withOpenClawTestState({ label: "ambient-browser-ceiling" }, async (state) => {
      const user = "browser@example.test";
      const allowedOrigin = "https://gateway.example.test";
      const trustedProxies = ["127.0.0.1"];
      const auth =
        method === "tailscale"
          ? { ...AUTH_TOKEN, allowTailscale: true }
          : {
              mode: "trusted-proxy" as const,
              allowTailscale: false,
              trustedProxy: {
                userHeader: "x-forwarded-user",
                allowLoopback: true,
                allowUsers: [user, "private-allowlist@example.test", "other@example.test"],
              },
            };
      const cfg: OpenClawConfig = {
        gateway: { auth, trustedProxies, controlUi: { allowedOrigins: [allowedOrigin] } },
        agents: { defaults: { workspace: state.workspaceDir } },
      };
      setRuntimeConfigSnapshot(cfg);
      let tailscaleLogin = user;
      let whoisFailure = false;
      vi.spyOn(tailscale, "readTailscaleWhoisIdentity").mockImplementation(async () => {
        if (whoisFailure) {
          throw new Error("WhoIs unavailable");
        }
        return { login: tailscaleLogin, name: "Browser Person" };
      });
      const profile = await ensureCanonicalUserProfileForEmail(user);
      const issue = async (deviceId: string, scopes: string[]) =>
        deviceAuthTokenForWire(
          await issuePersonalBrowser(cfg, user, profile.id, scopes, {
            deviceId,
            publicKey: deviceId + "-key",
            authMethod: method,
          }),
        );
      const limited = await issue("limited-browser", ["operator.read"]);
      const admin = await issue("admin-browser", ["operator.admin"]);
      const outside = join(state.root, "outside.png");
      await fs.writeFile(
        outside,
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
          "base64",
        ),
      );
      const request = (
        token?: string,
        declared?: string,
        ambientIdentity: string | null = user,
        origin?: string,
      ) => {
        const req = createRequest({
          path: "/__openclaw__/assistant-media?meta=1&source=" + encodeURIComponent(outside),
          ...(token ? { authorization: "Bearer " + token } : {}),
          headers: {
            "x-forwarded-for": "100.64.0.1",
            "x-forwarded-proto": "https",
            "x-forwarded-host": "gateway.example.test",
            "sec-fetch-site": "same-origin",
            ...(origin === undefined ? {} : { origin }),
            ...(ambientIdentity === null
              ? {}
              : method === "tailscale"
                ? { "tailscale-user-login": ambientIdentity }
                : { "x-forwarded-user": ambientIdentity }),
            ...(declared === undefined ? {} : { "x-openclaw-scopes": declared }),
          },
        });
        if (method === "tailscale") {
          markGatewayIngressTransport(req, { kind: "managed-tailscale", mode: "serve" });
        }
        return req;
      };
      const wsOptions = {
        auth,
        deviceId: "limited-browser",
        publicKey: "limited-browser-key",
        trustedProxies,
      };
      const ws = await authenticateBrowser(request(), limited, ["operator.admin"], wsOptions);
      expect(ws.authOk).toBe(false);
      for (const ambientIdentity of [user, "other@example.test", null]) {
        tailscaleLogin = ambientIdentity ?? user;
        const allowed =
          ambientIdentity === user || (method === "tailscale" && ambientIdentity === null);
        for (const field of ["token", "deviceToken"] as const) {
          const decision = await authenticateBrowser(
            request(undefined, undefined, ambientIdentity),
            limited,
            ["operator.read"],
            { ...wsOptions, field },
          );
          expect.soft(decision.authOk, method + "/" + field + "/" + ambientIdentity).toBe(allowed);
        }
        const req = request(limited, undefined, ambientIdentity);
        const http = await readBrowser(req, cfg, auth, "users.self");
        expect.soft(Boolean(http), method + "/http/" + ambientIdentity).toBe(allowed);
      }
      tailscaleLogin = user;
      if (method === "tailscale") {
        for (const evidence of ["mismatch", "empty", "failure"] as const) {
          tailscaleLogin = evidence === "mismatch" ? "other@example.test" : user;
          whoisFailure = evidence === "failure";
          const req = request(limited, undefined, evidence === "empty" ? "" : user);
          expect
            .soft(Boolean(await readBrowser(req, cfg, auth, "users.self")), evidence)
            .toBe(false);
          for (const field of ["token", "deviceToken"] as const) {
            expect
              .soft(
                (
                  await authenticateBrowser(req, limited, ["operator.read"], {
                    ...wsOptions,
                    field,
                  })
                ).authOk,
                evidence + "/" + field,
              )
              .toBe(false);
          }
        }
        tailscaleLogin = user;
        whoisFailure = false;
      }
      for (const origin of [undefined, allowedOrigin, "https://untrusted.example.test"]) {
        const req = request(admin, undefined, user, origin);
        const allowed = origin !== "https://untrusted.example.test";
        const http = await readBrowser(req, cfg, auth, "config.get");
        expect.soft(Boolean(http), method + "/control-ui-origin/" + origin).toBe(allowed);
        const direct = await checkGatewayHttpRequestAuth({ req, auth, trustedProxies, cfg }, true);
        expect.soft(direct.ok, method + "/api-origin/" + origin).toBe(allowed);
      }
      if (method === "tailscale") {
        const rateLimiter = createGatewayAuthRateLimiter(
          { maxAttempts: 1, lockoutMs: 60_000, pruneIntervalMs: 0 },
          { scheduler: createTestGatewayScheduler() },
        );
        try {
          rateLimiter.recordFailure("100.64.0.1", "shared-secret");
          expect(rateLimiter.check("100.64.0.1", "device-token").allowed).toBe(true);
          for (const origin of ["https://untrusted.example.test", allowedOrigin, undefined]) {
            const req = request(admin, undefined, user, origin);
            const allowed = origin !== "https://untrusted.example.test";
            const read = await authorizeControlUiReadRequestOrReply({
              req,
              res: createResponse(req).res,
              auth,
              trustedProxies,
              cfg,
              rateLimiter,
            });
            expect.soft(Boolean(read), "shared-lockout-origin/" + origin).toBe(allowed);
            expect
              .soft(
                (
                  await checkGatewayHttpRequestAuth(
                    { req, auth, trustedProxies, cfg, rateLimiter },
                    true,
                  )
                ).ok,
              )
              .toBe(allowed);
          }
          expect(rateLimiter.check("100.64.0.1", "shared-secret").allowed).toBe(false);
        } finally {
          rateLimiter.dispose();
        }
      }
      for (const declared of [undefined, "operator.admin"]) {
        const req = request(undefined, declared);
        const response = createResponse(req);
        await handleControlUiAssistantMediaRequest(req, response.res, {
          auth,
          trustedProxies,
          cfg,
          config: cfg,
        });
        expect(response.res.statusCode).toBe(403);
        expect(response.getBody()).not.toContain('"canAllow":true');
        const own = await readBrowser(req, cfg, auth, "users.self");
        expect(own?.operatorScopes).not.toContain("operator.admin");
        expect(own?.authenticatedUserProfile?.profileId).toBe(profile.id);
      }
      for (const [token, canAllow] of [
        [limited, false],
        [admin, true],
      ] as const) {
        const req = request(token, "operator.admin");
        const response = createResponse(req);
        await handleControlUiAssistantMediaRequest(req, response.res, {
          auth,
          trustedProxies,
          cfg,
          config: cfg,
        });
        expect(response.res.statusCode).toBe(200);
        expect(JSON.parse(response.getBody()).canAllow === true).toBe(canAllow);
      }
      for (const declared of ["operator.read", ""]) {
        const req = request(admin, declared);
        const response = createResponse(req);
        const read = await authorizeControlUiReadRequestOrReply({
          req,
          res: response.res,
          auth,
          trustedProxies,
          cfg,
          requiredOperatorMethod: "exec.approvals.get",
        });
        expect.soft(read, method + "/admin-cap/" + declared).toBeNull();
        expect.soft(response.res.statusCode).toBe(403);
        const checked = await checkGatewayHttpRequestAuth({ req, auth, trustedProxies, cfg }, true);
        assert(checked.ok);
        expect.soft(checked.requestAuth.deviceOperatorScopes).toEqual(declared ? [declared] : []);
      }
      const cappedReq = request(admin, "operator.read");
      const capped = await readBrowser(cappedReq, cfg, auth);
      assert(capped);
      const policy = await resolveAssistantMediaPolicy({
        config: cfg,
        agentId: "main",
        requestAuth: capped,
      });
      assert(policy);
      expect(policy.canAllow).toBe(false);
      const inside = join(state.workspaceDir, "capped.png");
      await fs.copyFile(outside, inside);
      const { mediaTicket } = createAssistantMediaTicket({
        source: inside,
        agentId: "main",
        reader: policy.reader,
      });
      policy.release();
      assert(mediaTicket);
      if (method === "trusted-proxy") {
        const decoded = Buffer.from(mediaTicket.split(".")[1]!, "base64url").toString("utf8");
        expect.soft(decoded).not.toContain("private-allowlist@example.test");
      }
      const savedMediaStatus = async () => {
        const req = createRequest({
          path:
            "/__openclaw__/assistant-media?source=" +
            encodeURIComponent(inside) +
            "&mediaTicket=" +
            encodeURIComponent(mediaTicket),
          method: "HEAD",
        });
        const response = createResponse(req);
        await handleControlUiAssistantMediaRequest(req, response.res, {
          auth,
          trustedProxies,
          cfg,
          config: cfg,
          agentId: "main",
        });
        return response.res.statusCode;
      };
      expect.soft(await savedMediaStatus(), method + "/capped-saved-media").toBe(200);
      const generation = resolveSharedGatewaySessionGeneration(auth, trustedProxies);
      const cookieReq = personalCookie(
        cfg,
        generation,
        profile.id,
        capped.pairedDeviceAccess,
        capped.operatorScopes,
      );
      const cookieAuth = await readPersonalCookie(cookieReq, generation);
      for (const ambientIdentity of [user, "other@example.test"]) {
        tailscaleLogin = ambientIdentity;
        const switched = request(undefined, undefined, ambientIdentity);
        switched.url = "/plugins/example";
        switched.headers.cookie = cookieReq.headers.cookie;
        expect
          .soft(
            authorizeControlUiPluginCookieRequest(switched, {
              auth,
              requestPath: "/plugins/example",
              authGeneration: generation,
            }),
            method + "/unprepared-cookie",
          )
          .toBeNull();
        expect
          .soft(
            Boolean(await readPersonalCookie(switched, generation)),
            method + "/cookie/" + ambientIdentity,
          )
          .toBe(ambientIdentity === user);
      }
      if (method === "tailscale") {
        for (const fails of [false, true]) {
          tailscaleLogin = "other@example.test";
          whoisFailure = fails;
          const invalid = request(undefined, undefined, user);
          invalid.url = "/plugins/example";
          invalid.headers.cookie = cookieReq.headers.cookie;
          expect(await readPersonalCookie(invalid, generation)).toBeNull();
        }
        whoisFailure = false;
      }
      tailscaleLogin = user;
      const grants = cookieAuth?.requestAuth.controlUiPluginGrants;
      expect
        .soft(grants, method + "/capped-plugin-cookie")
        .toMatchObject([{ scopes: ["operator.read"] }]);
      expect
        .soft(
          grants?.every(
            (grant) =>
              !authorizeOperatorScopesForMethod("exec.approvals.get", grant.scopes).allowed,
          ),
        )
        .toBe(true);
      await deviceTokens.revokeDeviceToken({ deviceId: "admin-browser", role: "operator" });
      expect(await savedMediaStatus()).toBe(404);
      expect(
        authorizeControlUiPluginCookieRequest(cookieReq, {
          auth,
          requestPath: "/plugins/example",
          authGeneration: generation,
        }),
      ).toBeNull();
      for (const [label, token] of [
        ["limited", limited],
        ["admin", admin],
        ["invalid", "person.invalid"],
      ]) {
        const req = request(token);
        const checked = await checkGatewayHttpRequestAuth({ req, auth, trustedProxies, cfg });
        expect.soft(checked.ok, method + "/legacy-only/" + label).toBe(false);
      }
      await deviceTokens.revokeDeviceToken({ deviceId: "limited-browser", role: "operator" });
      for (const allowDeviceToken of [false, true]) {
        const req = request(limited);
        expect
          .soft(
            (
              await checkGatewayHttpRequestAuth(
                { req, auth, trustedProxies, cfg },
                allowDeviceToken,
              )
            ).ok,
          )
          .toBe(false);
      }
      if (method === "trusted-proxy") {
        const req = request(undefined, "operator.admin");
        const direct = await checkGatewayHttpRequestAuth({ req, auth, trustedProxies, cfg });
        assert(direct.ok);
        expect(resolveSharedSecretHttpOperatorScopes(req, direct.requestAuth)).toContain(
          "operator.admin",
        );
        for (const token of [undefined, "person.invalid"]) {
          const models = request(token);
          models.url = "/v1/models";
          const response = createResponse(models);
          await handleOpenAiModelsHttpRequest(models, response.res, { auth, trustedProxies, cfg });
          expect(response.res.statusCode).toBe(token ? 401 : 200);
        }
      }
    });
  },
);

it.each(["token", "password"] as const)(
  "accepts a configured person-prefixed %s on a device-disabled HTTP route",
  async (mode) => {
    await withOpenClawTestState({ label: "prefixed-owner-secret" }, async () => {
      const secret = "person.synthetic-configured-owner-secret";
      const auth = { mode, [mode]: secret, allowTailscale: false };
      const cfg: OpenClawConfig = { gateway: { auth } };
      setRuntimeConfigSnapshot(cfg);
      const req = createRequest({
        path: "/v1/models",
        authorization: "Bearer " + secret,
        headers: { origin: "https://untrusted.example.test" },
      });
      const response = createResponse(req);
      await handleOpenAiModelsHttpRequest(req, response.res, { auth, cfg });
      expect(response.res.statusCode).toBe(200);
      expect(JSON.parse(response.getBody()).object).toBe("list");
      for (const field of ["token", "password"] as const) {
        const decision = await resolveConnectAuthDecision({
          state: await resolveConnectAuthState({
            resolvedAuth: auth,
            connectAuth: { [field]: secret, deviceToken: "person.invalid" },
            hasDeviceIdentity: false,
            req,
            trustedProxies: [],
            allowRealIpFallback: false,
          }),
          hasDeviceIdentity: false,
          role: "operator",
          scopes: ["operator.admin"],
          verifyBootstrapToken: verifyDeviceBootstrapToken,
          verifyDeviceToken: verifyGatewayDeviceToken,
        });
        expect(decision).toMatchObject({ authOk: true, authMethod: mode });
      }
    });
  },
);

it("uses the running Gateway auth override for personal plugin cookies", async () => {
  await withOpenClawTestState({ label: "plugin-cookie-auth-override" }, async () => {
    const user = "override@example.test";
    const cfg: OpenClawConfig = {
      gateway: {
        auth: {
          mode: "password",
          password: "synthetic-configured-password",
          trustedProxy: {
            userHeader: "x-forwarded-user",
            allowLoopback: true,
            allowUsers: [user],
          },
        },
        trustedProxies: ["127.0.0.1"],
      },
    };
    const auth = resolveGatewayAuthForConfig({
      config: cfg,
      authOverride: { mode: "trusted-proxy" },
      env: {},
    });
    expect(() => assertGatewayAuthConfigured(auth, cfg.gateway?.auth)).not.toThrow();
    setRuntimeConfigSnapshot(cfg);
    const profile = await ensureCanonicalUserProfileForEmail(user);
    const grant = await issuePersonalBrowser(cfg, user, profile.id, ["operator.read"], {
      authMethod: "trusted-proxy",
      authModeOverride: "trusted-proxy",
    });
    const headers = {
      "x-forwarded-for": "192.0.2.10",
      "x-forwarded-proto": "https",
      "x-forwarded-host": "gateway.example.test",
      "x-forwarded-user": user,
    };
    const registry = createGatewayTestRegistry();
    registry.controlUiDescriptors.push({
      pluginId: "example",
      source: "fixture",
      descriptor: {
        id: "panel",
        surface: "tab",
        label: "Panel",
        path: "/plugins/example",
        requiredScopes: ["operator.read"],
      },
    });
    registry.httpRoutes.push({
      pluginId: "example",
      source: "fixture",
      path: "/plugins/example",
      match: "prefix",
      auth: "gateway",
      gatewayRuntimeScopeSurface: "trusted-operator",
      handler: async (req, res) => {
        const scopes = getPluginRuntimeGatewayRequestScope()?.client?.connect.scopes ?? [];
        if (req.url?.endsWith("/admin")) {
          const allowed = authorizeOperatorScopesForMethod("exec.approvals.get", scopes).allowed;
          res.statusCode = allowed ? 200 : 403;
          res.end(allowed ? "synthetic admin protected bytes" : "Forbidden");
        } else {
          res.end(JSON.stringify(scopes));
        }
        return true;
      },
    });
    const previousRegistry = getActivePluginRegistry();
    setActivePluginRegistry(registry);
    onTestFinished(() => {
      if (previousRegistry) {
        setActivePluginRegistry(previousRegistry);
      } else {
        resetPluginRuntimeStateForTest();
      }
    });
    const req = createRequest({
      path: "/control-ui-config.json",
      authorization: "Bearer " + deviceAuthTokenForWire(grant),
      headers,
    });
    const issued = createResponse(req);
    const admitted = await authorizeControlUiReadRequestOrReply({
      req,
      res: issued.res,
      cfg,
      auth,
      trustedProxies: cfg.gateway?.trustedProxies,
      onPluginFrameGrants: () => {},
    });
    assert(admitted?.pairedDeviceAccess);
    const cookies = issued.setHeader.mock.calls.find(([name]) => name === "Set-Cookie")?.[1];
    const serialized = Array.isArray(cookies) ? cookies[0] : cookies;
    assert(typeof serialized === "string");
    const cookie = serialized.split(";", 1)[0]!;
    await withGatewayServer({
      prefix: "plugin-cookie-auth-override-",
      resolvedAuth: auth,
      overrides: {
        getRuntimeConfig: () => cfg,
        handlePluginRequest: createGatewayPluginRequestHandler({
          registry,
          log: createSubsystemLogger("test/plugin-cookie-auth-override"),
        }),
        shouldEnforcePluginGatewayAuth: (path) => path.pathname.startsWith("/plugins/example"),
      },
      run: async (server) => {
        setRuntimeConfigSnapshot(cfg);
        const bearer = await sendRequest(server, {
          path: "/plugins/example",
          authorization: "Bearer " + deviceAuthTokenForWire(grant),
          headers,
        });
        expect(JSON.parse(bearer.getBody())).toEqual(["operator.read"]);
        const saved = await sendRequest(server, {
          path: "/plugins/example",
          headers: { ...headers, cookie },
        });
        expect(JSON.parse(saved.getBody())).toEqual(["operator.read"]);
        const admin = (requestHeaders: Record<string, string>) =>
          sendRequest(server, { path: "/plugins/example/admin", headers: requestHeaders });
        expect((await admin({ ...headers, cookie })).res.statusCode).toBe(403);
        expect((await admin({})).res.statusCode).toBe(401);
        expect(
          (await admin({ ...headers, "x-forwarded-user": "other@example.test" })).res.statusCode,
        ).toBe(401);
        expect((await admin(headers)).getBody()).toBe("synthetic admin protected bytes");
      },
    });
  });
});

it("replaces a personal browser grant only after owner-approved scope upgrade", async () => {
  await withOpenClawTestState({ label: "personal-browser-upgrade" }, async () => {
    const user = "upgrade@example.test";
    const cfg: OpenClawConfig = {
      gateway: {
        auth: { ...AUTH_TOKEN, allowTailscale: true },
        roles: {
          default: "reader",
          definitions: {
            reader: { sessions: { others: "view" }, agents: "*", scopes: ["operator.read"] },
            admin: { sessions: { others: "view" }, agents: "*", scopes: ["operator.admin"] },
          },
        },
      },
    };
    setRuntimeConfigSnapshot(cfg);
    const profile = await ensureCanonicalUserProfileForEmail(user);
    const old = await issuePersonalBrowser(cfg, user, profile.id, ["operator.read"]);
    expect(
      await deviceTokens.rotateDeviceToken({
        deviceId: "browser",
        role: "operator",
        scopes: ["operator.admin"],
      }),
    ).toMatchObject({ ok: false });
    const request = await requestDevicePairing({
      deviceId: "browser",
      publicKey: "fixture-key",
      role: "operator",
      scopes: ["operator.read", "operator.admin"],
    });
    const scheduler = createTestGatewayScheduler();
    const coordinator = new ScopeUpgradeCoordinator(scheduler);
    try {
      const owner = { deviceId: "browser", publicKey: "fixture-key" };
      coordinator.register({
        requestId: request.request.requestId,
        expiresAtMs: request.expiresAtMs,
        owner,
        requestedScopes: ["operator.admin"],
        initialToken: old.token,
      });
      expect(
        (
          await approveDevicePairing(request.request.requestId, {
            callerScopes: ["operator.admin"],
          })
        )?.status,
      ).toBe("approved");
      coordinator.notify(request.request.requestId, "approved");
      const result = await coordinator.wait(request.request.requestId, owner);
      expect(result?.status).toBe("approved");
      assert(result?.status === "approved");
      const req = createRequest({
        path: "/control-ui-config.json",
        authorization: "Bearer " + result.deviceToken,
      });
      const decision = await authenticateBrowser(req, result.deviceToken, ["operator.admin"]);
      expect(decision).toMatchObject({
        authOk: true,
        authResult: { deviceTokenPerson: { profileId: profile.id } },
      });
      const read = () => readBrowser(req, cfg);
      expect((await read())?.operatorScopes).not.toContain("operator.admin");
      await setCanonicalUserProfileRole(profile.id, "admin");
      expect((await read())?.operatorScopes).toContain("operator.admin");
      expect(
        await verifyGatewayDeviceToken({
          deviceId: "browser",
          role: "operator",
          scopes: ["operator.read"],
          token: deviceAuthTokenForWire(old),
        }),
      ).toMatchObject({ ok: false });
      const approved = (await getPairedDevice("browser"))?.tokens?.operator;
      assert(approved?.person);
      const fresh = await deviceTokens.ensureDeviceToken({
        deviceId: "browser",
        role: "operator",
        scopes: ["operator.read"],
        person: approved.person,
      });
      assert(fresh);
      expect(deviceAuthTokenForWire(fresh)).not.toBe(result.deviceToken);
      expect(
        await verifyGatewayDeviceToken({
          deviceId: "browser",
          role: "operator",
          scopes: ["operator.read"],
          token: result.deviceToken,
        }),
      ).toMatchObject({ ok: false });
    } finally {
      await coordinator.close();
      await scheduler.stop();
    }
  });
});

it("rejects a personal credential after its canonical profile becomes an alias", async () => {
  await withOpenClawTestState({ label: "personal-token-alias" }, async () => {
    const user = "original@example.test";
    const cfg: OpenClawConfig = { gateway: { auth: { ...AUTH_TOKEN, allowTailscale: true } } };
    setRuntimeConfigSnapshot(cfg);
    const source = await ensureCanonicalUserProfileForEmail(user);
    const target = await ensureCanonicalUserProfileForEmail("target@example.test");
    const grant = await issuePersonalBrowser(cfg, user, source.id, ["operator.read"]);
    const req = createRequest({
      path: "/control-ui-config.json",
      authorization: "Bearer " + deviceAuthTokenForWire(grant),
    });
    const http = () => readBrowser(req, cfg);
    const ws = () =>
      resolveGatewayConnectProfileAdmission({
        context: {
          configSnapshot: cfg,
          handler: {
            connId: "personal-token-alias",
            logWsControl: createSubsystemLogger("test/personal-token-alias"),
            close: vi.fn(),
          },
          markHandshakeFailure: vi.fn(),
          sendHandshakeErrorResponse: vi.fn(),
          releasePendingNodePairingCleanup: async () => {},
        },
        state: {
          role: "operator",
          authMethod: "device-token",
          authResult: { ok: true, method: "device-token", user, deviceTokenPerson: grant.person },
        },
        ownerProfileExpected: false,
        connectionScopes: ["operator.read"],
        authenticatedUserId: user,
        resolveAuthenticatedGitHubIdentity: undefined,
      });
    const initial = await http();
    expect(initial?.authenticatedUserProfile?.profileId).toBe(source.id);
    assert(initial?.pairedDeviceAccess);
    const media = await resolveAssistantMediaPolicy({ config: cfg, requestAuth: initial });
    assert(media);
    const savedReader = media.reader;
    media.release();
    const catalog = await prepareUserProfileCatalog();
    onTestFinished(() => catalog.release());
    const admittedMedia = await resolveAssistantMediaPolicy({ config: cfg, reader: savedReader });
    assert(admittedMedia);
    onTestFinished(() => admittedMedia.release());
    expect(() =>
      assertAssistantMediaPolicyCurrent({ config: cfg, reader: savedReader }, admittedMedia, false),
    ).not.toThrow();
    const generation = resolveSharedGatewaySessionGeneration(AUTH_TOKEN, [])!;
    const cookieReq = personalCookie(cfg, generation, source.id, initial.pairedDeviceAccess);
    const cookieRead = () => readPersonalCookie(cookieReq, generation);
    expect(await cookieRead()).not.toBeNull();
    expect((await ws()).ok).toBe(true);
    await mergeCanonicalUserProfiles(source.id, target.id);
    expect
      .soft(() =>
        assertAssistantMediaPolicyCurrent(
          { config: cfg, reader: savedReader },
          admittedMedia,
          false,
        ),
      )
      .not.toThrow();
    expect.soft(await http()).toBeNull();
    expect.soft((await ws()).ok).toBe(false);
    expect
      .soft(await resolveAssistantMediaPolicy({ config: cfg, reader: savedReader }))
      .toBeUndefined();
    expect.soft(await cookieRead()).toBeNull();
  });
});
