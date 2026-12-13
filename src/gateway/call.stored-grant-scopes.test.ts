import { beforeEach, expect, it, vi } from "vitest";
import type { DeviceAuthEntry } from "../shared/device-auth.js";
import type { GatewayClientOptions } from "./client.js";

const state = vi.hoisted(() => ({
  grant: null as DeviceAuthEntry | null,
  clientOptions: null as GatewayClientOptions | null,
  connectErrors: [] as Error[],
  requestedScopes: [] as Array<string[] | undefined>,
  sharedStateModes: [] as Array<string | undefined>,
}));

vi.mock("../config/gateway-dispatch-config.js", async (importOriginal) => {
  const config = { gateway: { mode: "remote", remote: { url: "wss://gateway.example" } } };
  return {
    ...(await importOriginal<typeof import("../config/gateway-dispatch-config.js")>()),
    readGatewayDispatchConfig: () => config,
    readGatewayDispatchConfigWithShellEnvFallback: async () => config,
  };
});

vi.mock("../infra/device-auth-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/device-auth-store.js")>()),
  loadOriginDeviceToken: () => state.grant,
  loadOriginDeviceTokenReadOnly: () => state.grant,
}));

vi.mock("../infra/device-identity-async.js", async (importOriginal) => {
  const identity = { deviceId: "guest-device", publicKeyPem: "pub", privateKeyPem: "priv" };
  return {
    ...(await importOriginal<typeof import("../infra/device-identity-async.js")>()),
    loadOrCreateDeviceIdentityAsync: async () => identity,
    loadDeviceIdentityIfPresentAsync: async () => identity,
  };
});

vi.mock("./client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./client.js")>()),
  GatewayClient: class {
    constructor(opts: GatewayClientOptions) {
      state.clientOptions = opts;
    }
    async request() {
      return { ok: true };
    }
    start() {
      state.requestedScopes.push(state.clientOptions?.scopes);
      state.sharedStateModes.push(state.clientOptions?.sharedStateMode);
      const connectError = state.connectErrors.shift();
      if (connectError) {
        state.clientOptions?.onClose?.(1008, "pairing required", {
          phase: "pre-hello",
          socketOpened: true,
          transportValidated: true,
          transientPreHelloCleanClose: false,
          connectError,
        });
        return;
      }
      state.clientOptions?.onHelloOk?.({
        type: "hello-ok",
        protocol: 1,
        server: { version: "test", connId: "test-connection" },
        features: { capabilities: [], methods: [], events: [] },
        snapshot: {
          presence: [],
          health: {},
          stateVersion: { presence: 0, health: 0 },
          uptimeMs: 0,
        },
        auth: { role: "operator", scopes: [] },
        policy: { maxPayload: 1, maxBufferedBytes: 1, tickIntervalMs: 1 },
      });
    }
    stop() {}
    async stopAndWait() {}
  },
}));

const { callGatewayCli } = await import("./call.js");

beforeEach(() => {
  vi.stubEnv("OPENCLAW_GATEWAY_URL", undefined);
  vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", undefined);
  vi.stubEnv("OPENCLAW_GATEWAY_PASSWORD", undefined);
  state.clientOptions = null;
  state.connectErrors = [];
  state.requestedScopes = [];
  state.sharedStateModes = [];
});

it.each([
  [
    "a session-only grant reads sessions",
    ["operator.sessions.write"],
    "sessions.list",
    ["operator.sessions.read"],
  ],
  ["a read grant keeps operator.read", ["operator.read"], "sessions.list", ["operator.read"]],
  [
    "a method without a session scope keeps its upgrade",
    ["operator.sessions.write"],
    "status",
    ["operator.read"],
  ],
])("%s", async (_name, grantedScopes, method, expected) => {
  state.grant = { token: "device-token", role: "operator", scopes: grantedScopes, updatedAtMs: 1 };

  await callGatewayCli({ method });

  expect(state.clientOptions?.scopes).toEqual(expected);
});

const ceilingRequest = {
  method: "device.pair.list",
  scopes: ["operator.pairing", "operator.admin"] as const,
  grantCeiling: true,
};

it.each([
  ["an admin grant keeps the ceiling", ["operator.admin"], ["operator.pairing", "operator.admin"]],
  ["a narrower grant drops admin", ["operator.pairing", "operator.read"], ["operator.pairing"]],
  // A shared-token CLI whose cached device token was narrowed keeps the base request.
  ["a stale grant keeps least privilege", ["operator.read"], ["operator.pairing"]],
])("a ceiling request with %s", async (_name, grantedScopes, expected) => {
  state.grant = { token: "device-token", role: "operator", scopes: grantedScopes, updatedAtMs: 1 };

  await callGatewayCli({ ...ceilingRequest, scopes: [...ceilingRequest.scopes] });

  expect(state.clientOptions?.scopes).toEqual(expected);
});

it("a ceiling request with a shared token asks for least privilege", async () => {
  state.grant = {
    token: "device-token",
    role: "operator",
    scopes: ["operator.admin"],
    updatedAtMs: 1,
  };

  await callGatewayCli({ ...ceilingRequest, scopes: [...ceilingRequest.scopes], token: "shared" });

  expect(state.clientOptions?.scopes).toEqual(["operator.pairing"]);
});

it("a ceiling request after a device-token admission follows the stored grant", async () => {
  const request = {
    ...ceilingRequest,
    scopes: [...ceilingRequest.scopes],
    deviceTokenSession: true,
  };
  state.grant = {
    token: "device-token",
    role: "operator",
    scopes: ["operator.admin"],
    updatedAtMs: 1,
  };

  await callGatewayCli(request);

  expect(state.clientOptions?.scopes).toEqual(["operator.pairing", "operator.admin"]);
  expect(state.clientOptions?.token).toBe("device-token");
  await callGatewayCli({ ...request, scopes: [...ceilingRequest.scopes], token: "explicit" });
  expect(state.clientOptions?.scopes).toEqual(["operator.pairing", "operator.admin"]);
  expect(state.clientOptions?.token).toBe("explicit");
  state.clientOptions = null;
  state.grant = {
    token: "device-token",
    role: "operator",
    scopes: ["operator.read"],
    updatedAtMs: 1,
  };

  await expect(callGatewayCli({ ...request, scopes: [...ceilingRequest.scopes] })).rejects.toThrow(
    "stored device grant does not cover the requested scope ceiling",
  );
  expect(state.clientOptions).toBeNull();
  state.grant = { token: "", role: "operator", scopes: ["operator.admin"], updatedAtMs: 1 };

  await expect(
    callGatewayCli({ ...request, scopes: [...ceilingRequest.scopes] }),
  ).rejects.toMatchObject({ name: "GatewayCredentialsRequiredError" });
  expect(state.clientOptions).toBeNull();
});

const adminGrant: DeviceAuthEntry = {
  token: "device-token",
  role: "operator",
  scopes: ["operator.admin"],
  updatedAtMs: 1,
};
it.each<
  [string, { loadGrant: () => Promise<DeviceAuthEntry | null>; proxyAuthenticated?: boolean }]
>([
  ["without a grant", { loadGrant: async () => null }],
  ["behind a trusted proxy", { loadGrant: async () => adminGrant, proxyAuthenticated: true }],
])("a ceiling request %s asks for least privilege", async (_name, extra) => {
  const { fitScopesToStoredDeviceGrant } = await import("./call-scopes.js");
  const scopes = await fitScopesToStoredDeviceGrant({
    opts: ceilingRequest,
    scopes: [...ceilingRequest.scopes],
    keepRequest: false,
    ...extra,
  });

  expect(scopes).toEqual(["operator.pairing"]);
});

function scopeUpgradeRefusal(approvedScopes: string[]) {
  return Object.assign(new Error("scope upgrade pending approval"), {
    name: "GatewayClientRequestError",
    gatewayCode: "NOT_PAIRED",
    retryable: false,
    details: { code: "PAIRING_REQUIRED", reason: "scope-upgrade", approvedScopes },
  });
}

it("retries a refused request with the session grant the Gateway reports", async () => {
  state.grant = {
    token: "device-token",
    role: "operator",
    scopes: ["operator.read"],
    updatedAtMs: 1,
  };
  state.connectErrors = [scopeUpgradeRefusal(["operator.sessions.write"])];

  await callGatewayCli({ method: "sessions.list", sharedStateMode: "read-only" });

  expect(state.requestedScopes).toEqual([["operator.read"], ["operator.sessions.write"]]);
  expect(state.sharedStateModes).toEqual(["read-only", "read-only"]);
});

it("does not retry when the approved grant cannot serve the method", async () => {
  state.grant = {
    token: "device-token",
    role: "operator",
    scopes: ["operator.read"],
    updatedAtMs: 1,
  };
  state.connectErrors = [scopeUpgradeRefusal(["operator.sessions.write"])];

  await expect(callGatewayCli({ method: "status" })).rejects.toThrow("scope upgrade pending");
  expect(state.requestedScopes).toEqual([["operator.read"]]);
});
