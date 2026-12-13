import { createServer } from "node:net";
import { expectDefined } from "@openclaw/normalization-core";
import { Command } from "commander";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { resetConfigRuntimeState } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.js";
import type { GatewayClientOptions } from "../gateway/client.js";
import { authorizeOperatorScopesForMethod } from "../gateway/method-scopes.js";
import { deviceHandlers } from "../gateway/server-methods/devices.js";
import type { GatewayRequestHandlerOptions } from "../gateway/server-methods/types.js";
import { GatewayTransportError } from "../gateway/transport-error.js";
import { resetDatabaseEngineSelectionForTest } from "../infra/database-engine/context.test-support.js";
import { storeDeviceAuthToken } from "../infra/device-auth-store.js";
import { loadOrCreateDeviceIdentityAsync } from "../infra/device-identity-async.js";
import { approveDevicePairing } from "../infra/device-pairing-approval.js";
import {
  revokeDeviceToken,
  rotateDeviceToken,
  verifyDeviceToken,
} from "../infra/device-pairing-tokens.js";
import {
  getPairedDevice,
  getPendingDevicePairing,
  requestDevicePairing,
} from "../infra/device-pairing.js";
import { listDirectoryTreeStrict } from "../infra/directory-walk.js";
import type { GatewayLockIdentity } from "../infra/gateway-lock.js";
import { normalizeDeviceAuthScopes } from "../shared/device-auth.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { createSuiteTempRootTracker } from "../test-helpers/temp-dir.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import { registerDevicesCli } from "./devices-cli.js";

const transport = vi.hoisted(() => ({
  request:
    vi.fn<
      (scopes: string[], method: string, params: Record<string, unknown>) => Promise<unknown>
    >(),
  runtime: { log: vi.fn(), error: vi.fn(), writeJson: vi.fn(), exit: vi.fn() },
  activeOwner: vi.fn<() => Promise<GatewayLockIdentity | undefined>>(),
  readConfig: vi.fn<() => OpenClawConfig>(),
  authMethod: vi.fn<() => "device-token" | "tailscale" | undefined>(),
  grantScopes: vi.fn<(scopes: string[]) => string[]>(),
}));

vi.mock("../infra/gateway-lock.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/gateway-lock.js")>()),
  readActiveGatewayLockIdentity: transport.activeOwner,
}));

vi.mock("../config/gateway-dispatch-config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/gateway-dispatch-config.js")>()),
  readGatewayDispatchConfig: transport.readConfig,
  readGatewayDispatchConfigWithShellEnvFallback: async () => transport.readConfig(),
}));

vi.mock("../runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runtime.js")>()),
  defaultRuntime: transport.runtime,
}));

vi.mock("../gateway/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/client.js")>()),
  GatewayClient: class {
    private readonly granted: string[];
    constructor(private readonly options: GatewayClientOptions) {
      this.granted = transport.grantScopes(options.scopes ?? []);
    }
    start() {
      this.options.onHelloOk?.({
        type: "hello-ok",
        protocol: 1,
        server: { version: "test", connId: "test-connection" },
        features: { methods: Object.keys(deviceHandlers), events: [] },
        snapshot: {
          presence: [],
          health: {},
          stateVersion: { presence: 0, health: 0 },
          uptimeMs: 0,
        },
        auth: {
          method: transport.authMethod(),
          role: "operator",
          scopes: this.granted,
        },
        policy: { maxPayload: 1, maxBufferedBytes: 1, tickIntervalMs: 1 },
      });
    }
    async request(method: string, params: Record<string, unknown>) {
      return await transport.request(this.granted, method, params);
    }
    async stopAndWait() {}
  },
}));

const roots = createSuiteTempRootTracker({ prefix: "openclaw-devices-cli-scopes-" });
const targetDeviceId = "device-1";
const warn = vi.fn();

beforeAll(() => roots.setup());
beforeEach(async () => {
  vi.clearAllMocks();
  transport.activeOwner.mockResolvedValue(undefined);
  transport.readConfig.mockReturnValue({ gateway: { auth: { mode: "none" } } });
  transport.authMethod.mockReturnValue(undefined);
  transport.grantScopes.mockImplementation((scopes) => scopes);
  vi.stubEnv("OPENCLAW_STATE_DIR", await roots.make());
});
afterEach(() => {
  closeOpenClawStateDatabaseForTest();
  resetConfigRuntimeState();
  vi.unstubAllEnvs();
});
afterAll(() => roots.cleanup());

function unavailable(requestDispatched = false) {
  return new GatewayTransportError({
    kind: "closed",
    connectionDetails: { url: "ws://127.0.0.1:18789", urlSource: "local loopback", message: "" },
    message: "Gateway not reachable",
    ...(requestDispatched ? { requestDispatched } : {}),
  });
}

async function run(...args: string[]) {
  const program = new Command();
  registerDevicesCli(program);
  await program.parseAsync(["devices", ...args], { from: "user" });
}

async function pairOperator(deviceId: string, scopes: string[], tokenScopes = scopes) {
  const pending = await requestDevicePairing({
    deviceId,
    publicKey: `public-${deviceId}`,
    role: "operator",
    scopes,
  });
  const approved = await approveDevicePairing(pending.request.requestId, {
    callerScopes: ["operator.admin"],
  });
  expect(approved?.status).toBe("approved");
  const rotated = await rotateDeviceToken({ deviceId, role: "operator", scopes: tokenScopes });
  expect(rotated.ok).toBe(true);
}

async function installTransport(callerDeviceId?: string) {
  const caller = callerDeviceId ? await getPairedDevice(callerDeviceId) : null;
  const callerToken = caller?.tokens?.operator?.token;
  transport.request.mockImplementation(
    async (scopes: string[], method: string, params: Record<string, unknown>) => {
      if (callerDeviceId) {
        const verified = await verifyDeviceToken({
          deviceId: callerDeviceId,
          role: "operator",
          scopes,
          token: expectDefined(callerToken, "expected paired caller token"),
        });
        if (!verified.ok) {
          throw new Error(`device auth denied: ${verified.reason}`);
        }
      }
      const methodAuth = authorizeOperatorScopesForMethod(method, scopes, params);
      if (!methodAuth.allowed) {
        throw new Error(`missing scope: ${methodAuth.missingScope}`);
      }
      const handler = expectDefined(deviceHandlers[method], "expected real device handler");
      const respond = vi.fn<GatewayRequestHandlerOptions["respond"]>();
      await handler({
        req: { type: "req", id: "scope-test", method, params },
        params,
        respond,
        client: {
          isDeviceTokenAuth: Boolean(callerDeviceId),
          connect: { scopes, device: callerDeviceId ? { id: callerDeviceId } : undefined },
          ...(callerDeviceId
            ? {
                internal: { operatorDeviceTokenIdentity: { deviceId: callerDeviceId, key: "key" } },
              }
            : {}),
        },
        context: { logGateway: { info: vi.fn(), warn }, broadcast: vi.fn() },
      } as unknown as GatewayRequestHandlerOptions);
      expect(respond).toHaveBeenCalledOnce();
      const [ok, result, error] = expectDefined(respond.mock.calls[0], "expected Gateway response");
      if (!ok) {
        throw new Error(expectDefined(error, "expected Gateway denial").message);
      }
      return result;
    },
  );
}

async function runTokenCommand(command: string, scopes?: string[]) {
  await run(
    command,
    "--device",
    ` ${targetDeviceId} `,
    "--role",
    " operator ",
    "--json",
    ...(scopes ?? []).flatMap((scope) => ["--scope", scope]),
  );
}

const pairingRead = ["operator.pairing", "operator.read"];
const pairingWrite = ["operator.pairing", "operator.write"];
const admin = ["operator.admin"];
it.each<[string, string, string[], string[] | undefined, string[]]>([
  ["rotate", "self", pairingWrite, undefined, [...pairingRead, "operator.write"]],
  ["revoke", "self", pairingRead, undefined, pairingRead],
  ["rotate", "admin-cross-device", admin, ["operator.read"], admin],
  ["rotate", "shared", pairingWrite, admin, admin],
])(
  "%s with %s authority preserves the approval ceiling",
  async (command, caller, scopes, requested, connection) => {
    await pairOperator(targetDeviceId, ["operator.admin"], scopes);
    if (caller === "admin-cross-device") {
      await pairOperator("caller", ["operator.admin"]);
    }
    await installTransport(
      caller === "self" ? targetDeviceId : caller === "admin-cross-device" ? "caller" : undefined,
    );
    const before = expectDefined(await getPairedDevice(targetDeviceId), "paired target");
    await runTokenCommand(command, requested);
    const after = expectDefined(await getPairedDevice(targetDeviceId), "retained target");
    expect(after.approvedScopes).toEqual(before.approvedScopes);
    expect(after.tokens?.operator?.scopes).toEqual(normalizeDeviceAuthScopes(requested ?? scopes));
    if (command === "rotate") {
      expect(after.tokens?.operator?.token !== before.tokens?.operator?.token).toBe(true);
      expect(after.tokens?.operator?.revokedAtMs).toBeUndefined();
    } else {
      expect(after.tokens?.operator?.revokedAtMs).toEqual(expect.any(Number));
    }
    expect(
      transport.request.mock.calls.map(([grant, method]) => ({ requested: grant, method })),
    ).toEqual([
      { requested: ["operator.pairing"], method: "device.pair.list" },
      { requested: connection, method: `device.token.${command}` },
    ]);
    expect(transport.runtime.writeJson).toHaveBeenCalledOnce();
    const [output] = expectDefined(transport.runtime.writeJson.mock.calls[0], "CLI output");
    expect(typeof output.token === "string").toBe(command === "rotate" && caller === "self");
    expect(warn).not.toHaveBeenCalled();
  },
);

it.each([
  ["an admin grant", admin, true],
  ["a pairing grant", pairingRead, false],
])("lists the devices %s may see and previews their latest request", async (_name, grant, all) => {
  transport.readConfig.mockReturnValue({ gateway: { auth: { mode: "token" } } });
  transport.authMethod.mockReturnValue("device-token");
  await pairOperator(targetDeviceId, ["operator.admin"]);
  await pairOperator("caller", ["operator.admin"], grant);
  const identity = await loadOrCreateDeviceIdentityAsync();
  await storeDeviceAuthToken({
    deviceId: identity.deviceId,
    role: "operator",
    token: "cli-token",
    scopes: grant,
  });
  const companion = await requestDevicePairing({
    deviceId: "companion",
    publicKey: "public-companion",
    role: "operator",
    scopes: ["operator.admin"],
  });
  await installTransport("caller");
  await run("list", "--json");
  const [list] = expectDefined(transport.runtime.writeJson.mock.calls[0], "list output") as [
    { pending: Array<{ requestId: string }>; paired: Array<{ deviceId: string }> },
  ];
  expect(list.pending.map((request) => request.requestId)).toEqual(
    all ? [companion.request.requestId] : [],
  );
  expect(list.paired.map((device) => device.deviceId).toSorted()).toEqual(
    all ? ["caller", targetDeviceId] : ["caller"],
  );
  expect(transport.request.mock.calls.map(([scopes]) => scopes)).toEqual(
    all ? [["operator.pairing"], ["operator.pairing", "operator.admin"]] : [["operator.pairing"]],
  );
  transport.runtime.writeJson.mockClear();
  const latest = run("approve", "--latest", "--json");
  if (all) {
    await latest;
    expect(transport.runtime.writeJson).toHaveBeenCalledWith(
      expect.objectContaining({
        selected: expect.objectContaining({ requestId: companion.request.requestId }),
      }),
    );
    expect(await getPendingDevicePairing(companion.request.requestId)).not.toBeNull();
  } else {
    await expect(latest).rejects.toThrow("No pending device pairing requests");
  }
});

it("reads once and never asks for admin when the Gateway admitted the CLI another way", async () => {
  transport.readConfig.mockReturnValue({ gateway: { auth: { mode: "token" } } });
  transport.authMethod.mockReturnValue("tailscale");
  await pairOperator(targetDeviceId, ["operator.admin"]);
  const identity = await loadOrCreateDeviceIdentityAsync();
  await storeDeviceAuthToken({
    deviceId: identity.deviceId,
    role: "operator",
    token: "cli-token",
    scopes: admin,
  });
  await installTransport();
  await run("list", "--json");
  const [list] = expectDefined(transport.runtime.writeJson.mock.calls[0], "list output") as [
    { paired: Array<{ deviceId: string }>; incomplete?: boolean },
  ];
  expect(list.paired.map((device) => device.deviceId)).toEqual([targetDeviceId]);
  expect(list.incomplete).toBeUndefined();
  expect(transport.request.mock.calls.map(([scopes]) => scopes)).toEqual([["operator.pairing"]]);
});

it("says the list is incomplete when the Gateway caps the admin read below admin", async () => {
  transport.readConfig.mockReturnValue({ gateway: { auth: { mode: "token" } } });
  transport.authMethod.mockReturnValue("device-token");
  transport.grantScopes.mockImplementation((scopes) =>
    scopes.filter((scope) => scope !== "operator.admin"),
  );
  await pairOperator(targetDeviceId, ["operator.admin"]);
  await pairOperator("caller", ["operator.admin"], admin);
  const identity = await loadOrCreateDeviceIdentityAsync();
  await storeDeviceAuthToken({
    deviceId: identity.deviceId,
    role: "operator",
    token: "cli-token",
    scopes: admin,
  });
  await installTransport("caller");
  await run("list", "--json");
  expect(transport.runtime.writeJson).toHaveBeenCalledWith(
    expect.objectContaining({ incomplete: true }),
  );
  await expect(run("approve", "--latest", "--json")).rejects.toThrow(
    "Could not load the full device list",
  );
});

it("keeps a narrowed token and says the list is incomplete when the admin read is refused", async () => {
  transport.readConfig.mockReturnValue({ gateway: { auth: { mode: "token" } } });
  transport.authMethod.mockReturnValue("device-token");
  await pairOperator(targetDeviceId, ["operator.admin"]);
  await pairOperator("caller", ["operator.admin"], pairingRead);
  const before = (await getPairedDevice("caller"))?.tokens?.operator;
  const identity = await loadOrCreateDeviceIdentityAsync();
  await storeDeviceAuthToken({
    deviceId: identity.deviceId,
    role: "operator",
    token: "cli-token",
    scopes: admin,
  });
  const companion = await requestDevicePairing({
    deviceId: "companion",
    publicKey: "public-companion",
    role: "operator",
    scopes: ["operator.admin"],
  });
  await installTransport("caller");
  await run("list", "--json");
  expect(transport.runtime.writeJson).toHaveBeenCalledWith(
    expect.objectContaining({ pending: [], incomplete: true }),
  );
  expect(transport.request.mock.calls.map(([scopes]) => scopes)).toEqual([
    ["operator.pairing"],
    ["operator.pairing", "operator.admin"],
  ]);
  await expect(run("approve", "--latest", "--json")).rejects.toThrow(
    "Could not load the full device list",
  );
  const after = (await getPairedDevice("caller"))?.tokens?.operator;
  expect(after?.token).toBe(before?.token);
  expect(after?.scopes).toEqual(before?.scopes);
  expect(await getPendingDevicePairing(companion.request.requestId)).not.toBeNull();
});

it("rotates a revoked target using its narrowed scopes", async () => {
  await pairOperator(targetDeviceId, ["operator.admin"], ["operator.read"]);
  expect((await revokeDeviceToken({ deviceId: targetDeviceId, role: "operator" })).ok).toBe(true);
  await installTransport();
  await runTokenCommand("rotate");
  expect(transport.request.mock.calls.at(-1)?.[0]).toEqual(["operator.pairing", "operator.read"]);
  const after = await getPairedDevice(targetDeviceId);
  expect(after?.tokens?.operator?.scopes).toEqual(["operator.read"]);
  expect(after?.tokens?.operator?.revokedAtMs).toBeUndefined();
});

it("rechecks target scopes before revoking after the list changes", async () => {
  await pairOperator(targetDeviceId, ["operator.admin"], ["operator.read"]);
  await installTransport();
  const dispatch = expectDefined(transport.request.getMockImplementation(), "installed transport");
  let replacementToken: string | undefined;
  transport.request.mockImplementation(async (...args) => {
    const result = await dispatch(...args);
    if (args[1] === "device.pair.list") {
      const replacement = await rotateDeviceToken({
        deviceId: targetDeviceId,
        role: "operator",
        scopes: ["operator.admin"],
      });
      expect(replacement.ok).toBe(true);
      if (replacement.ok) {
        replacementToken = replacement.entry.token;
      }
    }
    return result;
  });
  await expect(runTokenCommand("revoke")).rejects.toThrow("device token revocation denied");
  expect(warn).toHaveBeenCalledWith(
    expect.stringContaining("caller-missing-scope scope=operator.admin"),
  );
  const after = await getPairedDevice(targetDeviceId);
  expect(after?.tokens?.operator?.token === replacementToken).toBe(true);
  expect(after?.tokens?.operator?.revokedAtMs).toBeUndefined();
  expect(transport.runtime.writeJson).not.toHaveBeenCalled();
});

it("does not attempt rotation when listing fails", async () => {
  transport.request.mockRejectedValue(new Error("pairing list unavailable"));
  await expect(runTokenCommand("rotate", ["operator.read"])).rejects.toThrow(
    "pairing list unavailable",
  );
  expect(transport.request.mock.calls.map(([, method]) => method)).toEqual(["device.pair.list"]);
  expect(transport.runtime.writeJson).not.toHaveBeenCalled();
});

it("resolves PostgreSQL before a device-list fallback can open local state", async () => {
  await withOpenClawTestState({ label: "devices-pg-fallback" }, async (state) => {
    await state.writeConfig({
      database: {
        engine: "postgres",
        postgres: {
          connection: { source: "env", provider: "default", id: "MISSING_DEVICE_DSN" },
        },
      },
      plugins: { enabled: false },
    });
    resetDatabaseEngineSelectionForTest();
    transport.request.mockRejectedValue(unavailable());
    try {
      await expect(run("list", "--json")).rejects.toThrow("SecretRef is unresolved");
      expect(
        (await listDirectoryTreeStrict(state.stateDir))
          .map((walkEntry) => walkEntry.relativePath)
          .filter((file) => file.endsWith(".sqlite")),
      ).toEqual([]);
    } finally {
      resetDatabaseEngineSelectionForTest();
    }
  });
});

it.each([
  ["list", "the configured listener"],
  ["approve", "the configured listener"],
  ["list", "a Gateway owner on another port"],
] as const)(
  "%s without credentials refuses local fallback while %s is active",
  async (command, activeGateway) => {
    const deviceId = "offline-device";
    const { request } = await requestDevicePairing({
      deviceId,
      publicKey: "offline-public-key",
      role: "operator",
      scopes: ["operator.read"],
    });
    for (const name of [
      "OPENCLAW_GATEWAY_TOKEN",
      "OPENCLAW_GATEWAY_PASSWORD",
      "OPENCLAW_GATEWAY_URL",
      "OPENCLAW_GATEWAY_PORT",
    ]) {
      vi.stubEnv(name, undefined);
    }
    const ownerOnAnotherPort = activeGateway === "a Gateway owner on another port";
    const port = await reserveTestPortListener({
      offsets: ownerOnAnotherPort ? [0, 1] : [0],
      createListener: () => createServer((socket) => socket.destroy()),
    });
    const configuredPort = ownerOnAnotherPort ? port.claim.port + 1 : port.claim.port;
    transport.readConfig.mockReturnValue({ gateway: { mode: "local", port: configuredPort } });
    if (ownerOnAnotherPort) {
      transport.activeOwner.mockResolvedValue({
        pid: process.pid + 1,
        port: port.claim.port,
        ownerId: "external-gateway",
        createdAt: "2026-10-09T00:00:00.000Z",
      });
    }
    const args = command === "list" ? ["list", "--json"] : ["approve", request.requestId, "--json"];
    try {
      try {
        await expect(run(...args)).rejects.toThrow(
          "requires credentials before opening a websocket",
        );
        expect(transport.runtime.writeJson).not.toHaveBeenCalled();
        expect(await getPendingDevicePairing(request.requestId)).toMatchObject({ deviceId });
      } finally {
        await port.releaseListener();
      }
      transport.activeOwner.mockResolvedValue(undefined);
      await run(...args);
      if (command === "list") {
        expect(transport.runtime.writeJson).toHaveBeenCalledWith(
          expect.objectContaining({ pending: [expect.objectContaining({ deviceId })] }),
        );
      } else {
        expect(await getPendingDevicePairing(request.requestId)).toBeNull();
        expect(await getPairedDevice(deviceId)).toMatchObject({ scopes: ["operator.read"] });
      }
    } finally {
      await port.claim.release();
    }
  },
);

it.each(["live", "offline", "uncertain"] as const)(
  "approval fallback preserves %s Gateway ownership",
  async (mode) => {
    const pending = await requestDevicePairing({
      deviceId: "bootstrap-device",
      publicKey: "bootstrap-public-key",
      role: "operator",
      scopes: ["operator.read"],
    });
    const requestId = pending.request.requestId;
    transport.activeOwner.mockResolvedValue(
      mode === "live"
        ? {
            pid: process.pid + 1,
            port: 18789,
            ownerId: "external-gateway",
            createdAt: "2026-10-09T00:00:00.000Z",
          }
        : undefined,
    );
    transport.request.mockRejectedValue(
      mode === "live"
        ? new Error(`device pairing required (requestId: ${requestId})`)
        : unavailable(mode === "uncertain"),
    );
    const approval = run("approve", requestId, "--json");
    if (mode === "offline") {
      await approval;
      expect(await getPendingDevicePairing(requestId)).toBeNull();
      expect(await getPairedDevice("bootstrap-device")).toMatchObject({
        scopes: ["operator.read"],
      });
      expect(transport.runtime.writeJson).toHaveBeenCalledWith(
        expect.objectContaining({ requestId }),
      );
    } else {
      await expect(approval).rejects.toThrow(
        mode === "live" ? "stop the Gateway" : "Gateway not reachable",
      );
      expect(await getPendingDevicePairing(requestId)).toMatchObject({
        deviceId: "bootstrap-device",
      });
      expect(await getPairedDevice("bootstrap-device")).toBeNull();
      expect(transport.runtime.writeJson).not.toHaveBeenCalled();
    }
  },
);
