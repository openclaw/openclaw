import fs from "node:fs/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { planLegacyConfigForUpdateChannel } from "../../commands/doctor/legacy-config-repair.js";
import { createTestConfigSnapshot } from "../../commands/test-runtime-config-helpers.js";
import * as configFiles from "../../config/config.js";
import { acquireGatewayLock } from "../../infra/gateway-lock.js";
import { createUpdateRun, finishUpdateRun, getUpdateRun } from "../../infra/update-run-ledger.js";
import { renderUpdateRunSummary } from "../../infra/update-run-notice.js";
import type { UpdateRunResult } from "../../infra/update-run-result.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import type { Trial } from "../../update/store.js";
import { finishParams, updateResult } from "./update-command-maintenance-fixtures.test-support.js";
import type { PreManagedServiceStop } from "./update-command-service-context-types.js";

const boundary = vi.hoisted(() => ({
  contexts: vi.fn(),
  maintenance: vi.fn(),
  finish: vi.fn(),
  admit: vi.fn(),
  retire: vi.fn(),
}));
vi.mock("../../update/installation-identity.js", async (original) => ({
  ...(await original<typeof import("../../update/installation-identity.js")>()),
  admitNodeOnlyTrialRetirement: boundary.admit,
  retireNodeOnlyPendingTrial: boundary.retire,
}));
vi.mock("./update-command-database-context.js", () => ({
  inspectUpdateDatabaseContexts: boundary.contexts,
}));
vi.mock("./update-command-managed-context.js", async (original) => ({
  ...(await original<typeof import("./update-command-managed-context.js")>()),
  captureOwnedManagedUpdateContext: async () => undefined,
}));
vi.mock("./update-command-runtime-preflight.js", async (original) => ({
  ...(await original<typeof import("./update-command-runtime-preflight.js")>()),
  resolvePackageRuntimePreflight: async () => ({
    ok: true,
    value: { nodeRunner: "/target/node" },
  }),
}));
vi.mock("./update-command-plugin-preflight.js", () => ({
  preflightConfiguredNpmPluginTargets: async () => [],
}));
vi.mock("../../state/openclaw-state-ownership-preflight.js", async (original) => ({
  ...(await original<typeof import("../../state/openclaw-state-ownership-preflight.js")>()),
  assertOpenClawStateWriteAllowedAtPath: async () => {},
}));
vi.mock("./update-command-service.js", async () => {
  const { UpdateCommandAbort } = await import("./update-command-windows-task.js");
  return {
    maybeStopManagedServiceBeforeMutableUpdate: boundary.maintenance,
    mutableUpdateGatewayServiceBlock: () => false,
    UpdateCommandAbort,
  };
});
vi.mock("./update-command-post-update.js", () => ({ finishUpdate: boundary.finish }));

const { finishAlreadyCurrentUpdate } = await import("./update-command-noop.js");

beforeEach(() => vi.resetAllMocks());
afterEach(() => vi.restoreAllMocks());

it.each([
  { platform: "linux", managedServiceRoot: undefined, foreground: false },
  { platform: "linux", managedServiceRoot: "/serving/install", foreground: false },
  { platform: "linux", managedServiceRoot: "/serving/install", foreground: true },
  { platform: "darwin", managedServiceRoot: undefined, foreground: false },
] as const)(
  "refreshes already-current policy only for native Linux admission (platform=$platform, root=$managedServiceRoot, foreground=$foreground)",
  async ({ platform, managedServiceRoot, foreground }) => {
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    const root = "/target/install";
    const serviceRoot = managedServiceRoot ?? root;
    const before: PreManagedServiceStop = {
      stopped: false,
      inspected: true,
      runtimeInspected: true,
      running: true,
      serviceUpdateVerdict: {
        kind: "owned",
        root: serviceRoot,
        fingerprint: "admitted-service",
        refreshDefinition: true,
      },
    };
    boundary.contexts.mockResolvedValue({
      foreground,
      service: before,
      services: new Map([[serviceRoot, before]]),
      contexts: [{ env: {}, configSnapshot: { sourceConfig: {}, config: {}, valid: true } }],
    });
    boundary.maintenance.mockResolvedValue(before);
    const refuseUpdate = vi.fn();
    await finishAlreadyCurrentUpdate({
      managedServiceRoot,
      managedServiceRootRedirect: null,
      ...finishParams({
        root,
        configSnapshot: createTestConfigSnapshot({}),
        result: updateResult({
          status: "skipped",
          root,
          reason: "already-current",
          before: { version: "2026.9.5" },
          after: { version: "2026.9.5" },
          durationMs: 0,
        }),
        opts: { yes: true, json: true },
        startedAt: 0,
      }),
      invocationCwd: root,
      stop: vi.fn(),
      refuseUpdate,
    });

    expect(refuseUpdate).not.toHaveBeenCalled();
    const refresh = platform === "linux" && !foreground;
    expect(boundary.maintenance).toHaveBeenCalledTimes(refresh ? 1 : 0);
    if (refresh) {
      expect(boundary.maintenance).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          phase: "refresh",
          root: serviceRoot,
          expectedService: before,
          handoffRoot: managedServiceRoot ? root : undefined,
        }),
      );
    }
    expect(boundary.finish).toHaveBeenCalledWith(
      expect.objectContaining({
        root,
        serviceRuntimeRefreshRequired: managedServiceRoot !== undefined,
        preManagedServiceStop: foreground ? undefined : before,
      }),
    );
  },
);

it.each([
  ["retires the admitted trial after a package finish", "npm", "skipped", true],
  ["keeps the trial when the finish reports an error", "npm", "error", false],
  ["never admits a trial for a Git install", "git", "skipped", false],
] as const)("%s", async (_name, mode, status, retired) => {
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  const root = "/target/install";
  const trial: Trial = {
    v: 2,
    runId: "trial",
    phase: "pending",
    target: "releases/staged/openclaw",
    previous: root,
    version: "2026.9.6",
    createdAt: 0,
    attempts: 0,
  };
  const routed = { ...trial };
  boundary.contexts.mockResolvedValue({
    foreground: true,
    services: new Map(),
    contexts: [{ env: {}, configSnapshot: { sourceConfig: {}, config: {}, valid: true } }],
  });
  boundary.admit.mockReturnValue(trial);
  boundary.finish.mockResolvedValue({ status });
  const refuseUpdate = vi.fn();
  await finishAlreadyCurrentUpdate({
    managedServiceRootRedirect: null,
    ...finishParams({
      root,
      configSnapshot: createTestConfigSnapshot({}),
      result: updateResult({
        status: "skipped",
        mode,
        root,
        reason: "already-current",
        before: { version: "2026.9.5" },
        after: { version: "2026.9.5" },
        durationMs: 0,
      }),
      opts: { yes: true, json: true, run: { runId: "current", env: {}, nodeOnlyTrial: routed } },
      startedAt: 0,
    }),
    invocationCwd: root,
    stop: vi.fn(),
    refuseUpdate,
  });
  expect(refuseUpdate).not.toHaveBeenCalled();
  expect(boundary.admit.mock.calls).toEqual(mode === "git" ? [] : [[routed, expect.anything()]]);
  if (retired) {
    expect(boundary.retire).toHaveBeenCalledExactlyOnceWith(trial, expect.anything());
  } else {
    expect(boundary.retire).not.toHaveBeenCalled();
  }
});

it.each(["committed", "include-only", "unchanged", "refused"] as const)(
  "retains only committed already-current setting repairs (%s)",
  async (outcome) => {
    await withOpenClawTestState(
      { label: "current-update-migration", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
      async (state) => {
        const legacyGateway = { controlUi: { experimental: { claws: true } } };
        if (outcome === "include-only") {
          await fs.writeFile(state.statePath("gateway.json"), JSON.stringify(legacyGateway));
        }
        await state.writeConfig({
          plugins: { enabled: false },
          ...(outcome === "unchanged"
            ? {}
            : {
                gateway: outcome === "include-only" ? { $include: "gateway.json" } : legacyGateway,
              }),
        });
        const before = await fs.readFile(state.configPath, "utf8");
        const prepared = await configFiles.readConfigFileSnapshotForWrite();
        const plan =
          outcome === "unchanged"
            ? undefined
            : planLegacyConfigForUpdateChannel(prepared.snapshot, prepared.writeOptions);
        if (outcome !== "unchanged") {
          expect(plan?.changes.length).toBeGreaterThan(0);
        }
        const options = { env: state.env };
        const run = createUpdateRun({ trigger: "cli" }, options);
        boundary.contexts.mockResolvedValue({
          foreground: true,
          services: new Map(),
          contexts: [{ env: state.env, configSnapshot: prepared.snapshot, legacyConfigPlan: plan }],
        });
        boundary.finish.mockImplementation(async ({ result }: { result: UpdateRunResult }) => {
          finishUpdateRun(
            run.runId,
            {
              status: result.status === "ok" ? "succeeded" : "skipped",
              reason: result.reason,
              diagnostics: { steps: result.steps },
            },
            options,
          );
          return result;
        });
        if (outcome === "refused") {
          vi.spyOn(configFiles, "replaceConfigFile").mockRejectedValueOnce(
            new Error("fixture write refused"),
          );
        }
        const lock = await acquireGatewayLock({
          env: state.env,
          role: "sqlite-maintenance",
          allowInTests: true,
        });
        expect(lock).toBeDefined();
        const update = lock!.run(() =>
          finishAlreadyCurrentUpdate({
            managedServiceRootRedirect: null,
            ...finishParams({
              root: state.root,
              configSnapshot: prepared.snapshot,
              result: updateResult({
                status: "skipped",
                mode: "git",
                reason: "already-current",
                before: { version: "2026.12.1" },
                after: { version: "2026.12.1" },
              }),
              opts: { yes: true, json: true },
            }),
            invocationCwd: state.root,
            stop: vi.fn(),
            refuseUpdate: vi.fn(),
          }),
        );
        try {
          if (outcome === "refused") {
            await expect(update).rejects.toThrow("fixture write refused");
            expect(boundary.finish).not.toHaveBeenCalled();
          } else {
            await update;
          }
        } finally {
          await lock!.release();
        }
        const retained = getUpdateRun(run.runId, options, true)!;
        const summary = renderUpdateRunSummary(retained);
        if (outcome === "committed" || outcome === "include-only") {
          if (outcome === "include-only") {
            expect(await fs.readFile(state.configPath, "utf8")).toBe(before);
            expect(
              JSON.parse(await fs.readFile(state.statePath("gateway.json"), "utf8")),
            ).not.toHaveProperty("controlUi.experimental.claws");
          }
          expect(summary).toContain("Settings changed:");
          expect(summary).toMatch(/claws/i);
          expect((await configFiles.readConfigFileSnapshot()).sourceConfig).not.toHaveProperty(
            "gateway.controlUi.experimental.claws",
          );
        } else {
          expect(summary).not.toContain("Settings changed:");
          expect(await fs.readFile(state.configPath, "utf8")).toBe(before);
        }
      },
    );
  },
);
