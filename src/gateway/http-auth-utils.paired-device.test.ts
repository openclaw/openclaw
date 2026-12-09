import assert from "node:assert/strict";
import { ServerResponse } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { verifyDeviceBootstrapToken } from "../infra/device-bootstrap.js";
import { approveDevicePairing } from "../infra/device-pairing-approval.js";
import * as deviceTokens from "../infra/device-pairing-tokens.js";
import { getPairedDevice, requestDevicePairing } from "../infra/device-pairing.js";
import { verifyPairingToken } from "../infra/pairing-token.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import {
  ensureCanonicalUserProfileForEmail,
  setCanonicalUserProfileRole,
} from "../state/user-profile-writes.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  createAssistantMediaTicket,
  resolveAssistantMediaPolicy,
  verifyAssistantMediaTicket,
} from "./assistant-media-policy.js";
import { captureGatewayAuthPolicy } from "./auth-policy.js";
import { setControlUiPluginAuthCookie } from "./control-ui-plugin-auth-cookie.js";
import {
  authorizeControlUiPluginCookieRequest,
  prepareControlUiPluginCookieRequest,
  resolveControlUiPluginAuthCookieGeneration,
} from "./http-auth-plugin-cookie.js";
import { authorizeControlUiReadRequestOrReply } from "./http-auth-utils.js";
import { markGatewayIngressTransport } from "./ingress-attribution.js";
import { authorizeOperatorScopesForMethod } from "./method-scopes.js";
import { readStoredClaw, writeStoredClaw } from "./openclaw-id/claw-store.js";
import {
  setDeviceTokenBindingOwner,
  setDeviceTokenBindingsLoading,
} from "./openclaw-id/device-token-binding.js";
import { linkedClaw } from "./openclaw-id/openclaw-id.test-support.js";
import { createOpenClawIdService } from "./openclaw-id/service.js";
import { setOpenClawIdTunnelPrincipalResolver } from "./openclaw-id/tunnel-principal.js";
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
import { resolveSharedGatewaySessionGeneration } from "./server/ws-shared-generation.js";

function profileRequest(token: string, method = "PUT", headers: Record<string, string> = {}) {
  return { path: "/profile", method, authorization: `Bearer ${token}`, headers };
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

it("keeps a person's browser grant and saved reads personal and capped", async () => {
  await withOpenClawTestState({ label: "person-device-token" }, async () => {
    const user = "person@example.test";
    const cfg: OpenClawConfig = {
      gateway: {
        auth: {
          mode: "token",
          token: AUTH_TOKEN.token,
          allowTailscale: true,
          identityScopes: { [user]: ["operator.read"] },
        },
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
    const requested = await requestDevicePairing({
      ...identity,
      publicKey: "key",
      clientId: "openclaw-control-ui",
      clientMode: "webchat",
    });
    await approveDevicePairing(requested.request.requestId, { callerScopes: identity.scopes });
    const generation = resolveSharedGatewaySessionGeneration(AUTH_TOKEN, [])!;
    const old = await deviceTokens.ensureDeviceToken({
      ...identity,
      issuer: { kind: "shared-gateway-auth", generation },
    });
    assert(old);
    const pairedBefore = await getPairedDevice(identity.deviceId);
    const state: Parameters<typeof createGatewayConnectDeviceTokenPreparation>[1] &
      Parameters<typeof completeGatewayConnectDeviceTokens>[0] = {
      role: "operator",
      authMethod: "tailscale",
      authResult: { ok: true, method: "tailscale", user },
      authPolicy: captureGatewayAuthPolicy(cfg, {
        role: "operator",
        authMethod: "tailscale",
        verifiedIdentity: user,
      }),
      device: {
        id: identity.deviceId,
        publicKey: "key",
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
      scopes: identity.scopes,
      deviceToken: null,
      bootstrapDeviceTokens: [],
    };
    state.prepareDeviceTokens = createGatewayConnectDeviceTokenPreparation(
      {
        configSnapshot: cfg,
        hasBrowserOriginHeader: true,
        handler: { ingressAttribution: { kind: "direct" } },
      },
      state,
      true,
    );
    await completeGatewayConnectDeviceTokens(
      state,
      { profileId: profile.id, isCurrent: () => true },
      ["operator.read"],
    );
    const token = state.deviceToken?.token;
    expect(token).toBeTruthy();
    assert(token);
    const { deviceAuthTokenForWire } = await import("../infra/device-pairing-token-utils.js");
    const { verifyGatewayDeviceToken } = await import("./person-device-token.js");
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
    expect(verifyHistoricalPairedDeviceToken(unknownIssuer, { ...identity, token })).toMatchObject({
      ok: false,
      reason: "token-mismatch",
    });
    const stored = (await getPairedDevice(identity.deviceId))?.tokens?.operator;
    assert(stored?.person);
    expect(stored.scopes).toEqual(["operator.read"]);
    expect(stored.person.profileId).toBe(profile.id);
    expect(verifyPairingToken(token, stored.token)).toBe(false);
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
    const decision = await resolveConnectAuthDecision({
      state: await resolveConnectAuthState({
        resolvedAuth: AUTH_TOKEN,
        connectAuth: { deviceToken: token },
        hasDeviceIdentity: true,
        req,
        trustedProxies: [],
        allowRealIpFallback: false,
      }),
      hasDeviceIdentity: true,
      deviceId: identity.deviceId,
      publicKey: "key",
      role: "operator",
      scopes: ["operator.read"],
      verifyBootstrapToken: verifyDeviceBootstrapToken,
      verifyDeviceToken: verifyGatewayDeviceToken,
    });
    expect(decision).toMatchObject({
      authOk: true,
      authMethod: "device-token",
      authResult: { deviceTokenPerson: { profileId: profile.id } },
    });
    const requestAuth = await authorizeControlUiReadRequestOrReply({
      req,
      res: createResponse(req).res,
      auth: AUTH_TOKEN,
      cfg,
      getRuntimeConfig: () => cfg,
    });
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
    const makeCookieRequest = (
      personDeviceAccess: Parameters<typeof setControlUiPluginAuthCookie>[2]["personDeviceAccess"],
    ) => {
      const cookieResponse = createResponse();
      setControlUiPluginAuthCookie(
        cookieResponse.res,
        [
          {
            pluginId: "example",
            path: "/plugins/example",
            match: "prefix",
            scopes: ["operator.read"],
          },
        ],
        {
          generation: resolveControlUiPluginAuthCookieGeneration(generation, cfg),
          profileId: profile.id,
          personDeviceAccess,
        },
      );
      const cookie = cookieResponse.setHeader.mock.calls.find(
        ([name]) => name === "Set-Cookie",
      )?.[1];
      const header = Array.isArray(cookie) ? cookie[0] : cookie;
      assert(typeof header === "string");
      return createRequest({
        path: "/plugins/example",
        headers: { cookie: header.split(";", 1)[0]! },
      });
    };
    const cookieReq = makeCookieRequest(requestAuth.personDeviceAccess);
    expect(
      await prepareControlUiPluginCookieRequest(cookieReq, {
        requestPath: "/plugins/example",
        authGeneration: generation,
        res: createResponse(cookieReq).res,
      }),
    ).not.toBeNull();
    await setCanonicalUserProfileRole(profile.id, "denied");
    expect(
      await resolveAssistantMediaPolicy({ config: cfg, reader: saved.reader }),
    ).toBeUndefined();
    expect(
      authorizeControlUiPluginCookieRequest(cookieReq, {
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
    const narrowRequest = await requestDevicePairing({
      ...narrow,
      publicKey: "narrow-key",
      clientId: "openclaw-control-ui",
      clientMode: "webchat",
    });
    await approveDevicePairing(narrowRequest.request.requestId, {
      callerScopes: ["operator.admin"],
    });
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
    const narrowAuth = await authorizeControlUiReadRequestOrReply({
      req: narrowReq,
      res: createResponse(narrowReq).res,
      auth: AUTH_TOKEN,
      cfg,
      getRuntimeConfig: () => cfg,
    });
    assert(narrowAuth?.personDeviceAccess);
    const narrowReader = { ...saved.reader, personDeviceAccess: narrowAuth.personDeviceAccess };
    const narrowPolicy = await resolveAssistantMediaPolicy({ config: cfg, reader: narrowReader });
    assert(narrowPolicy);
    narrowPolicy.release();
    const narrowCookie = makeCookieRequest(narrowAuth.personDeviceAccess);
    expect(
      await prepareControlUiPluginCookieRequest(narrowCookie, {
        requestPath: "/plugins/example",
        authGeneration: generation,
        res: createResponse(narrowCookie).res,
      }),
    ).not.toBeNull();
    const memberState = {
      ...state,
      authMethod: "trusted-proxy" as const,
      authResult: {
        ok: true,
        method: "trusted-proxy" as const,
        user,
        openclawId: {
          kind: "member" as const,
          peerKey: "iroh:fixture",
          accountId: "member",
          role: "viewer" as const,
        },
      },
      deviceToken: null,
      bootstrapDeviceTokens: [],
    };
    memberState.prepareDeviceTokens = createGatewayConnectDeviceTokenPreparation(
      {
        configSnapshot: cfg,
        hasBrowserOriginHeader: true,
        handler: { ingressAttribution: { kind: "direct" } },
      },
      memberState,
      true,
    );
    await completeGatewayConnectDeviceTokens(
      memberState,
      { profileId: profile.id, isCurrent: () => true },
      ["operator.read"],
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
