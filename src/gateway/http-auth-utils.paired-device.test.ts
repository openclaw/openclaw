import { ServerResponse } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { approveDevicePairing } from "../infra/device-pairing-approval.js";
import * as deviceTokens from "../infra/device-pairing-tokens.js";
import { requestDevicePairing } from "../infra/device-pairing.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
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
