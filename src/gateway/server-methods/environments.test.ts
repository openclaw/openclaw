import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  ErrorCodes,
  type EnvironmentsListResult,
} from "../../../packages/gateway-protocol/src/index.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { readDevicePairingNodeSnapshot } from "../../infra/device-pairing-store-readonly.js";
import { NODE_RUNNER_UPDATE_REQUIRED_ISSUE } from "../../infra/node-runner-inventory.js";
import { NODE_DESKTOP_STREAM_COMMAND } from "../../shared/node-desktop-stream.js";
import * as rfbProbe from "../desktop/rfb-probe.js";
import { collectNodeCatalogRuntimeState } from "../node-registry-private.js";
import { NodeRegistry } from "../node-registry.js";
import { makeClient } from "../node-registry.test-helpers.js";
import { summarizeWorkerEnvironment } from "../worker-environments/environment-summary.js";
import { collectNodeBootstrapDependencyTargets } from "../worker-environments/node-bootstrap-dependencies.js";
import {
  callEnvironmentMethod as call,
  createDevicePairingNodeSnapshot,
  invokeEnvironment as invoke,
  mockContext,
  nodeCatalogState,
  pairedInventory,
  pairedNodeDevice,
  workerRecord,
  workerService,
} from "./environments.test-support.js";
import { registerWorkerInferenceEnvironmentTests } from "./environments.worker-inference.suite.js";

vi.mock("../../infra/device-pairing-store-readonly.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/device-pairing-store-readonly.js")>()),
  readDevicePairingNodeSnapshot: vi.fn(),
}));

vi.mock("../../plugins/worker-profile-suggestions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/worker-profile-suggestions.js")>()),
  resolveSuggestedWorkerProfiles: vi.fn(async () => []),
}));

vi.mock("../node-registry-private.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../node-registry-private.js")>()),
  collectNodeCatalogRuntimeState: vi.fn(),
}));

vi.mock("../worker-environments/node-bootstrap-dependencies.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../worker-environments/node-bootstrap-dependencies.js")
  >()),
  collectNodeBootstrapDependencyTargets: vi.fn(),
}));

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const NOW = 10_000;
const workerId = { environmentId: "worker-1" };
const createParams = { profileId: "development", idempotencyKey: "request-1" };
function rejectService(code: string, detail: string) {
  return vi.fn(async () => {
    throw Object.assign(new Error(detail), { code });
  });
}
function expectFailure(response: unknown[], code: string, message: string) {
  expect(response[0]).toBe(false);
  expect(response[2]).toEqual({ code, message });
}
let runtimeState: ReturnType<typeof collectNodeCatalogRuntimeState>;

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  runtimeState = nodeCatalogState();
  vi.mocked(collectNodeCatalogRuntimeState).mockReturnValue(runtimeState);
  vi.mocked(readDevicePairingNodeSnapshot).mockResolvedValue(pairedInventory());
});

afterEach(() => vi.restoreAllMocks());

registerWorkerInferenceEnvironmentTests((prefix) => tempDirs.make(prefix));

it("probes disabled host setup only when requested without advertising or granting desktop access", async () => {
  const probe = vi.spyOn(rfbProbe, "probeRfbServer").mockResolvedValue({
    kind: "rfb",
    securityTypes: [30],
  });
  const [defaultOk, defaultPayload] = await call("environments.list", {});
  expect(defaultOk).toBe(true);
  expect(probe).not.toHaveBeenCalled();
  expect(defaultPayload).not.toHaveProperty("environments.0.desktopSetup");

  const [profilesOk, profilesPayload] = await call("environments.list", {
    projection: "profiles",
    includeDesktopSetup: true,
  });
  expect(profilesOk).toBe(true);
  expect(profilesPayload).toEqual({ environments: [] });
  expect(probe).not.toHaveBeenCalled();

  const [setupOk, setupPayload] = await call("environments.list", {
    includeDesktopSetup: true,
  });
  expect(setupOk).toBe(true);
  expect(setupPayload).toHaveProperty("environments.0.desktopSetup", { state: "ready" });
  expect(setupPayload).not.toHaveProperty("environments.0.desktop");
  expect(setupPayload).not.toHaveProperty("environments.1.desktopSetup");

  const observe = vi.fn();
  const result = await invoke(
    "desktop.observe",
    { source: { kind: "host" } },
    { ...mockContext(), hostDesktopService: { observe } },
  );
  expect(result[0]).toBe(false);
  expect(observe).not.toHaveBeenCalled();
});

it("projects live and offline node facts consistently through list and status", async () => {
  const probe = vi.spyOn(rfbProbe, "probeRfbServer");
  runtimeState.sessionHostNodeIds.add("node-live");
  runtimeState.workerSlotsByNodeId.set("node-live", { total: 2, available: 1 });
  runtimeState.workerBundleByNodeId.set("node-live", {
    status: "installed",
    version: "2026.8.9",
  });
  runtimeState.issuesByNodeId.set("node-live", [NODE_RUNNER_UPDATE_REQUIRED_ISSUE]);
  vi.mocked(readDevicePairingNodeSnapshot).mockResolvedValue(
    createDevicePairingNodeSnapshot([
      pairedNodeDevice("node-live", { commands: ["system.run"] }),
      pairedNodeDevice("node-never"),
      pairedNodeDevice(
        "node-lost",
        {
          displayName: "Lost Node",
          caps: ["screen"],
          commands: ["camera.snap"],
          sessionHost: true,
          lastConnectedAtMs: 1_000,
          lastDisconnectedAtMs: 4_000,
        },
        { lastSeenAtMs: 3_000, lastSeenReason: "silent_push" },
      ),
    ]),
  );
  const context = {
    ...mockContext(),
    getRuntimeConfig: () => ({
      desktop: { host: { enabled: true } },
      gateway: { nodes: { commands: { allow: [NODE_DESKTOP_STREAM_COMMAND] } } },
    }),
    nodeRegistry: Object.assign(new NodeRegistry(), {
      listConnectedForPairingStates: () => [
        {
          nodeId: "node-live",
          connId: "conn-live",
          client: { invalidated: false },
          displayName: "Live Node",
          platform: "ios",
          caps: ["camera"],
          commands: ["system.run"],
          connectedAtMs: 123,
          desktopAvailability: { state: "locked" },
        },
        {
          nodeId: "node-desktop",
          connId: "conn-desktop",
          client: { invalidated: false },
          platform: "linux",
          deviceFamily: "Linux",
          caps: [],
          commands: [NODE_DESKTOP_STREAM_COMMAND],
          connectedAtMs: 123,
        },
      ],
    }),
  };
  const [ok, payload] = await invoke("environments.list", { includeDesktopSetup: true }, context);
  expect(ok).toBe(true);
  const { environments }: EnvironmentsListResult = payload;
  const find = (id: string) => environments.find((entry) => entry.id === id);
  expect(find("gateway")).toMatchObject({ type: "local", desktop: true, sessionHost: true });
  expect(probe).not.toHaveBeenCalled();
  expect(find("gateway")).not.toHaveProperty("desktopSetup");
  expect(find("node:node-live")).toMatchObject({
    status: "available",
    platform: "ios",
    sessionHost: true,
    trust: "persistent",
    capabilities: ["camera", "system.run"],
    lastConnectedAtMs: 123,
    lastSeenAtMs: 123,
    lastSeenReason: "connect",
    desktopAvailability: { state: "locked" },
    workerSlots: { total: 2, available: 1 },
    workerBundle: { status: "installed", version: "2026.8.9" },
    issues: [NODE_RUNNER_UPDATE_REQUIRED_ISSUE],
  });
  expect(find("node:node-desktop")).toHaveProperty("desktop", true);
  expect(find("node:node-never")).toMatchObject({ status: "unavailable", sessionHost: false });
  expect(find("node:node-never")).not.toHaveProperty("lastConnectedAtMs");
  expect(find("node:node-lost")).toMatchObject({
    status: "unavailable",
    sessionHost: true,
    lastConnectedAtMs: 1_000,
    lastDisconnectedAtMs: 4_000,
    lastSeenAtMs: 3_000,
    lastSeenReason: "silent_push",
    capabilities: ["camera.snap", "screen"],
  });
  for (const entry of environments.filter((candidate) => candidate.id !== "node:node-live")) {
    expect(entry).not.toHaveProperty("desktopAvailability");
    expect(entry).not.toHaveProperty("workerSlots");
    expect(entry).not.toHaveProperty("issues");
  }
  expect(find("node:node-live")).not.toHaveProperty("desktop");
  expect(find("node:node-lost")).not.toHaveProperty("desktop");
  for (const environmentId of ["node:node-live", "node:node-lost"]) {
    expect(await invoke("environments.status", { environmentId }, context)).toEqual([
      true,
      find(environmentId),
      undefined,
    ]);
  }
});

it("explains systems a saved profile cannot start", async () => {
  const systems = [
    { id: "linux", label: "Linux", default: true },
    { id: "macos", label: "macOS" },
    { id: "windows/normal", label: "Windows" },
  ];
  const platforms: Record<string, string> = {
    linux: "linux",
    macos: "darwin",
    "windows/normal": "win32",
  };
  const service = workerService({
    listOperatingSystems: vi.fn(async (id) => (id === "aws" ? systems : undefined)),
    supportsExecutionMode: vi.fn(() => true),
    resolveNodeRuntimeTarget: vi.fn((_id, _machineClass, os) => ({ platform: platforms[os!]! })),
    sandboxExecTargetError: vi.fn((_id, _machineClass, os) =>
      os === "windows/normal" ? "native Windows is unsupported" : undefined,
    ),
  });
  const reasons = async (runtimeId?: string) => {
    const [ok, payload] = await call(
      "environments.list",
      { projection: "profiles", ...(runtimeId ? { runtimeId } : {}) },
      { service, scopes: ["operator.admin"] },
    );
    expect(ok).toBe(true);
    const profiles = (payload as EnvironmentsListResult).profiles ?? [];
    return profiles
      .find((profile) => profile.id === "aws")!
      .operatingSystems!.map((system) => system.disabledReason);
  };
  vi.mocked(collectNodeBootstrapDependencyTargets).mockResolvedValue([
    { platform: "linux", arch: "x64", root: "/fixture", prefix: "" },
    { platform: "win32", arch: "x64", root: "/fixture", prefix: "" },
  ]);
  vi.mocked(collectNodeBootstrapDependencyTargets).mockClear();
  expect(await reasons("openclaw")).toEqual([
    undefined,
    expect.stringContaining("no bundled runtime for macOS"),
    expect.stringContaining("native Windows"),
  ]);
  expect(collectNodeBootstrapDependencyTargets).toHaveBeenCalledOnce();
  expect(await reasons()).toEqual([
    undefined,
    expect.stringContaining("no bundled runtime for macOS"),
    undefined,
  ]);
});

it("discovers profile catalogs independently of inventories and preserves provider identity", async () => {
  const machine = { id: "standard", label: "Standard" };
  const systems = [
    { id: "os-a", label: "OS A", default: true },
    { id: "os-b", label: "OS B" },
  ];
  const service = workerService({
    readProviderDisplayId: vi.fn((id) => (id === "aws" ? "azure" : undefined)),
    listMachineOptions: vi.fn(async (id) => (id === "aws" ? [machine] : undefined)),
    listOperatingSystems: vi.fn(async (id) => (id === "aws" ? systems : [systems[0]!])),
    supportsExecutionMode: vi.fn((id, mode) => id === "aws" || mode === "remote-exec"),
  });
  vi.mocked(readDevicePairingNodeSnapshot).mockClear();
  const [ok, payload] = await call(
    "environments.list",
    { projection: "profiles", includePreparedDetails: true },
    { service, scopes: ["operator.admin"] },
  );
  expect(ok).toBe(true);
  expect(payload).toEqual({
    environments: [],
    dispatchableProfileIds: ["aws", "zeta"],
    profiles: [
      {
        id: "aws",
        providerId: "crabbox",
        providerDisplayId: "azure",
        executionMode: "worker-turn",
        executionModes: ["worker-turn", "remote-exec"],
        machines: [machine],
        operatingSystems: systems,
        readyWorkers: 1,
      },
      {
        id: "zeta",
        providerId: "static-ssh",
        executionMode: "remote-exec",
        executionModes: ["remote-exec"],
        readyWorkers: 1,
      },
    ],
  });
  expect(service.list).not.toHaveBeenCalled();
  expect(service.readPreparedPoolSummary).not.toHaveBeenCalled();
  expect(readDevicePairingNodeSnapshot).not.toHaveBeenCalled();
  expect(service.create).not.toHaveBeenCalled();
});

it("returns ready devices while cloud profile discovery is pending", async () => {
  const discovery = Promise.withResolvers<undefined>();
  const started = Promise.withResolvers<void>();
  const service = workerService({
    listMachineOptions: vi.fn(() => {
      started.resolve();
      return discovery.promise;
    }),
    listOperatingSystems: vi.fn(() => discovery.promise),
  });
  runtimeState.sessionHostNodeIds.add("node-live");
  runtimeState.workerSlotsByNodeId.set("node-live", { total: 2, available: 1 });
  let cloudSettled = false;
  const cloudRead = call(
    "environments.list",
    { projection: "profiles" },
    { service, scopes: ["operator.read"] },
  ).finally(() => {
    cloudSettled = true;
  });
  try {
    await Promise.race([
      started.promise,
      cloudRead.then(() => {
        throw new Error("Cloud discovery completed before reading provider metadata");
      }),
    ]);
    const [ok, payload] = await call(
      "environments.list",
      { includeProfiles: false },
      { service, scopes: ["operator.read"] },
    );
    expect(ok).toBe(true);
    expect(payload.environments).toContainEqual(
      expect.objectContaining({
        id: "node:node-live",
        status: "available",
        sessionHost: true,
        workerSlots: { total: 2, available: 1 },
      }),
    );
    expect(payload).not.toHaveProperty("profiles");
    expect(cloudSettled).toBe(false);
  } finally {
    discovery.resolve(undefined);
    await cloudRead;
  }
});

it.each([
  ["failed", "static-ssh", "node-live", false],
  ["orphaned", "static-ssh", undefined, true],
  ["destroyed", "static-ssh", "node-live", true],
  ["ready", "device", "node-live", true],
] as const)(
  "preserves pairing ownership for %s %s workers bound to %s",
  async (state, providerId, nodeDeviceId, visible) => {
    const service = workerService({
      list: vi.fn(() => [
        workerRecord({ state, providerId, nodeDeviceId, error: "provider failure" }),
      ]),
    });
    const [ok, payload] = await call("environments.list", {}, { service });
    expect(ok).toBe(true);
    const { environments } = payload as EnvironmentsListResult;
    expect(environments.some((entry) => entry.id === "node:node-live")).toBe(visible);
    const worker = environments.find((entry) => entry.id === "worker-1");
    if (state === "failed" || state === "orphaned") {
      expect(worker).toMatchObject({ status: "error", worker: { error: "provider failure" } });
    } else {
      expect(worker?.worker).not.toHaveProperty("error");
      expect(worker?.status).toBe(state === "ready" ? "available" : "unavailable");
    }
  },
);

it("advertises a ready reserve only while its node is connected through list and status", async ({
  onTestFinished,
}) => {
  const record = workerRecord({
    nodeDeviceId: "prepared-node",
    preparation: {
      purpose: "reserve",
      key: "a".repeat(64),
      demandAtMs: 1,
      expiresAtMs: Number.MAX_SAFE_INTEGER,
      consumedAtMs: null,
    },
  });
  const service = workerService({ list: () => [record], get: () => record });
  const context = mockContext(service);
  const connect = () =>
    context.nodeRegistry.register(makeClient("prepared-conn", "prepared-node"), {
      pairingIdentity: "prepared-pairing",
    });
  onTestFinished(() => {
    context.nodeRegistry.unregister("prepared-conn");
  });
  connect();
  for (const connected of [true, false, true]) {
    if (!connected) {
      context.nodeRegistry.unregister("prepared-conn");
    } else if (!context.nodeRegistry.get("prepared-node")) {
      connect();
    }
    const [listOk, list] = await invoke("environments.list", {}, context);
    const [statusOk, status] = await invoke("environments.status", workerId, context);
    expect(listOk).toBe(true);
    expect(statusOk).toBe(true);
    for (const summary of [
      (list as EnvironmentsListResult).environments.find(
        (entry) => entry.id === record.environmentId,
      ),
      status,
    ]) {
      expect(summary).toMatchObject({
        status: connected ? "available" : "unavailable",
        worker: {
          state: "ready",
          ...(connected ? {} : { error: expect.stringContaining("node is not connected") }),
        },
        preparation: { purpose: "reserve" },
      });
      if (connected) {
        expect(summary).not.toHaveProperty("worker.error");
      }
    }
  }
});

it("reports unreadable worker ids without hiding healthy environments or advertising unconfirmed nodes", async () => {
  const service = workerService({
    listForDisplay: () => ({
      environments: [workerRecord()],
      unreadable: [
        {
          kind: "unreadable",
          environmentId: "worker-corrupt",
          reason: "Saved environment JSON is malformed.",
        },
      ],
    }),
    readPreparedPoolSummary: () => {
      throw new Error("incomplete inventory");
    },
  });
  const [ok, payload] = await call(
    "environments.list",
    { includePreparedDetails: true },
    { service, scopes: ["operator.admin"] },
  );
  expect(ok).toBe(true);
  const { environments, preparedPool } = payload as EnvironmentsListResult;
  expect(environments.map((row) => row.id)).toEqual(["gateway", "worker-1", "worker-corrupt"]);
  expect(environments.at(-1)).toMatchObject({
    status: "error",
    label: expect.stringMatching(/worker-corrupt.*malformed.*repair/),
  });
  expect(environments.at(-1)).not.toHaveProperty("worker");
  expect(preparedPool).toBeUndefined();
});

it.each([
  ["environments.list", {}, "list", "Error: environment inventory unavailable"],
  [
    "environments.status",
    { environmentId: "node:node-live" },
    "list",
    "Error: environment inventory unavailable",
  ],
  ["environments.status", { environmentId: "missing" }, "get", "environment status unavailable"],
] as const)(
  "fails closed and redacts %s %j read failures",
  async (method, params, reader, message) => {
    const secret = "private SecretRef and database path";
    const service = workerService({
      [reader]: vi.fn(() => {
        throw new Error(secret);
      }),
    });
    const result = await call(method, params, { service });
    expect(result).toEqual([false, undefined, { code: ErrorCodes.UNAVAILABLE, message }]);
    expect(JSON.stringify(result)).not.toContain(secret);
  },
);

it("projects trust from recorded worker isolation without guessing unknown leases", () => {
  expect(summarizeWorkerEnvironment(workerRecord({ sharedHost: true }), NOW).trust).toBe(
    "persistent",
  );
  expect(summarizeWorkerEnvironment(workerRecord({ sharedHost: null }), NOW)).not.toHaveProperty(
    "trust",
  );
});

it.each([
  ["environments.status", { environmentId: "missing" }, "unknown environmentId"],
  ["environments.create", createParams, "cloud worker environments are not configured"],
] as const)("rejects %s without a configured target", async (method, params, message) => {
  expectFailure(await call(method, params), ErrorCodes.INVALID_REQUEST, message);
});

it("creates a worker from a configured profile", async () => {
  const createWithRequest = vi.fn(async () =>
    workerRecord({ desktopAvailable: true, desktopApps: ["browser", "terminal"] }),
  );
  const service = workerService({ createWithRequest });
  const [ok, payload] = await call("environments.create", createParams, { service });

  expect(ok).toBe(true);
  expect(createWithRequest).toHaveBeenCalledWith({
    ...createParams,
    provisionSource: { kind: "unavailable" },
    beforeProvision: expect.any(Function),
  });
  expect(payload).toMatchObject({
    id: "worker-1",
    type: "worker",
    desktop: true,
    worker: {
      providerId: "static-ssh",
      state: "ready",
      desktop: true,
      desktopApps: ["browser", "terminal"],
    },
  });
});

it("hides provider failure details when worker creation fails", async () => {
  const service = workerService({
    createWithRequest: rejectService("provider_failure", "private endpoint details"),
  });
  expectFailure(
    await call("environments.create", createParams, { service }),
    ErrorCodes.UNAVAILABLE,
    "worker environment creation failed",
  );
});

it.each(["worker.desktop.launch", "desktop.launch"] as const)(
  "%s launches only a closed advertised desktop app and returns readiness",
  async (method) => {
    const service = workerService();
    const { launchDesktopApp } = service;
    const target =
      method === "desktop.launch"
        ? { source: { kind: "environment", environmentId: "worker-1" } }
        : { environmentId: "worker-1" };
    const result = await invoke(method, { ...target, app: "browser" }, mockContext(service));

    expect(result).toEqual([true, { app: "browser", status: "ready" }, undefined]);
    expect(launchDesktopApp).toHaveBeenCalledExactlyOnceWith(
      { environmentId: "worker-1", app: "browser" },
      expect.any(Function),
    );
    const rejected = await invoke(method, { ...target, app: "editor" }, mockContext(service));
    expect(rejected[0]).toBe(false);
    expect(launchDesktopApp).toHaveBeenCalledOnce();
  },
);

it.each([
  ["observe", "invalid_state", ErrorCodes.INVALID_REQUEST, "environment has no desktop"],
  ["observe", "provider_failure", ErrorCodes.UNAVAILABLE, "worker desktop observe unavailable"],
  ["launch", "desktop_app_not_found", ErrorCodes.INVALID_REQUEST, "actionable launcher error"],
  ["launch", "unsupported_platform", ErrorCodes.INVALID_REQUEST, "actionable launcher error"],
  ["launch", "launcher_failure", ErrorCodes.UNAVAILABLE, "actionable launcher error"],
  [
    "launch",
    "provider_failure",
    ErrorCodes.UNAVAILABLE,
    "worker desktop app launch unavailable; try again",
  ],
] as const)(
  "maps desktop %s %s errors without exposing runtime details",
  async (operation, code, rpcCode, message) => {
    const reject = rejectService(
      code,
      code === "provider_failure" ? "private SSH detail" : message,
    );
    const service = workerService(
      operation === "observe" ? { observeDesktop: reject } : { launchDesktopApp: reject },
    );
    expect(
      await call(
        `worker.desktop.${operation}`,
        { ...workerId, ...(operation === "launch" ? { app: "browser" } : {}) },
        { service },
      ),
    ).toEqual([false, undefined, { code: rpcCode, message }]);
  },
);

it("rejects raw destruction of a session-attached worker", async () => {
  const message = "Attached cloud workers must be stopped through sessions.reclaim";
  const service = workerService({ destroyUnattached: rejectService("invalid_state", message) });
  expectFailure(
    await call("environments.destroy", workerId, { service }),
    ErrorCodes.INVALID_REQUEST,
    message,
  );
});

it("logs best-effort forced teardown errors without failing the call", async () => {
  const service = workerService();
  const forceDestroyEnvironment = vi.fn(
    async (_environmentId: string, onCleanupError?: (error: unknown) => void) => {
      onCleanupError?.(new Error("provider stop remains pending"));
      return workerRecord({ state: "destroying" });
    },
  );
  const context = mockContext(
    service,
    vi.fn(async () => {}),
    forceDestroyEnvironment,
  );
  expect(await invoke("environments.destroy", { ...workerId, force: true }, context)).toEqual([
    true,
    expect.objectContaining({ worker: expect.objectContaining({ state: "destroying" }) }),
    undefined,
  ]);
  expect(context.logGateway.warn).toHaveBeenCalledWith(
    "worker environment forced teardown cleanup failed: Error: provider stop remains pending",
  );
  expect(forceDestroyEnvironment).toHaveBeenCalledExactlyOnceWith(
    "worker-1",
    expect.any(Function),
    expect.any(Function),
  );
  expect(service.destroy).not.toHaveBeenCalled();
  expect(service.destroyUnattached).not.toHaveBeenCalled();
});

it("preserves destroyed worker success when placement reconciliation fails", async () => {
  const service = workerService();
  const reconcileActive = vi.fn(async () => {
    throw new Error("temporary reconciliation failure");
  });

  const [ok, payload] = await call("environments.destroy", workerId, {
    service,
    reconcileActive,
  });

  expect(ok).toBe(true);
  expect(payload).toMatchObject({ worker: { state: "destroyed" } });
  expect(reconcileActive).toHaveBeenCalledExactlyOnceWith("worker-1");
  expect(service.destroyUnattached).toHaveBeenCalledBefore(reconcileActive);
});

const request = { profileId: "development", projectPath: "/projects/app" };

it("rejects invalid params before preparation", async () => {
  const service = workerService();
  const [ok, , error] = await call(
    "environments.prepare",
    { profileId: "development" },
    { service },
  );
  expect(ok).toBe(false);
  expect(error).toMatchObject({ code: ErrorCodes.INVALID_REQUEST });
  expect(service.prepare).not.toHaveBeenCalled();
});

it("returns the admitted preparation", async () => {
  const result = { environmentId: "worker-1", preparationKey: "project-key", reused: true };
  const prepare = vi.fn(async () => result);
  expect(
    await call("environments.prepare", request, { service: workerService({ prepare }) }),
  ).toEqual([true, result, undefined]);
  expect(prepare).toHaveBeenCalledExactlyOnceWith(request, expect.any(Function));
});

it.each([
  ["profile_not_found", ErrorCodes.INVALID_REQUEST, "unknown worker profile"],
  ["invalid_profile", ErrorCodes.INVALID_REQUEST, "profile cannot prepare projects"],
  ["invalid_project", ErrorCodes.INVALID_REQUEST, "project must be a local Git checkout"],
  ["capacity", ErrorCodes.UNAVAILABLE, "prepared worker pool is full"],
])("preserves actionable %s errors", async (code, rpcCode, message) => {
  const service = workerService({ prepare: rejectService(code, message) });
  expect(await call("environments.prepare", request, { service })).toEqual([
    false,
    undefined,
    { code: rpcCode, message, details: { code } },
  ]);
});

it("uses the host source owner's native setup projection without a VNC probe", async () => {
  const probe = vi.spyOn(rfbProbe, "probeRfbServer");
  const native = { state: "ready", transport: "native" } as const;
  const inspectSetup = vi.fn(async () => native);
  const context = { ...mockContext(), hostDesktopService: { inspectSetup } };
  const [, listed] = await invoke("environments.list", {}, context);
  expect(listed).not.toHaveProperty("environments.0.desktopSetup");
  expect(inspectSetup).not.toHaveBeenCalled();
  const result = await invoke("environments.list", { includeDesktopSetup: true }, context);
  expect(result[0]).toBe(true);
  expect(result[1]).toHaveProperty("environments.0.desktopSetup", native);
  expect(result[1]).not.toHaveProperty("environments.0.desktop");
  expect(inspectSetup).toHaveBeenCalledOnce();
  expect(probe).not.toHaveBeenCalled();
});
