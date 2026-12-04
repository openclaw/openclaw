import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { withUpdateCommandExecutor } from "../cli/update-cli/update-command-executor.js";
import type { maybeStopManagedServiceBeforeMutableUpdate } from "../cli/update-cli/update-command-service-maintenance.js";
import { acquireGatewayLock } from "../infra/gateway-lock.js";
import * as snapshots from "../infra/sqlite-snapshot-source.js";
import { UPDATE_RUN_ID_ENV } from "../infra/update-control-plane-sentinel.js";
import { createManagedHandoffProcessIdentityReader } from "../infra/update-managed-service-handoff-process.js";
import { captureUpdateRecoveryBaseline } from "../infra/update-recovery-baseline-capture.js";
import { readUpdateRunDriver } from "../infra/update-run-driver.js";
import { createUpdateRun, recordUpdateRunPhase } from "../infra/update-run-ledger.js";
import { listUpdateRuns } from "../infra/update-run-reader.js";
import * as pluginResources from "../plugins/doctor-contract-registry.js";
import { getOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import {
  closeOpenClawStateDatabaseAsync,
  isOpenClawStateDatabaseOpen,
} from "../state/openclaw-state-db-cache.js";
import { openDoctorStateSchemaReadAdmission } from "../state/openclaw-state-db-doctor-schema.js";
import { parseUpdateRecoveryBackupManifest } from "./backup-verify-manifest.js";
import { resolveDoctorUpdateAdmission } from "./doctor-maintenance-admission.js";
import { setupDoctorAdmissionFixture } from "./doctor-maintenance.admission.test-support.js";
import { beginDoctorMaintenance } from "./doctor-maintenance.js";

const service = vi.hoisted(() => ({
  prepare: vi.fn<typeof maybeStopManagedServiceBeforeMutableUpdate>(),
}));
vi.mock("../cli/update-cli/update-command-service-maintenance.js", async (original) => ({
  ...(await original<typeof import("../cli/update-cli/update-command-service-maintenance.js")>()),
  maybeStopManagedServiceBeforeMutableUpdate: service.prepare,
}));
vi.mock("../config/paths.js", async (original) => ({
  ...(await original<typeof import("../config/paths.js")>()),
  isDefaultInstallIdentity: () => true,
}));
vi.mock("./doctor-service-repair-policy.js", async (original) => ({
  ...(await original<typeof import("./doctor-service-repair-policy.js")>()),
  shouldManageGatewayService: async () => true,
}));
// The process and database owners stay real; only the external supervisor is synthetic.
vi.mock("./doctor-maintenance-stale-service.js", async (original) => ({
  ...(await original<typeof import("./doctor-maintenance-stale-service.js")>()),
  inspectStaleDoctorGateway: async () => undefined,
}));

const fixture = setupDoctorAdmissionFixture();

it.each(["standalone", "admitted", "competing run"] as const)(
  "checks installed-service legacy Doctor admission: %s",
  async (scenario) => {
    const { env } = fixture(true);
    vi.stubEnv("OPENCLAW_STATE_DIR", env.OPENCLAW_STATE_DIR);
    vi.stubEnv("OPENCLAW_SERVICE_REPAIR_POLICY", undefined);
    vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", undefined);
    const run = createUpdateRun({ trigger: "cli", before: { version: "2026.9.2" } }, { env });
    recordUpdateRunPhase(run.runId, "activating", {}, { env });
    vi.stubEnv(UPDATE_RUN_ID_ENV, run.runId);
    const root = path.join(env.OPENCLAW_STATE_DIR, "install");
    fs.mkdirSync(root);
    service.prepare.mockResolvedValue({
      stopped: false,
      inspected: true,
      runtimeInspected: true,
      running: false,
      offline: true,
      serviceUpdateVerdict: {
        kind: "owned",
        root,
        fingerprint: "synthetic",
        refreshDefinition: false,
      },
    });
    const begin = (
      legacyPostCore?: NonNullable<Parameters<typeof beginDoctorMaintenance>[0]["legacyPostCore"]>,
    ) =>
      beginDoctorMaintenance({
        root,
        options: { repair: true, nonInteractive: true },
        runtime: { log() {}, error() {}, exit() {} },
        ...(legacyPostCore
          ? { assertCurrent: legacyPostCore.fence.assertCurrent, legacyPostCore }
          : {}),
      });
    if (scenario === "standalone") {
      await expect(begin()).rejects.toThrow("driver PID and host not recorded");
      return;
    }
    const parent = createManagedHandoffProcessIdentityReader({ env }).processIdentity(process.ppid);
    if (!parent) {
      throw new Error("Expected real parent process identity");
    }
    const competingRun =
      scenario === "competing run"
        ? createUpdateRun({ trigger: "cli", origin: { driver: readUpdateRunDriver() } }, { env })
        : undefined;
    await withUpdateCommandExecutor(
      run.runId,
      async (executor) => {
        const fence = await executor.enter(root);
        const repair = begin({ createdAtMs: run.createdAtMs, fence });
        if (competingRun) {
          await expect(repair).rejects.toThrow(
            `Update ${competingRun.runId} remains recorded as running`,
          );
        } else {
          const maintenance = await repair;
          await maintenance?.release();
          expect(maintenance).toBeDefined();
        }
      },
      { legacyPackageParent: parent },
    );
  },
);

it.each([true, false])(
  "keeps Doctor continuation with its repair scope (cached writer: %s)",
  async (keepWriter) => {
    const { env, database, family, assertIsolation } = fixture(true);
    vi.stubEnv("OPENCLAW_STATE_DIR", env.OPENCLAW_STATE_DIR);
    vi.stubEnv("OPENCLAW_SERVICE_REPAIR_POLICY", undefined);
    vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", undefined);
    const run = createUpdateRun(
      { trigger: "cli", origin: { driver: readUpdateRunDriver() } },
      { env },
    );
    vi.stubEnv(UPDATE_RUN_ID_ENV, run.runId);
    const install = path.join(env.OPENCLAW_STATE_DIR, "install");
    fs.mkdirSync(install);
    const observe = snapshots.readSqliteSourceContentVersionSync;
    const hashes = vi.spyOn(snapshots, "readSqliteSourceContentVersionSync");
    const pluginDirectory = path.join(env.OPENCLAW_STATE_DIR, "plugin-data");
    fs.mkdirSync(pluginDirectory);
    for (let index = 0; index < 32; index++) {
      fs.writeFileSync(path.join(pluginDirectory, `${index}.txt`), `plugin payload ${index}`);
    }
    // The plugin supplies its declared backup roots; traversal and admission stay real.
    vi.spyOn(pluginResources, "preparePluginDoctorMigrationBackupResources").mockResolvedValue({
      resources: [{ path: pluginDirectory, kind: "directory" }],
      deferredPluginIds: new Set(),
      notices: [],
      assertCurrent() {},
    });
    let gateway: Awaited<ReturnType<typeof acquireGatewayLock>> | undefined;
    let maintenance: Awaited<ReturnType<typeof beginDoctorMaintenance>>;
    service.prepare.mockImplementation(async (params) => {
      const inspected = {
        stopped: false,
        inspected: true,
        runtimeInspected: true,
        running: true,
        offline: false,
        servicePid: process.pid,
        serviceEnv: { ...process.env },
        serviceUpdateVerdict: {
          kind: "owned" as const,
          root: install,
          fingerprint: "synthetic-supervisor",
          refreshDefinition: false,
        },
      };
      if (params.phase === "inspect") {
        return inspected;
      }
      params.assertCurrent?.();
      await gateway!.release();
      gateway = undefined;
      if (!keepWriter) {
        await closeOpenClawStateDatabaseAsync();
      }
      const stopped = { ...inspected, stopped: true, running: false, offline: true };
      params.onStopped?.(stopped);
      return stopped;
    });
    try {
      for (let cycle = 0; cycle < (keepWriter ? 2 : 1); cycle++) {
        gateway = await acquireGatewayLock({
          env: process.env,
          role: "gateway",
          listenerMode: "supervised",
          supervisor: { kind: "launchd", name: "synthetic-supervisor" },
          port: 1,
          allowInTests: true,
        });
        expect(gateway).toBeDefined();
        maintenance = await beginDoctorMaintenance({
          root: install,
          options: { repair: true, nonInteractive: true },
          runtime: { log() {}, error() {}, exit() {} },
          beforeStateMutation: async () => {
            const original = family();
            listUpdateRuns({}, { env }, openDoctorStateSchemaReadAdmission);
            if (!keepWriter) {
              expect(isOpenClawStateDatabaseOpen(database)).toBe(false);
              const scope = getOpenClawDatabaseMaintenanceScope()!;
              hashes.mockClear();
              hashes.mockImplementation((pathname) => {
                expect(hashes.mock.calls.length).toBeLessThanOrEqual(2);
                return observe(pathname);
              });
              const capture = await captureUpdateRecoveryBaseline({
                runId: "doctor-plugin-capture",
                installRoot: install,
                env,
                drivers: [],
                assertCurrent: scope.assertAdmission,
                acquisition: { mode: "maintenance-owner" },
              }).finally(() => hashes.mockImplementation(observe));
              expect(hashes.mock.calls.length).toBeLessThanOrEqual(2);
              const manifest = parseUpdateRecoveryBackupManifest(
                fs.readFileSync(capture.ref.manifestPath, "utf8"),
              );
              for (let index = 0; index < 32; index++) {
                const captured = manifest.entries.find(
                  (entry) => entry.sourcePath === path.join(pluginDirectory, `${index}.txt`),
                );
                if (captured?.kind !== "file") {
                  throw new Error(`Missing captured plugin file ${index}`);
                }
                expect(
                  fs.readFileSync(path.join(capture.ref.directory, captured.archivePath), "utf8"),
                ).toBe(`plugin payload ${index}`);
              }
            }
            expect(family()).toEqual(original);
          },
        });
        expect(maintenance).toBeDefined();
        hashes.mockClear();
        maintenance!.run(() => listUpdateRuns({}, { env }, openDoctorStateSchemaReadAdmission));
        maintenance!.run(() => listUpdateRuns({}, { env }, openDoctorStateSchemaReadAdmission));
        expect(hashes).not.toHaveBeenCalled();
        await maintenance!.release();
        maintenance = undefined;
        hashes.mockClear();
        // Released custody no longer lends its warm reader to a later cold inspection.
        resolveDoctorUpdateAdmission(env, run.runId).assertCurrent();
        expect(hashes).toHaveBeenCalled();
      }
    } finally {
      await maintenance?.release();
      await gateway?.release();
      assertIsolation();
    }
  },
);
