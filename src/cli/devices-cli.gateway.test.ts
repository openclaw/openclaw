import { createServer } from "node:net";
import { expectDefined } from "@openclaw/normalization-core";
import { Command } from "commander";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { markHelloSentSuppliedTokenAlone } from "../../packages/gateway-client/src/hello-auth-evidence.js";
import { prepareStartupClientCredentials } from "../commands/startup-client-credentials.js";
import { resetConfigRuntimeState } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.js";
import type { GatewayClientOptions } from "../gateway/client.js";
import type { DevicePairingList } from "../gateway/device-pairing-list.types.js";
import { authorizeOperatorScopesForMethod } from "../gateway/method-scopes.js";
import { NodeRegistry } from "../gateway/node-registry.js";
import { deviceHandlers } from "../gateway/server-methods/devices.js";
import type { GatewayRequestHandlerOptions } from "../gateway/server-methods/types.js";
import { GatewayTransportError } from "../gateway/transport-error.js";
import { resetDatabaseEngineSelectionForTest } from "../infra/database-engine/context.test-support.js";
import {
  loadDeviceAuthToken,
  loadOriginDeviceToken,
  storeDeviceAuthToken,
  storeOriginDeviceToken,
} from "../infra/device-auth-store.js";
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
  rejectDevicePairing,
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

type WriteJson = (output: DevicePairingList & Record<string, unknown>) => void;
const transport = vi.hoisted(() => ({
  request:
    vi.fn<
      (scopes: string[], method: string, params: Record<string, unknown>) => Promise<unknown>
    >(),
  runtime: { log: vi.fn(), error: vi.fn(), writeJson: vi.fn<WriteJson>(), exit: vi.fn() },
  activeOwner: vi.fn<() => Promise<GatewayLockIdentity | undefined>>(),
  readConfig: vi.fn<() => OpenClawConfig>(),
  authMethod: vi.fn<() => "device-token" | "tailscale" | undefined>(),
  adminReply: {} as {
    method?: "device-token" | "tailscale";
    scopes?: string[];
  },
  tokens: [] as Array<string | undefined>,
  roleAllowsAdmin: undefined as boolean | undefined,
  identityScopes: [] as string[],
  tokenless: false,
  granted: [] as string[],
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
    constructor(private readonly options: GatewayClientOptions) {}
    start() {
      transport.tokens.push(this.options.token);
      const reply = this.options.scopes?.includes("operator.admin") ? transport.adminReply : {};
      const method = reply.method ?? transport.authMethod();
      const asked = reply.scopes ?? this.options.scopes ?? [];
      transport.granted = [...new Set([...asked, ...transport.identityScopes])];
      this.options.onHelloOk?.(
        markIfSupplied(this.options.token, {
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
            method,
            role: "operator",
            scopes: transport.granted,
            ...(method === "device-token" && !transport.tokenless
              ? { deviceToken: "admitted-token" }
              : {}),
            ...(transport.roleAllowsAdmin === undefined
              ? {}
              : { roleAllowsAdmin: transport.roleAllowsAdmin }),
          },
          policy: { maxPayload: 1, maxBufferedBytes: 1, tickIntervalMs: 1 },
        }),
      );
    }
    async request(method: string, params: Record<string, unknown>) {
      return await transport.request(this.options.scopes ?? [], method, params);
    }
    async stopAndWait() {}
  },
}));

function markIfSupplied<T extends object>(token: string | undefined, hello: T): T {
  if (token) {
    markHelloSentSuppliedTokenAlone(hello);
  }
  return hello;
}

const roots = createSuiteTempRootTracker({ prefix: "openclaw-devices-cli-scopes-" });
const targetDeviceId = "device-1";
const warn = vi.fn();
const remoteTarget = { url: "wss://gateway.example" };
const remoteGateway: OpenClawConfig = { gateway: { mode: "remote", remote: remoteTarget } };
const requestPairing = (deviceId: string, role = "operator", scopes = ["operator.admin"]) =>
  requestDevicePairing({ deviceId, publicKey: `public-${deviceId}`, role, scopes });

beforeAll(() => roots.setup());
beforeEach(async () => {
  vi.clearAllMocks();
  transport.activeOwner.mockResolvedValue(undefined);
  transport.readConfig.mockReturnValue({ gateway: { auth: { mode: "none" } } });
  transport.authMethod.mockReturnValue(undefined);
  transport.adminReply = {};
  transport.tokens = [];
  transport.roleAllowsAdmin = undefined;
  transport.identityScopes = [];
  transport.tokenless = false;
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
      const methodAuth = authorizeOperatorScopesForMethod(method, transport.granted, params);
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
          connect: {
            scopes: transport.granted,
            device: callerDeviceId ? { id: callerDeviceId } : undefined,
          },
          ...(callerDeviceId
            ? {
                internal: { operatorDeviceTokenIdentity: { deviceId: callerDeviceId, key: "key" } },
              }
            : {}),
        },
        context: {
          nodeRegistry: new NodeRegistry(),
          logGateway: { info: vi.fn(), warn },
          broadcast: vi.fn(),
        },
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

async function storeGrantNote(scopes: string[]) {
  transport.readConfig.mockReturnValue({ gateway: { auth: { mode: "token" } } });
  const identity = await loadOrCreateDeviceIdentityAsync();
  await storeDeviceAuthToken({
    deviceId: identity.deviceId,
    role: "operator",
    token: "cli-token",
    scopes,
  });
}

const pairingOnly = ["operator.pairing"];
const everyDevice = ["caller", targetDeviceId];
const own = ["caller"];
type Admitted = "device-token" | "tailscale" | undefined;
it.each<[string, Admitted, string[] | undefined, string[], string[][], string[]]>([
  ["an admin device", "device-token", admin, admin, [pairingOnly, ["operator.admin"]], everyDevice],
  ["a pairing device", "device-token", pairingRead, pairingRead, [pairingOnly], own],
  ["a stale admin note", "device-token", admin, pairingRead, [pairingOnly], own],
  [
    "a narrower note than its token",
    "device-token",
    pairingRead,
    admin,
    [pairingOnly, ["operator.admin"]],
    everyDevice,
  ],
  ["Tailscale with that note", "tailscale", admin, pairingRead, [pairingOnly], everyDevice],
  ["a session with no stored grant", undefined, undefined, admin, [pairingOnly], everyDevice],
])("lists what %s may see", async (_name, method, note, tokenScopes, requests, devices) => {
  transport.authMethod.mockReturnValue(method);
  await pairOperator(targetDeviceId, admin);
  await pairOperator("caller", admin, tokenScopes);
  if (note) {
    await storeGrantNote(note);
  }
  const companion = await requestPairing("companion");
  await installTransport(method === "device-token" ? "caller" : undefined);
  await run("list", "--json");
  const [list] = expectDefined(transport.runtime.writeJson.mock.calls[0], "list output");
  expect(list.paired.map((device) => device.deviceId).toSorted()).toEqual(devices);
  expect(list.pending.map((request) => request.requestId)).toEqual(
    devices === everyDevice ? [companion.request.requestId] : [],
  );
  expect(transport.request.mock.calls.map(([scopes]) => scopes)).toEqual(requests);
  expect(transport.runtime.error).not.toHaveBeenCalled();
  transport.request.mockClear();
  transport.runtime.writeJson.mockClear();
  const latest = run("approve", "--latest", "--json");
  if (devices === everyDevice) {
    await latest;
    expect(transport.runtime.writeJson).toHaveBeenCalledWith(
      expect.objectContaining({
        selected: expect.objectContaining({ requestId: companion.request.requestId }),
      }),
    );
  } else {
    await expect(latest).rejects.toThrow("No pending device");
  }
  expect(transport.request.mock.calls.map(([scopes]) => scopes)).toEqual(requests);
  transport.request.mockClear();
  transport.runtime.writeJson.mockClear();
  const byId = run("approve", companion.request.requestId, "--json");
  if (devices === everyDevice) {
    await byId;
    expect(transport.runtime.writeJson).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: companion.request.requestId }),
    );
  } else {
    await expect(byId).rejects.toThrow("device auth denied: scope-mismatch");
  }
  expect(
    transport.request.mock.calls.flatMap(([scopes, called]) =>
      called === "device.pair.list" ? [scopes] : [],
    ),
  ).toEqual([pairingOnly]);
});

it.each(["--token", "the environment", "the config", "--token, with no token in the reply"])(
  "asks for admin on the second read when the device token comes from %s",
  async (source) => {
    transport.authMethod.mockReturnValue("device-token");
    transport.tokenless = source.endsWith("reply");
    await pairOperator(targetDeviceId, admin);
    await pairOperator("caller", admin);
    await installTransport("caller");
    await loadOrCreateDeviceIdentityAsync();
    transport.readConfig.mockReturnValue(remoteGateway);
    if (source === "the environment") {
      vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", "caller-device-token");
    } else if (source === "the config") {
      transport.readConfig.mockReturnValue({
        gateway: { mode: "remote", remote: { ...remoteTarget, token: "caller-device-token" } },
      });
    }
    const typed = source.startsWith("--token") ? ["--token", "caller-device-token"] : [];
    await run("list", "--json", ...typed);
    const [list] = expectDefined(transport.runtime.writeJson.mock.calls[0], "list output");
    expect(list.paired.map((device) => device.deviceId).toSorted()).toEqual(everyDevice);
    expect(transport.request.mock.calls.map(([scopes]) => scopes)).toEqual([
      ["operator.pairing"],
      ["operator.admin"],
    ]);
    const second = transport.tokenless ? "caller-device-token" : "admitted-token";
    expect(transport.tokens).toEqual(["caller-device-token", second]);
    expect(transport.runtime.error).not.toHaveBeenCalled();
  },
);

it("keeps the first list when the admin read is not admitted by the device token", async () => {
  transport.authMethod.mockReturnValue("device-token");
  await pairOperator(targetDeviceId, admin);
  await pairOperator("caller", admin);
  await storeGrantNote(admin);
  await installTransport("caller");
  transport.adminReply = { method: "tailscale" };
  await run("list", "--json");
  expect(transport.runtime.writeJson).toHaveBeenCalledWith(
    expect.objectContaining({ paired: [expect.objectContaining({ deviceId: "caller" })] }),
  );
  expect(transport.runtime.error).toHaveBeenCalledWith(
    expect.stringMatching(/Reason: Gateway sign-in changed between reads/u),
  );
  await expect(run("approve", "--latest", "--json")).rejects.toThrow(/no request was selected/u);
});

async function refuseAdminRead() {
  transport.authMethod.mockReturnValue("device-token");
  await pairOperator("caller", ["operator.admin"]);
  await storeGrantNote(["operator.admin"]);
  await installTransport("caller");
  const read = expectDefined(transport.request.getMockImplementation(), "installed transport");
  transport.request.mockImplementation(async (scopes, method, params) => {
    if (scopes.includes("operator.admin")) {
      throw new Error(
        "device token scope mismatch wss://user-marker:pass-marker@gateway.example\nGateway target: ws://gateway.example",
      );
    }
    return await read(scopes, method, params);
  });
}

it("keeps the first list and says why when the admin read is refused", async () => {
  await refuseAdminRead();
  await run("list", "--json");
  expect(transport.runtime.writeJson).toHaveBeenCalledWith(
    expect.objectContaining({ paired: [expect.objectContaining({ deviceId: "caller" })] }),
  );
  expect(transport.runtime.error).toHaveBeenCalledOnce();
  expect(transport.runtime.error).toHaveBeenCalledWith(
    expect.stringMatching(/shown\. Run the command again to retry\.[^]*\nReason: device token/u),
  );
  expect(transport.runtime.error).not.toHaveBeenCalledWith(
    expect.stringContaining("Gateway target"),
  );
});

it("selects nothing for approve --latest when the admin read is refused", async () => {
  await refuseAdminRead();
  await expect(run("approve", "--latest", "--json")).rejects.toThrow(
    /selected\. Run the command again to retry\. To approve a request you already know, rerun this command in the same shell with the request ID instead of --latest\.\nReason: device token scope mismatch/u,
  );
  expect(transport.runtime.writeJson).not.toHaveBeenCalled();
  expect(transport.runtime.error).not.toHaveBeenCalled();
  expect(transport.request.mock.calls.map(([scopes]) => scopes)).toEqual([
    ["operator.pairing"],
    ["operator.admin"],
  ]);
  const url = "wss://user-marker:pass-marker@gateway.example";
  const remote = ["approve", "--latest", "--url", url, "--token", "typed"];
  const error = await run(...remote, "--json").then(() => "", String);
  expect(error).toContain("no request was selected");
  await run(...remote);
  expect(transport.runtime.error).toHaveBeenCalledWith(
    expect.stringMatching(/with the request ID instead of --latest\.$/u),
  );
  expect(transport.runtime.exit).toHaveBeenCalledWith(1);
  expect(`${error}${JSON.stringify(transport.runtime.error.mock.calls)}`).not.toMatch(
    /marker|--url|devices approve/u,
  );
});

it("selects nothing on a refused admin read with the caller's own request pending", async () => {
  await refuseAdminRead();
  const ownRequest = await requestPairing("caller", "node", []);
  await run("list", "--json");
  const [list] = expectDefined(transport.runtime.writeJson.mock.calls[0], "list output");
  expect(list.pending.map((request) => request.requestId)).toEqual([ownRequest.request.requestId]);
  transport.runtime.writeJson.mockClear();
  await expect(run("approve", "--latest", "--json")).rejects.toThrow(/no request was selected/u);
  expect(transport.runtime.writeJson).not.toHaveBeenCalled();
  expect(await getPendingDevicePairing(ownRequest.request.requestId)).toMatchObject({
    deviceId: "caller",
  });
});

it("makes one read when the first sign-in is already granted admin", async () => {
  transport.authMethod.mockReturnValue("device-token");
  transport.identityScopes = ["operator.admin"];
  await loadOrCreateDeviceIdentityAsync();
  await pairOperator("caller", ["operator.admin"]);
  await installTransport("caller");
  transport.readConfig.mockReturnValue(remoteGateway);
  const companion = await requestPairing("companion");
  const url = "wss://user-marker:pass-marker@gateway.example";
  await run("approve", "--latest", "--json", "--token", "caller-device-token", "--url", url);
  expect(transport.runtime.writeJson).toHaveBeenCalledWith(
    expect.objectContaining({
      selected: expect.objectContaining({ requestId: companion.request.requestId }),
    }),
  );
  expect(transport.runtime.writeJson).toHaveBeenCalledWith(
    expect.objectContaining({
      approveCommand: expect.stringContaining("--url '<original-gateway-url>'"),
      requiresAuthFlags: { token: true, password: false, url: true },
    }),
  );
  expect(JSON.stringify(transport.runtime.writeJson.mock.calls)).not.toContain("marker");
  expect(transport.request.mock.calls.map(([scopes]) => scopes)).toEqual([["operator.pairing"]]);
  expect(transport.runtime.error).not.toHaveBeenCalled();
  vi.stubEnv("OPENCLAW_GATEWAY_URL", "wss://gateway.example");
  vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", "caller-device-token");
  vi.stubEnv("OPENCLAW_GATEWAY_PASSWORD", "unused");
  await run("approve", "--latest");
  expect(transport.runtime.error).toHaveBeenLastCalledWith(
    "Reuse the same OPENCLAW_GATEWAY_URL/OPENCLAW_GATEWAY_TOKEN/OPENCLAW_GATEWAY_PASSWORD options when rerunning.",
  );
});

it("makes one read when the caller's role does not allow admin, and still previews", async () => {
  transport.authMethod.mockReturnValue("device-token");
  transport.roleAllowsAdmin = false;
  await pairOperator("caller", ["operator.admin"]);
  await storeGrantNote(["operator.admin"]);
  await installTransport("caller");
  const ownRequest = await requestPairing("caller", "node", []);
  await run("approve", "--latest", "--json");
  expect(transport.runtime.writeJson).toHaveBeenCalledWith(
    expect.objectContaining({
      selected: expect.objectContaining({ requestId: ownRequest.request.requestId }),
    }),
  );
  expect(transport.request.mock.calls.map(([scopes]) => scopes)).toEqual([["operator.pairing"]]);
  expect(transport.runtime.error).not.toHaveBeenCalled();
});

it("uses the second reply quietly when it is granted pairing only", async () => {
  transport.authMethod.mockReturnValue("device-token");
  await loadOrCreateDeviceIdentityAsync();
  await pairOperator("caller", ["operator.admin"]);
  await installTransport("caller");
  transport.readConfig.mockReturnValue(remoteGateway);
  transport.adminReply = { scopes: ["operator.pairing"] };
  const ownRequest = await requestPairing("caller", "node", []);
  await requestPairing("companion");
  const read = expectDefined(transport.request.getMockImplementation(), "installed transport");
  transport.request.mockImplementation(async (scopes, method, params) => {
    if (scopes.includes("operator.admin")) {
      await rejectDevicePairing(ownRequest.request.requestId);
    }
    return await read(scopes, method, params);
  });
  await expect(
    run("approve", "--latest", "--json", "--token", "caller-device-token"),
  ).rejects.toThrow(/No pending device pairing requests to approve/u);
  expect(transport.request.mock.calls.map(([scopes]) => scopes)).toEqual([pairingOnly, admin]);
  expect(transport.runtime.error).not.toHaveBeenCalled();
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

it.each(["remove", "clear"] as const)(
  "%s forgets the removed primary CLI operator token without touching other credentials",
  async (operation) => {
    await withOpenClawTestState({ label: "devices-remove-cache" }, async ({ env }) => {
      await prepareStartupClientCredentials({ env });
      const identity = await loadOrCreateDeviceIdentityAsync({ env });
      const lookup = { env, deviceId: identity.deviceId, role: "operator" };
      await storeDeviceAuthToken({ ...lookup, token: "rejected-local-token" });
      await storeDeviceAuthToken({ ...lookup, role: "node", token: "retained-node-token" });
      const origin = { ...lookup, gatewayScope: "wss://another.example" };
      await storeOriginDeviceToken({ ...origin, token: "retained-origin-token" });
      await pairOperator(identity.deviceId, admin);
      await installTransport();
      await run(
        ...(operation === "remove" ? ["remove", identity.deviceId] : ["clear", "--yes"]),
        "--json",
      );
      expect(await getPairedDevice(identity.deviceId)).toBeNull();
      expect(await loadDeviceAuthToken(lookup)).toBeNull();
      expect(await loadDeviceAuthToken({ ...lookup, role: "node" })).toMatchObject({
        token: "retained-node-token",
      });
      expect(await loadOriginDeviceToken(origin)).toMatchObject({ token: "retained-origin-token" });
    });
  },
);

it.each(["other device", "explicit Gateway", "rejected removal", "replacement token"] as const)(
  "preserves local operator credentials for %s",
  async (scenario) => {
    await withOpenClawTestState({ label: "devices-remove-boundary" }, async ({ env }) => {
      await prepareStartupClientCredentials({ env });
      const identity = await loadOrCreateDeviceIdentityAsync({ env });
      const lookup = { env, deviceId: identity.deviceId, role: "operator" };
      await storeDeviceAuthToken({ ...lookup, token: "captured-token" });
      const target = scenario === "other device" ? "another-device" : identity.deviceId;
      await pairOperator(target, admin);
      await installTransport();
      const dispatch = expectDefined(
        transport.request.getMockImplementation(),
        "installed transport",
      );
      transport.request.mockImplementation(async (...args) => {
        if (args[1] === "device.pair.remove") {
          if (scenario === "rejected removal") {
            throw new Error("synthetic removal denied");
          }
          if (scenario === "replacement token") {
            await storeDeviceAuthToken({ ...lookup, token: "replacement-token" });
          }
        }
        return await dispatch(...args);
      });
      const removal = run(
        "remove",
        target,
        "--json",
        ...(scenario === "explicit Gateway"
          ? ["--url", "ws://127.0.0.1:18789", "--token", "synthetic-gateway-token"]
          : []),
      );
      if (scenario === "rejected removal") {
        await expect(removal).rejects.toThrow("synthetic removal denied");
      } else {
        await removal;
      }
      expect(await loadDeviceAuthToken(lookup)).toMatchObject({
        token: scenario === "replacement token" ? "replacement-token" : "captured-token",
      });
    });
  },
);
