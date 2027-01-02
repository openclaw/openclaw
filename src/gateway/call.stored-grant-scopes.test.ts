import { beforeEach, expect, it, vi } from "vitest";
import { markHelloSentSuppliedTokenAlone } from "../../packages/gateway-client/src/hello-auth-evidence.js";
import type { DeviceAuthEntry } from "../shared/device-auth.js";
import type { GatewayClientOptions } from "./client.js";

const state = vi.hoisted(() => ({
  grant: null as DeviceAuthEntry | null,
  clientOptions: null as GatewayClientOptions | null,
  connectErrors: [] as Error[],
  helloAuth: {} as { method?: "device-token" | "tailscale"; deviceToken?: string },
  omitHelloAuth: false,
  requests: 0,
  remote: { url: "wss://gateway.example" } as { url: string; sshTarget?: string },
  credentialLookups: 0,
  savedTokenSent: false,
  deviceId: "guest-device",
  requestedScopes: [] as Array<string[] | undefined>,
  sharedStateModes: [] as Array<string | undefined>,
}));

vi.mock("../config/gateway-dispatch-config.js", async (importOriginal) => {
  const config = () => ({ gateway: { mode: "remote", remote: state.remote } });
  return {
    ...(await importOriginal<typeof import("../config/gateway-dispatch-config.js")>()),
    readGatewayDispatchConfig: config,
    readGatewayDispatchConfigWithShellEnvFallback: async () => config(),
  };
});

vi.mock("./credentials-secret-inputs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./credentials-secret-inputs.js")>();
  return {
    ...actual,
    resolveGatewayCredentialsWithSecretInputs: async (
      ...args: Parameters<typeof actual.resolveGatewayCredentialsWithSecretInputs>
    ) => {
      state.credentialLookups += args[0].explicitAuth?.token ? 0 : 1;
      return await actual.resolveGatewayCredentialsWithSecretInputs(...args);
    },
  };
});

vi.mock("../infra/device-auth-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/device-auth-store.js")>()),
  loadOriginDeviceToken: () => state.grant,
  loadOriginDeviceTokenReadOnly: () => state.grant,
}));

vi.mock("../infra/device-identity-async.js", async (importOriginal) => {
  const identity = () => ({
    deviceId: state.deviceId,
    publicKeyPem: "pub",
    privateKeyPem: "priv",
  });
  return {
    ...(await importOriginal<typeof import("../infra/device-identity-async.js")>()),
    loadOrCreateDeviceIdentityAsync: async () => identity(),
    loadDeviceIdentityIfPresentAsync: async () => identity(),
  };
});

vi.mock("./client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./client.js")>()),
  GatewayClient: class {
    constructor(opts: GatewayClientOptions) {
      state.clientOptions = opts;
    }
    async request() {
      state.requests += 1;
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
      const hello: Parameters<NonNullable<GatewayClientOptions["onHelloOk"]>>[0] = {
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
        auth: { role: "operator", scopes: [], ...state.helloAuth },
        policy: { maxPayload: 1, maxBufferedBytes: 1, tickIntervalMs: 1 },
      };
      if (state.omitHelloAuth) {
        Reflect.deleteProperty(hello, "auth");
      }
      if (state.clientOptions?.token && !state.savedTokenSent) {
        markHelloSentSuppliedTokenAlone(hello);
      }
      state.clientOptions?.onHelloOk?.(hello);
    }
    stop() {}
    async stopAndWait() {}
  },
}));

const { callGatewayCli, gatewayCallBindingFor } = await import("./call.js");

beforeEach(() => {
  vi.stubEnv("OPENCLAW_GATEWAY_URL", undefined);
  vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", undefined);
  vi.stubEnv("OPENCLAW_GATEWAY_PASSWORD", undefined);
  state.clientOptions = null;
  state.connectErrors = [];
  state.requestedScopes = [];
  state.sharedStateModes = [];
  state.helloAuth = {};
  state.omitHelloAuth = false;
  state.requests = 0;
  state.remote = { url: "wss://gateway.example" };
  state.deviceId = "guest-device";
  state.savedTokenSent = false;
});

it.each([
  [
    "a session-only grant reads sessions",
    ["operator.sessions.write"],
    "sessions.list",
    ["operator.sessions.read"],
  ],
  ["a cron owner uses write", ["operator.write"], "cron.run", ["operator.write"]],
  ["an admin can run another owner's job", ["operator.admin"], "cron.run", ["operator.admin"]],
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

it.each(["cron.run", "cron.update", "cron.remove"])(
  "preserves shared admin access for %s",
  async (method) => {
    state.grant = null;
    await callGatewayCli({ method, token: "shared-token" });
    await callGatewayCli({ method, password: "shared-password" });
    await callGatewayCli({ method, token: "shared-token", scopes: ["operator.write"] });
    expect(state.requestedScopes).toEqual([
      ["operator.admin"],
      ["operator.admin"],
      ["operator.write"],
    ]);
  },
);

async function admit(helloAuth: typeof state.helloAuth) {
  state.grant = { token: "saved", role: "operator", scopes: ["operator.pairing"], updatedAtMs: 1 };
  state.helloAuth = helloAuth;
  let binding: Parameters<typeof callGatewayCli>[0]["boundTo"];
  await callGatewayCli({
    method: "device.pair.list",
    scopes: ["operator.pairing"],
    onHelloOk: (hello) => {
      binding = gatewayCallBindingFor(hello);
    },
  });
  return binding;
}

it.each([
  ["a device-token sign-in", "device-token", "live", true],
  ["a Tailscale sign-in", "tailscale", "live", false],
  ["a reply without the admitted token", "device-token", undefined, false],
] as const)("hands out a call handle only for %s", async (_name, method, deviceToken, ok) => {
  expect(Boolean(await admit({ method, deviceToken }))).toBe(ok);
});

it.each([
  ["only the supplied token was sent", false, true],
  ["a saved token was sent with it", true, false],
])(
  "binds a reply without the admitted token to the supplied token when %s",
  async (_n, also, ok) => {
    vi.stubEnv("OPENCLAW_GATEWAY_URL", "wss://env.example");
    vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", "supplied");
    state.savedTokenSent = also;
    const boundTo = await admit({ method: "device-token" });
    expect(Boolean(boundTo)).toBe(ok);
    if (boundTo) {
      await callGatewayCli({ method: "device.pair.list", scopes: ["operator.admin"], boundTo });
      expect(state.clientOptions).toMatchObject({ token: "supplied", url: "wss://env.example" });
      expect(state.requests).toBe(2);
    }
  },
);

it("dispatches an ordinary call when the hello carries no auth details", async () => {
  state.omitHelloAuth = true;

  expect(await admit({})).toBeUndefined();
  expect(state.requests).toBe(1);
});

it("sends the admitted token and device again on a bound call, whatever resolves now", async () => {
  const boundTo = await admit({ method: "device-token", deviceToken: "live" });
  state.deviceId = "another-device";
  vi.stubEnv("OPENCLAW_GATEWAY_PASSWORD", "appeared-later");
  const lookups = state.credentialLookups;

  await callGatewayCli({ method: "device.pair.list", scopes: ["operator.admin"], boundTo });

  expect(state.clientOptions).toMatchObject({
    token: "live",
    deviceIdentity: { deviceId: "guest-device" },
    preparedDeviceAuth: { token: "live" },
    scopes: ["operator.admin"],
  });
  expect(state.clientOptions?.password).toBeUndefined();
  expect(state.credentialLookups).toBe(lookups);
  expect(state.requests).toBe(2);
});

type Change = {
  omitAuth?: true;
  method?: "tailscale";
  url?: string;
  sshTarget?: string;
};
it.each<[string, Change, number]>([
  ["the sign-in is no longer by device token", { method: "tailscale" }, 2],
  ["the hello carries no auth details", { omitAuth: true }, 2],
  ["the Gateway address now resolves differently", { url: "wss://other.example" }, 1],
  ["the same address now tunnels to another SSH host", { sshTarget: "host-b" }, 1],
])("refuses a bound call when %s", async (_name, change, connections) => {
  if (change.sshTarget) {
    state.remote = { url: "ws://127.0.0.1:18789", sshTarget: "host-a" };
  }
  const boundTo = await admit({ method: "device-token", deviceToken: "live" });
  if (change.sshTarget) {
    state.remote = { ...state.remote, sshTarget: change.sshTarget };
  }
  state.helloAuth = { method: change.method ?? "device-token", deviceToken: "live" };
  state.omitHelloAuth = change.omitAuth === true;

  await expect(
    callGatewayCli({
      method: "device.pair.list",
      scopes: ["operator.admin"],
      boundTo,
      ...(change.url ? { url: change.url, token: "typed" } : {}),
    }),
  ).rejects.toThrow("Gateway sign-in changed between reads");
  expect(state.requestedScopes).toHaveLength(connections);
  expect(state.requests).toBe(1);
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

it.each([
  ["a stored read grant", ["operator.read"], undefined, "operator.read"],
  ["a stored admin grant", ["operator.admin"], undefined, "operator.read"],
  ["a stored session-only grant", ["operator.sessions.read"], undefined, "operator.sessions.read"],
  ["a passed token beside a read grant", ["operator.read"], "passed", "operator.sessions.read"],
])("requests presence once with %s", async (_name, scopes, token, expected) => {
  state.grant = { token: "device-token", role: "operator", scopes, updatedAtMs: 1 };

  await callGatewayCli({ method: "system-presence", token });

  expect(state.requestedScopes).toEqual([[expected]]);
  expect(state.clientOptions?.preparedDeviceAuth).toEqual(token ? undefined : state.grant);
});

it("requests full presence when a local shared sign-in sends no device", async () => {
  state.grant = null;

  await callGatewayCli({
    method: "system-presence",
    url: "ws://127.0.0.1:18789",
    token: "shared-token",
  });

  expect(state.clientOptions?.deviceIdentity).toBeNull();
  expect(state.requestedScopes).toEqual([["operator.read"]]);
});
