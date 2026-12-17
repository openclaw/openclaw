import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { createFileSessionStore } from "acpx/runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { OpenKeyedStoreOptions } from "openclaw/plugin-sdk/plugin-state-runtime";
import {
  createPluginStateKeyedStoreForTests,
  resetPluginStateStoreForTests,
} from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { closeOpenClawStateDatabaseAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import {
  resolvePreferredOpenClawTmpDir,
  tempWorkspace,
  type TempWorkspace,
} from "openclaw/plugin-sdk/temp-path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stateMigrations } from "../doctor-contract-api.js";
import { createEmptyAcpxKeyedStore } from "./empty-keyed-store.test-support.js";
import { AcpxRuntime } from "./runtime.js";

type CleanupResult = Awaited<
  ReturnType<(typeof import("./process-reaper.js"))["cleanupOpenClawOwnedAcpxProcessTree"]>
>;

const { runtimeRegistry } = vi.hoisted(() => ({
  runtimeRegistry: new Map<string, { runtime: unknown; healthy?: () => boolean }>(),
}));
const { availableParallelismMock } = vi.hoisted(() => ({
  availableParallelismMock: vi.fn(() => 4),
}));
const { prepareAcpxCodexAuthConfigMock } = vi.hoisted(() => ({
  prepareAcpxCodexAuthConfigMock: vi.fn(
    async ({ pluginConfig }: { pluginConfig: unknown }) => pluginConfig,
  ),
}));
const { cleanupOpenClawOwnedAcpxProcessTreeMock } = vi.hoisted(() => ({
  cleanupOpenClawOwnedAcpxProcessTreeMock: vi.fn(
    async (
      _params: Parameters<
        (typeof import("./process-reaper.js"))["cleanupOpenClawOwnedAcpxProcessTree"]
      >[0],
    ): Promise<CleanupResult> => ({
      terminatedPids: [],
    }),
  ),
}));
const { cleanupOpenClawOwnedAcpxPendingLeaseMock } = vi.hoisted(() => ({
  cleanupOpenClawOwnedAcpxPendingLeaseMock: vi.fn(async (): Promise<CleanupResult> => ({
    terminatedPids: [],
    skippedReason: "missing-root",
  })),
}));
const { reapStaleOpenClawOwnedAcpxOrphansMock } = vi.hoisted(() => ({
  reapStaleOpenClawOwnedAcpxOrphansMock: vi.fn(async (): Promise<CleanupResult> => ({
    terminatedPids: [],
  })),
}));
const { acpxRuntimeConstructorMock, createAgentRegistryMock, createFileSessionStoreMock } =
  vi.hoisted(() => ({
    acpxRuntimeConstructorMock:
      vi.fn<
        (
          options: ConstructorParameters<typeof AcpxRuntime>[0],
        ) => Pick<AcpxRuntime, "doctor" | "shutdown" | "isHealthy">
      >(),
    createAgentRegistryMock: vi.fn(() => ({})),
    createFileSessionStoreMock: vi.fn(() => ({})),
  }));

vi.mock("../runtime-api.js", () => ({
  getAcpRuntimeBackend: (id: string) => runtimeRegistry.get(id),
}));

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  availableParallelism: availableParallelismMock,
}));

vi.mock("acpx/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("acpx/runtime")>();
  return { ...actual, createFileSessionStore: vi.fn(actual.createFileSessionStore) };
});

vi.mock("./runtime.js", () => ({
  ACPX_BACKEND_ID: "acpx",
  AcpxRuntime: acpxRuntimeConstructorMock,
  createAgentRegistry: createAgentRegistryMock,
  createFileSessionStore: createFileSessionStoreMock,
}));

vi.mock("./codex-auth-bridge.js", () => ({
  prepareAcpxCodexAuthConfig: prepareAcpxCodexAuthConfigMock,
}));

vi.mock("./process-reaper.js", () => ({
  cleanupOpenClawOwnedAcpxPendingLease: cleanupOpenClawOwnedAcpxPendingLeaseMock,
  cleanupOpenClawOwnedAcpxProcessTree: cleanupOpenClawOwnedAcpxProcessTreeMock,
  reapStaleOpenClawOwnedAcpxOrphans: reapStaleOpenClawOwnedAcpxOrphansMock,
}));

import { getAcpRuntimeBackend } from "../runtime-api.js";
import type { OpenClawPluginServiceContext } from "../runtime-api.js";
import {
  ACPX_PROBE_LEASE_SESSION_KEY,
  openAcpxProcessLeaseStateStore,
  type AcpxProcessLease,
} from "./process-lease.js";
import { createAcpxRuntimeService as createRealAcpxRuntimeService } from "./service.js";
import {
  ACPX_GATEWAY_INSTANCE_KEY,
  ACPX_GATEWAY_INSTANCE_MAX_ENTRIES,
  ACPX_GATEWAY_INSTANCE_NAMESPACE,
  type AcpxGatewayInstanceRecord,
} from "./state.js";

let testWorkspace: TempWorkspace;

beforeEach(async () => {
  acpxRuntimeConstructorMock.mockReset();
  acpxRuntimeConstructorMock.mockImplementation(function MockAcpxRuntime() {
    return createMockRuntime();
  });
  testWorkspace = await tempWorkspace({
    rootDir: resolvePreferredOpenClawTmpDir(),
    prefix: "openclaw-acpx-service-",
  });
});

afterEach(async () => {
  await closeOpenClawStateDatabaseAsync();
  resetPluginStateStoreForTests();
  runtimeRegistry.clear();
  vi.clearAllMocks();
  availableParallelismMock.mockReturnValue(4);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await testWorkspace.cleanup();
});

function createServiceContext(workspaceDir: string): OpenClawPluginServiceContext {
  return {
    workspaceDir,
    stateDir: path.join(workspaceDir, ".openclaw-plugin-state"),
    config: {},
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    },
  };
}

function createOpenKeyedStore(ctx: OpenClawPluginServiceContext) {
  const env = { ...process.env, OPENCLAW_STATE_DIR: ctx.stateDir };
  return <T>(options: OpenKeyedStoreOptions) =>
    createPluginStateKeyedStoreForTests<T>("acpx", {
      ...options,
      env: options.env ?? env,
    });
}

function createAcpxRuntimeService(
  ctx: OpenClawPluginServiceContext,
  params: Omit<
    Parameters<typeof createRealAcpxRuntimeService>[0],
    "backendLifecycle" | "openKeyedStore"
  > & {
    backendLifecycle?: Parameters<typeof createRealAcpxRuntimeService>[0]["backendLifecycle"];
    openKeyedStore?: Parameters<typeof createRealAcpxRuntimeService>[0]["openKeyedStore"];
  } = {},
) {
  const backendLifecycle = params.backendLifecycle ?? {
    publish(backend: { runtime: unknown; healthy?: () => boolean }) {
      runtimeRegistry.set("acpx", backend);
    },
    retract(runtime: unknown) {
      if (runtimeRegistry.get("acpx")?.runtime === runtime) {
        runtimeRegistry.delete("acpx");
      }
    },
  };
  return createRealAcpxRuntimeService({
    ...params,
    backendLifecycle,
    openKeyedStore: params.openKeyedStore ?? createOpenKeyedStore(ctx),
  });
}

function openGatewayInstanceStore(ctx: OpenClawPluginServiceContext) {
  return createOpenKeyedStore(ctx)<AcpxGatewayInstanceRecord>({
    namespace: ACPX_GATEWAY_INSTANCE_NAMESPACE,
    maxEntries: ACPX_GATEWAY_INSTANCE_MAX_ENTRIES,
  });
}

function openProcessLeaseStore(ctx: OpenClawPluginServiceContext) {
  return openAcpxProcessLeaseStateStore(createOpenKeyedStore(ctx));
}

function createMockRuntime(overrides: Record<string, unknown> = {}) {
  return {
    findSession: vi.fn(async () => undefined),
    shutdown: vi.fn(async () => {}),
    ensureSession: vi.fn(),
    runTurn: vi.fn(),
    cancel: vi.fn(),
    close: vi.fn(),
    isHealthy: vi.fn(() => true),
    doctor: vi.fn(async () => ({ ok: true, message: "ok" })),
    ...overrides,
  };
}

function createRuntimeWithoutProcesses() {
  return new AcpxRuntime({
    cwd: testWorkspace.dir,
    permissionMode: "deny-all",
    sessionStore: { load: async () => undefined, save: async () => {} },
    agentRegistry: { resolve: (agent) => agent, list: () => [] },
  });
}
async function seedActiveLease(
  ctx: OpenClawPluginServiceContext,
  overrides: Partial<AcpxProcessLease> = {},
) {
  const wrapperRoot = path.join(ctx.stateDir, "acpx");
  await openGatewayInstanceStore(ctx).register(ACPX_GATEWAY_INSTANCE_KEY, {
    instanceId: "gw-test",
    createdAt: 1,
  });
  const lease: AcpxProcessLease = {
    leaseId: "active-sibling",
    gatewayInstanceId: "gw-test",
    sessionKey: "agent:main:acp:existing",
    wrapperRoot,
    wrapperPath: path.join(wrapperRoot, "codex-acp-wrapper.mjs"),
    rootPid: 101,
    commandHash: "existing-command",
    startedAt: 1,
    state: "open",
    ...overrides,
  };
  await openProcessLeaseStore(ctx).register(lease.leaseId, lease);
  return lease;
}

describe("createAcpxRuntimeService", () => {
  const legacyStateLayouts = [
    "absent",
    "occupied",
    "mixed",
    "foreign-session",
    "foreign-only",
    "move-failed",
    "marker-failed",
    "destination-unreadable",
  ];
  it.each(legacyStateLayouts)(
    "preserves legacy sessions and workspace files at startup with a %s layout",
    async (scenario) => {
      const ctx = createServiceContext(testWorkspace.dir);
      const legacy = path.join(testWorkspace.dir, "state");
      const destination = path.join(ctx.stateDir, "acpx");
      const recordId = "agent:main:acp:retained";
      const recordPath = path.join(legacy, "sessions", `${encodeURIComponent(recordId)}.json`);
      await fs.mkdir(path.dirname(recordPath), { recursive: true });
      await fs.writeFile(
        recordPath,
        JSON.stringify({
          schema: "acpx.session.v1",
          acpx_record_id: recordId,
          acp_session_id: "upstream-retained",
          agent_command: "fixture",
          cwd: testWorkspace.dir,
          name: recordId,
          created_at: "2026-09-01T00:00:00.000Z",
          last_used_at: "2026-09-01T00:00:00.000Z",
          last_seq: 0,
          messages: [],
          updated_at: "2026-09-01T00:00:00.000Z",
        }),
      );
      const cursor = path.join(legacy, scenario === "mixed" ? "my-job" : "sessions", "cursor.json");
      const mixed = scenario === "mixed" || scenario === "foreign-session";
      if (mixed || scenario === "foreign-only") {
        await fs.mkdir(path.dirname(cursor), { recursive: true });
        await fs.writeFile(cursor, '{"lastProcessed":41}');
      }
      if (scenario === "mixed") {
        await fs.writeFile(path.join(legacy, "retained-history.bin"), "opaque history");
      }
      const original = await createFileSessionStore({ stateDir: legacy }).load(recordId);
      expect(original?.acpSessionId).toBe("upstream-retained");
      if (scenario === "foreign-only") {
        await fs.unlink(recordPath);
      }
      if (scenario === "occupied") {
        await fs.mkdir(destination, { recursive: true });
        await fs.writeFile(path.join(destination, "existing"), "do not overwrite");
      }
      if (scenario === "move-failed") {
        const rename = fs.rename.bind(fs);
        vi.spyOn(fs, "rename").mockImplementation(async (source, target) => {
          if (source === path.join(legacy, "sessions")) {
            throw Object.assign(new Error("fixture move failure"), {
              code: "EACCES",
            });
          }
          return rename(source, target);
        });
      }
      if (scenario === "destination-unreadable") {
        await fs.mkdir(ctx.stateDir, { recursive: true });
        await fs.rename(legacy, destination);
      }
      if (scenario === "destination-unreadable") {
        const readdir = fs.readdir.bind(fs);
        vi.spyOn(fs, "readdir").mockImplementation((...args) => {
          if (args[0] === destination) {
            return Promise.reject(
              Object.assign(new Error("fixture unreadable"), { code: "EACCES" }),
            );
          }
          return readdir(...args);
        });
      }
      const runtime = createMockRuntime();
      const sessionStores = vi.mocked(createFileSessionStore);
      const selected = () => sessionStores.mock.calls.at(-1)![0].stateDir;
      acpxRuntimeConstructorMock.mockImplementation(function MockAcpxRuntime() {
        return runtime;
      });
      let markerWrites = 0;
      const openKeyedStore = createOpenKeyedStore(ctx);
      const service = createAcpxRuntimeService(ctx, {
        pluginConfig: {},
        openKeyedStore: <T>(options: OpenKeyedStoreOptions) => {
          const store = openKeyedStore<T>(options);
          if (scenario === "marker-failed" && options.namespace === "state-directory-migration") {
            const register = store.register;
            store.register = async (...args) => {
              if (++markerWrites === 2) {
                throw new Error("fixture marker write failure");
              }
              return register(...args);
            };
          }
          return store;
        },
        probeAtStartup: false,
      });
      try {
        await service.start(ctx);
        const retained = mixed || scenario === "move-failed";
        expect(selected()).toBe(retained ? legacy : destination);
        if (scenario === "foreign-only") {
          expect(await fs.readFile(cursor, "utf8")).toBe('{"lastProcessed":41}');
          expect(selected()).toBe(destination);
          return;
        }
        if (scenario === "occupied") {
          expect(await fs.readFile(recordPath, "utf8")).toContain("upstream-retained");
          expect(await fs.readFile(path.join(destination, "existing"), "utf8")).toBe(
            "do not overwrite",
          );
        } else {
          expect(await createFileSessionStore({ stateDir: selected() }).load(recordId)).toEqual(
            original,
          );
          if (scenario === "mixed") {
            expect(await fs.readFile(path.join(selected(), "retained-history.bin"), "utf8")).toBe(
              "opaque history",
            );
          }
        }
        if (!retained && scenario !== "occupied" && scenario !== "destination-unreadable") {
          await expect(fs.stat(legacy)).rejects.toMatchObject({ code: "ENOENT" });
          expect(ctx.logger.info).toHaveBeenCalledWith(
            expect.stringContaining("Migrated ACPX session state"),
          );
        }
        if (retained) {
          if (mixed) {
            expect(ctx.logger.info).toHaveBeenCalledWith(
              expect.stringContaining("Nothing was moved"),
            );
          } else {
            expect(ctx.logger.warn).toHaveBeenCalledWith(
              expect.stringContaining("plugins.entries.acpx.config.stateDir"),
            );
          }
          await service.stop?.(ctx);
          await fs.writeFile(path.join(destination, "adapter-wrapper"), "generated wrapper");
          if (mixed) {
            await fs.mkdir(path.join(destination, "sessions"));
            await fs.writeFile(path.join(destination, "sessions", "other-job.json"), "{}");
          }
          await service.start(ctx);
          expect(selected()).toBe(legacy);
          if (mixed) {
            expect(await fs.readFile(cursor, "utf8")).toBe('{"lastProcessed":41}');
            expect(await createFileSessionStore({ stateDir: selected() }).load(recordId)).toEqual(
              original,
            );
          }
        }
        if (scenario === "marker-failed") {
          expect(ctx.logger.warn).toHaveBeenCalledWith(
            expect.stringContaining("fixture marker write failure"),
          );
          await service.stop?.(ctx);
          await service.start(ctx);
          expect(ctx.logger.info).toHaveBeenCalledWith(
            expect.stringContaining("Completed ACPX session state adoption"),
          );
        }
        if (scenario === "absent" || scenario === "marker-failed") {
          await service.stop?.(ctx);
          await fs.rename(destination, path.join(ctx.stateDir, "saved-adoption"));
          await fs.mkdir(path.dirname(recordPath), { recursive: true });
          await fs.writeFile(recordPath, "stale source must not be adopted twice");
          const readdir = fs.readdir.bind(fs);
          vi.spyOn(fs, "readdir").mockImplementation((...args) => {
            if (args[0] === path.join(legacy, "sessions")) {
              return Promise.reject(
                Object.assign(new Error("stale legacy directory is unreadable"), {
                  code: "EACCES",
                }),
              );
            }
            return readdir(...args);
          });
          await service.start(ctx);
          expect(selected()).toBe(destination);
          expect(await fs.readFile(recordPath, "utf8")).toBe(
            "stale source must not be adopted twice",
          );
          expect(await fs.readdir(destination)).toEqual([]);
          const migration = stateMigrations.find(
            (item) => item.id === "acpx-session-owner-resources",
          )!;
          expect(
            await migration.detectLegacyState({
              config: {},
              env: { ...process.env, OPENCLAW_STATE_DIR: ctx.stateDir },
              stateDir: ctx.stateDir,
              serviceWorkspaceDir: ctx.workspaceDir,
              oauthDir: path.join(ctx.stateDir, "oauth"),
              context: { openPluginStateKeyedStore: openKeyedStore },
            }),
          ).toBeNull();
        }
      } finally {
        await service.stop?.(ctx);
      }
    },
  );

  it("publishes before probing and retracts the exact runtime through the injected lifecycle", async () => {
    vi.stubEnv("OPENCLAW_ACPX_RUNTIME_STARTUP_PROBE", undefined);
    const ctx = createServiceContext(testWorkspace.dir);
    const probeStarted = createDeferred<void>();
    const releaseProbe = createDeferred<void>();
    const events: string[] = [];
    const runtime = createMockRuntime({
      doctor: vi.fn(async () => {
        events.push("probe");
        probeStarted.resolve();
        await releaseProbe.promise;
        return { ok: true, message: "ok" };
      }),
    });
    const publish = vi.fn((backend: { runtime: unknown; healthy?: () => boolean }) => {
      events.push("publish");
      expect(backend.runtime).toBe(runtime);
      expect(backend.healthy?.()).toBe(true);
    });
    const retract = vi.fn((ownedRuntime: unknown) => {
      events.push("retract");
      expect(ownedRuntime).toBe(runtime);
    });
    acpxRuntimeConstructorMock.mockImplementation(function MockAcpxRuntime() {
      return runtime;
    });
    const service = createAcpxRuntimeService(ctx, {
      backendLifecycle: { publish, retract },
      openKeyedStore: createEmptyAcpxKeyedStore,
    });

    let resolved = false;
    const starting = Promise.resolve(service.start(ctx)).then(() => {
      resolved = true;
    });
    await probeStarted.promise;
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(resolved).toBe(false);

    expect(events).toEqual(["publish", "probe"]);
    expect(publish).toHaveBeenCalledOnce();
    expect(getAcpRuntimeBackend("acpx")).toBeUndefined();

    await service.stop?.(ctx);
    expect(retract).toHaveBeenCalledWith(runtime);
    expect(events).toEqual(["publish", "probe", "retract"]);

    releaseProbe.resolve();
    await starting;
    expect(resolved).toBe(true);
    expect(runtime.shutdown).toHaveBeenCalledOnce();
  });

  it("skips startup probe and health when the skip flag overrides startup", async () => {
    vi.stubEnv("OPENCLAW_ACPX_RUNTIME_STARTUP_PROBE", "1");
    vi.stubEnv("OPENCLAW_SKIP_ACPX_RUNTIME_PROBE", "1");
    const ctx = createServiceContext(testWorkspace.dir);
    const stateDir = path.join(testWorkspace.dir, "custom-state");
    const runtime = createMockRuntime({ isHealthy: () => false });
    acpxRuntimeConstructorMock.mockImplementation(function MockAcpxRuntime() {
      return runtime;
    });
    const service = createAcpxRuntimeService(ctx, {
      pluginConfig: { stateDir },
      openKeyedStore: createEmptyAcpxKeyedStore,
    });
    await service.start(ctx);
    await fs.access(stateDir);
    expect(runtime.doctor).not.toHaveBeenCalled();
    expect(getAcpRuntimeBackend("acpx")?.runtime).toBe(runtime);
    expect(getAcpRuntimeBackend("acpx")?.healthy).toBeUndefined();
    await service.stop?.(ctx);
    expect(getAcpRuntimeBackend("acpx")).toBeUndefined();
    expect(runtime.shutdown).toHaveBeenCalledOnce();
  });

  it("reaps stale ACPX process leases from the generated wrapper root at startup", async () => {
    const ctx = createServiceContext(testWorkspace.dir);
    const runtime = createMockRuntime();
    const wrapperRoot = path.join(ctx.stateDir, "acpx");
    await seedActiveLease(ctx, {
      leaseId: "lease-1",
      sessionKey: "agent:codex:acp:test",
      rootPid: 101,
    });
    cleanupOpenClawOwnedAcpxProcessTreeMock.mockResolvedValueOnce({
      terminatedPids: [101, 102],
    });
    acpxRuntimeConstructorMock.mockImplementation(function MockAcpxRuntime() {
      return runtime;
    });
    const service = createAcpxRuntimeService(ctx);

    await service.start(ctx);

    expect(cleanupOpenClawOwnedAcpxProcessTreeMock).toHaveBeenCalledWith({
      rootPid: 101,
      expectedLeaseId: "lease-1",
      expectedGatewayInstanceId: "gw-test",
      wrapperRoot,
      assertCurrent: expect.any(Function),
    });
    expect(ctx.logger.info).toHaveBeenCalledWith("reaped 2 stale OpenClaw-owned ACPX processes");

    await service.stop?.(ctx);
  });

  it("keeps an absent pending probe lease open for unidentifiable descendants", async () => {
    const ctx = createServiceContext(testWorkspace.dir);
    const runtime = createMockRuntime();
    const lease = await seedActiveLease(ctx, {
      leaseId: "lease-probe-missing",
      sessionKey: ACPX_PROBE_LEASE_SESSION_KEY,
      rootPid: 0,
    });
    acpxRuntimeConstructorMock.mockImplementation(function MockAcpxRuntime() {
      return runtime;
    });
    const service = createAcpxRuntimeService(ctx);

    await service.start(ctx);

    await expect(openProcessLeaseStore(ctx).lookup(lease.leaseId)).resolves.toMatchObject({
      leaseId: lease.leaseId,
      rootPid: 0,
      state: "open",
    });
    await service.stop?.(ctx);
  });

  it("snapshots legacy session ownership when acquiring a runtime without probing", async () => {
    vi.stubEnv("OPENCLAW_ACPX_RUNTIME_STARTUP_PROBE", "0");
    vi.stubEnv("OPENCLAW_SKIP_ACPX_RUNTIME_PROBE", undefined);
    const ctx = createServiceContext(testWorkspace.dir);
    const service = createAcpxRuntimeService(ctx, { openKeyedStore: createEmptyAcpxKeyedStore });
    const sessionsDir = path.join(ctx.stateDir, "acpx", "sessions");
    await fs.mkdir(sessionsDir, { recursive: true });
    for (const id of ["global", "openclaw-owner-v1-existing", "agent:free:acp:test"]) {
      await fs.writeFile(path.join(sessionsDir, `${encodeURIComponent(id)}.json`), "{}");
    }

    await service.start(ctx);

    const backend = getAcpRuntimeBackend("acpx");
    if (!backend) {
      throw new Error("expected ACPX runtime backend");
    }
    expect(backend.healthy).toBeUndefined();
    expect(acpxRuntimeConstructorMock).toHaveBeenCalledOnce();
    expect(acpxRuntimeConstructorMock).toHaveBeenCalledWith(
      expect.objectContaining({
        elicitationModes: ["form", "url"],
        openclawLegacyBareSessionKeys: new Set(["global", "openclaw-owner-v1-existing"]),
      }),
    );

    await service.stop?.(ctx);
  });

  it.each([{ parallelism: 64, expected: "8" }])(
    "bounds default ACPX Tokio workers at host parallelism $parallelism",
    async ({ parallelism, expected }) => {
      vi.stubEnv("OPENCLAW_ACPX_RUNTIME_STARTUP_PROBE", "0");
      vi.stubEnv("TOKIO_WORKER_THREADS", undefined);
      availableParallelismMock.mockReturnValue(parallelism);
      const ctx = createServiceContext(testWorkspace.dir);
      const service = createAcpxRuntimeService(ctx, { openKeyedStore: createEmptyAcpxKeyedStore });

      await service.start(ctx);

      expect(acpxRuntimeConstructorMock).toHaveBeenCalledWith(
        expect.objectContaining({ agentProcessEnv: { TOKIO_WORKER_THREADS: expected } }),
      );
      await service.stop?.(ctx);
    },
  );

  it("preserves an explicit ACPX Tokio worker override", async () => {
    vi.stubEnv("OPENCLAW_ACPX_RUNTIME_STARTUP_PROBE", "0");
    vi.stubEnv("TOKIO_WORKER_THREADS", "12");
    const ctx = createServiceContext(testWorkspace.dir);
    const service = createAcpxRuntimeService(ctx, { openKeyedStore: createEmptyAcpxKeyedStore });

    await service.start(ctx);

    expect(acpxRuntimeConstructorMock).toHaveBeenCalledWith(
      expect.objectContaining({ agentProcessEnv: undefined }),
    );
    await service.stop?.(ctx);
  });

  it("bounds startup diagnostics after an unhealthy probe", async () => {
    vi.stubEnv("OPENCLAW_ACPX_RUNTIME_STARTUP_PROBE", "1");
    const ctx = createServiceContext(testWorkspace.dir);
    const doctorStarted = createDeferred<void>();
    const releaseDoctor = createDeferred<{ ok: boolean; message: string }>();
    const runtime = createMockRuntime({
      isHealthy: () => false,
      doctor: vi.fn(() => {
        doctorStarted.resolve();
        return releaseDoctor.promise;
      }),
    });
    acpxRuntimeConstructorMock.mockImplementation(function MockAcpxRuntime() {
      return runtime;
    });
    const service = createAcpxRuntimeService(ctx, {
      pluginConfig: { timeoutSeconds: 0.001 },
      openKeyedStore: createEmptyAcpxKeyedStore,
    });
    vi.useFakeTimers();
    let settled = false;
    const started = Promise.resolve(service.start(ctx)).then(() => {
      settled = true;
    });
    try {
      await doctorStarted.promise;
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      expect(runtime.doctor).toHaveBeenCalledOnce();
      expect(getAcpRuntimeBackend("acpx")?.healthy?.()).toBe(false);
      expect(ctx.logger.warn).toHaveBeenCalledWith(
        "embedded acpx runtime setup failed: embedded acpx runtime backend startup check timed out after 0.001s",
      );
    } finally {
      releaseDoctor.resolve({ ok: false, message: "unavailable" });
      await started;
      await service.stop?.(ctx);
      vi.useRealTimers();
    }
  });

  it.each([false, true])("uses the managed Pi runtime registry (custom: %s)", async (custom) => {
    vi.stubEnv("PATH", testWorkspace.dir);
    const ctx = createServiceContext(testWorkspace.dir);
    const configured = { command: "custom-pi", args: ["--acp"] };
    const service = createAcpxRuntimeService(ctx, {
      pluginConfig: custom ? { agents: { pi: configured } } : {},
      openKeyedStore: createEmptyAcpxKeyedStore,
    });
    try {
      await service.start(ctx);
      const input = acpxRuntimeConstructorMock.mock.calls[0]![0];
      const command = input.agentRegistry?.resolve("pi");
      expect(input.openclawManagedPiCommand).toEqual(custom ? undefined : command);
      expect(command).toEqual(
        custom
          ? [configured.command, ...configured.args]
          : [process.execPath, createRequire(import.meta.url).resolve("pi-acp")],
      );
    } finally {
      await service.stop?.(ctx);
    }
  });

  it("resolves the current allowed agent and the default timeout", async () => {
    const ctx = createServiceContext(testWorkspace.dir);
    ctx.config = { acp: { allowedAgents: ["claude"] } };
    let currentAllowedAgents: readonly string[] | undefined;
    const runtime = createMockRuntime();
    acpxRuntimeConstructorMock.mockImplementation(function MockAcpxRuntime() {
      return runtime;
    });
    const service = createAcpxRuntimeService(ctx, {
      pluginConfig: {},
      openKeyedStore: createEmptyAcpxKeyedStore,
      getAllowedAgents: () => currentAllowedAgents,
    });
    try {
      await service.start(ctx);
      const input = acpxRuntimeConstructorMock.mock.calls[0]![0];
      expect(input.timeoutMs).toBe(120_000);
      expect(input.getProbeAgent?.()).toBeUndefined();
      currentAllowedAgents = ["gemini"];
      expect(input.getProbeAgent?.()).toBe("gemini");
      currentAllowedAgents = undefined;
      expect(input.getProbeAgent?.()).toBeUndefined();
      expect(runtime.shutdown).not.toHaveBeenCalled();
    } finally {
      await service.stop?.(ctx);
    }
  });

  it.each([
    ["enforce", undefined, ["open-old", "closed-recent"], false],
    ["warn", "warn" as const, ["closed-old", "open-old", "closed-recent"], false],
    ["promoted inspection", undefined, ["open-old", "closed-recent"], true],
  ])(
    "prunes closed ACPX records past the current session.maintenance.pruneAfter in %s mode",
    async (_label, mode, kept, inspected) => {
      const ctx = createServiceContext(testWorkspace.dir);
      ctx.config = { session: { maintenance: { pruneAfter: "7d" } } };
      const sessions = path.join(ctx.stateDir, "acpx", "sessions");
      await fs.mkdir(sessions, { recursive: true });
      const day = 24 * 60 * 60 * 1000;
      const seed = async (id: string, closedDaysAgo: number | undefined, usedDaysAgo: number) => {
        const iso = (daysAgo: number) => new Date(Date.now() - daysAgo * day).toISOString();
        await fs.writeFile(
          path.join(sessions, `${encodeURIComponent(id)}.json`),
          JSON.stringify({
            schema: "acpx.session.v1",
            acpx_record_id: id,
            acp_session_id: `upstream-${id}`,
            agent_command: "fixture",
            cwd: testWorkspace.dir,
            name: id,
            created_at: iso(usedDaysAgo),
            last_used_at: iso(usedDaysAgo),
            last_seq: 0,
            messages: [],
            updated_at: iso(usedDaysAgo),
            ...(closedDaysAgo !== undefined && { closed: true, closed_at: iso(closedDaysAgo) }),
          }),
        );
      };
      await seed("closed-old", 8, 9);
      await seed("open-old", undefined, 30);
      await seed("closed-recent", 1, 9);
      const prune = vi.spyOn(
        Object.getPrototypeOf(createFileSessionStore({ stateDir: sessions })),
        "prune",
      );
      const service = createAcpxRuntimeService(ctx, {
        pluginConfig: {},
        probeAtStartup: false,
        getSessionMaintenance: () => ({ pruneAfter: "7d", ...(mode && { mode }) }),
        ...(inspected && { startupPurpose: "inspection" as const }),
      });
      await service.start(ctx);
      if (inspected) {
        expect(prune).not.toHaveBeenCalled();
        await service.promote(ctx);
      }
      await Promise.all(prune.mock.results.map((result) => result.value));
      expect(prune).toHaveBeenCalledTimes(mode === undefined ? 1 : 0);
      const remaining = async () =>
        (await fs.readdir(sessions))
          .filter((name) => name.endsWith(".json"))
          .map((name) => decodeURIComponent(name.slice(0, -5)))
          .toSorted();
      expect(await remaining()).toEqual(kept.toSorted());
      if (mode === undefined) {
        await vi.waitFor(() =>
          expect(ctx.logger.info).toHaveBeenCalledWith("pruned 1 closed ACPX session records"),
        );
      }
      prune.mockRestore();
      await service.stop?.(ctx);
    },
  );

  it("can skip the embedded runtime backend via env", async () => {
    vi.stubEnv("OPENCLAW_SKIP_ACPX_RUNTIME", "1");
    const ctx = createServiceContext(testWorkspace.dir);
    const service = createAcpxRuntimeService(ctx);

    await service.start(ctx);

    expect(acpxRuntimeConstructorMock).not.toHaveBeenCalled();
    expect(getAcpRuntimeBackend("acpx")).toBeUndefined();
    expect(ctx.logger.info).toHaveBeenCalledWith(
      "skipping embedded acpx runtime backend (OPENCLAW_SKIP_ACPX_RUNTIME=1)",
    );
  });
});

it("catalog-only acquisition and disposal preserve another active runtime lease", async () => {
  const ctx = createServiceContext(testWorkspace.dir);
  await openGatewayInstanceStore(ctx).register(ACPX_GATEWAY_INSTANCE_KEY, {
    instanceId: "gw-test",
    createdAt: 1,
  });
  const primary = createRuntimeWithoutProcesses();
  const primaryShutdown = vi.spyOn(primary, "shutdown");
  acpxRuntimeConstructorMock.mockImplementationOnce(function MockAcpxRuntime() {
    return primary;
  });
  const owner = createAcpxRuntimeService(ctx, {
    probeAtStartup: false,
  });
  await owner.start(ctx);
  const lease = await seedActiveLease(ctx);
  const inspectionRuntime = createRuntimeWithoutProcesses();
  const inspectionShutdown = vi.spyOn(inspectionRuntime, "shutdown");
  acpxRuntimeConstructorMock.mockImplementationOnce(function MockAcpxRuntime() {
    return inspectionRuntime;
  });
  const inspection = createAcpxRuntimeService(ctx, {
    startupPurpose: "inspection",
    probeAtStartup: false,
    backendLifecycle: { publish: () => {}, retract: () => {} },
  });
  await inspection.start(ctx);
  await inspection.stop?.(ctx);
  expect(cleanupOpenClawOwnedAcpxProcessTreeMock).not.toHaveBeenCalled();
  expect(cleanupOpenClawOwnedAcpxPendingLeaseMock).not.toHaveBeenCalled();
  expect(reapStaleOpenClawOwnedAcpxOrphansMock).not.toHaveBeenCalled();
  expect(await openProcessLeaseStore(ctx).lookup(lease.leaseId)).toEqual(lease);
  expect(getAcpRuntimeBackend("acpx")?.runtime).toBe(primary);
  expect(inspectionShutdown).toHaveBeenCalledOnce();
  expect(primaryShutdown).not.toHaveBeenCalled();
  await owner.stop?.(ctx);
});
