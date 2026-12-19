import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { formatUpdateRestartStatusValue } from "../../commands/status-update-restart.js";
import { GatewayStateOwnerContentionError } from "../../infra/gateway-state-owner.js";
import {
  packageActivationIdentity,
  resolvePackageActivationAnchor,
} from "../../infra/package-update-activation-journal.js";
import { readPackageActivationReceipt } from "../../infra/package-update-activation.js";
import * as sqliteWorkerStore from "../../infra/sqlite-worker-store.js";
import * as updateCheck from "../../infra/update-check.js";
import { createManagedHandoffRecoveryFixture } from "../../infra/update-managed-service-handoff-recovery.test-support.js";
import { inspectUpdateRunDriver, readUpdateRunDriver } from "../../infra/update-run-driver.js";
import {
  acknowledgeAbandonedUpdateRun,
  createUpdateRun,
  finishUpdateRun,
  getUpdateRun,
  listUpdateRuns,
  recordUpdateRunPhase,
  recordUpdateRunStep,
} from "../../infra/update-run-ledger.js";
import type { UpdateRunRecord } from "../../infra/update-run-record.js";
import { readUpdateRunStatus } from "../../infra/update-run-status.js";
import { ABANDONED_UPDATE_RUN_MS } from "../../infra/update-run-timeouts.js";
import { ExitError } from "../../runtime.js";
import { getFileLockProcessStartTime } from "../../shared/pid-alive.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { runRegisteredCli } from "../../test-utils/command-runner.js";
import {
  createLegacyLauncherFixture,
  legacyLauncherSource,
} from "../../update/legacy-launcher.test-support.js";
import { writeFixtureJsonSync } from "../cli-fixtures.test-support.js";
import { withCliProcessScope } from "../runtime-cleanup-scope.js";
import { registerUpdateCli } from "../update-cli.js";
import { updateRepairCommand } from "./update-repair-command.js";

const mocks = vi.hoisted(() => ({
  finalize: vi.fn(async (_opts: unknown, _recoveryRunIds?: readonly string[]) => {}),
  readConfig: vi.fn(async () => ({ valid: true, config: {} })),
  resolveChannel: vi.fn(async () => ({ tag: "latest", version: "2026.9.3" as string | null })),
  configWriteAllowed: vi.fn(),
  ownershipAllowed: vi.fn(async () => {}),
  resolveRoot: vi.fn(async () => ""),
  reachable: vi.fn(async () => ({
    reachable: true,
    gatewayVersion: "2026.9.3",
    gatewayBuildId: "installed-build" as string | null,
    activatedPluginErrors: [] as { id: string; error: string }[],
    channelProbeErrors: [] as { id: string; error: string }[],
  })),
  readiness: vi.fn<
    typeof import("../daemon-cli/restart-health-probe.js").waitForGatewayHttpReadiness
  >(async () => ({ healthz: 200, readyz: 200 })),
  runtime: { log: vi.fn(), error: vi.fn(), writeJson: vi.fn(), exit: vi.fn() },
}));

vi.mock("../../config/config.js", () => ({
  assertConfigWriteAllowedInCurrentMode: mocks.configWriteAllowed,
  readConfigFileSnapshot: mocks.readConfig,
}));
vi.mock("../../state/openclaw-state-ownership-preflight.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/openclaw-state-ownership-preflight.js")>()),
  assertOpenClawStateWriteAllowedAtPath: mocks.ownershipAllowed,
}));
vi.mock("../daemon-cli/restart-health-probe.js", () => ({
  resolveGatewayRestartProbeContext: async () => ({ config: {}, auth: undefined }),
  confirmGatewayReachable: mocks.reachable,
  waitForGatewayHttpReadiness: mocks.readiness,
}));
vi.mock("./update-command-finalize.js", () => ({ updateFinalizeCommand: mocks.finalize }));
vi.mock("../../infra/update-check.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/update-check.js")>()),
  resolveNpmChannelTag: mocks.resolveChannel,
}));
vi.mock("./shared.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./shared.js")>()),
  resolveUpdateRoot: mocks.resolveRoot,
}));
vi.mock("../../runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime.js")>()),
  defaultRuntime: mocks.runtime,
}));

const tempDirs = createTempDirTracker();
const now = Date.now();

function seedRun(
  params: {
    phase?: UpdateRunRecord["phase"];
    driver?: "live" | "exited" | "reused";
    ageMs?: number;
  } = {},
) {
  vi.mocked(Date.now).mockReturnValue(now - (params.ageMs ?? 3_600_000));
  let driver = params.driver ? readUpdateRunDriver() : undefined;
  if (params.driver && !driver) {
    throw new Error("Test process identity is unavailable");
  }
  if (driver && params.driver === "exited") {
    const child = spawnSync(process.execPath, ["-e", ""], { timeout: 5_000 });
    expect(child.status).toBe(0);
    driver = { ...driver, pid: child.pid };
  } else if (driver && params.driver === "reused") {
    driver = { ...driver, startIdentity: String(Number(driver.startIdentity) + 1) };
  }
  const run = createUpdateRun({
    trigger: "control-ui",
    before: { version: "2026.9.2" },
    ...(driver ? { origin: { driver } } : {}),
  });
  if (params.phase) {
    recordUpdateRunPhase(run.runId, params.phase);
  }
  vi.mocked(Date.now).mockReturnValue(now);
  return getUpdateRun(run.runId)!;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(Date, "now").mockReturnValue(now);
  vi.stubEnv("OPENCLAW_STATE_DIR", tempDirs.make("openclaw-update-repair-"));
  const root = tempDirs.make("openclaw-update-repair-install-");
  fs.mkdirSync(path.join(root, "dist"));
  writeFixtureJsonSync(path.join(root, "package.json"), { version: "2026.9.3" });
  writeFixtureJsonSync(path.join(root, "dist", "build-info.json"), { buildId: "installed-build" });
  mocks.resolveRoot.mockResolvedValue(root);
  mocks.readConfig.mockResolvedValue({ valid: true, config: {} });
  mocks.resolveChannel.mockReset().mockResolvedValue({ tag: "latest", version: "2026.9.3" });
  mocks.reachable.mockResolvedValue({
    reachable: true,
    gatewayVersion: "2026.9.3",
    gatewayBuildId: "installed-build",
    activatedPluginErrors: [],
    channelProbeErrors: [],
  });
  mocks.readiness.mockResolvedValue({ healthz: 200, readyz: 200 });
});

afterEach(async () => {
  await closeOpenClawStateDatabaseAsync();
  closeOpenClawStateDatabaseForTest();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  tempDirs.cleanup();
});

describe("update repair ledger recovery", () => {
  it("refreshes the selected legacy launcher only after repair admission", async () => {
    const fixture = createLegacyLauncherFixture(process.env.OPENCLAW_STATE_DIR!);
    mocks.resolveRoot.mockResolvedValue(fixture.root);
    mocks.ownershipAllowed.mockRejectedValueOnce(new Error("read-only fixture"));
    await expect(updateRepairCommand({ json: true })).rejects.toThrow("read-only fixture");
    expect(fs.readFileSync(fixture.launcher, "utf8")).toBe(legacyLauncherSource);
    await updateRepairCommand({ json: true });
    expect(fs.readFileSync(fixture.launcher, "utf8")).not.toBe(legacyLauncherSource);
    expect(fs.readFileSync(fixture.trial, "utf8")).toBe(fixture.record);
  });
  it("tells operators to stop the live Gateway owner before repair", async () => {
    const run = seedRun();
    mocks.ownershipAllowed.mockRejectedValueOnce(
      new GatewayStateOwnerContentionError("/fixture/state/openclaw.sqlite"),
    );
    await expect(updateRepairCommand({ json: true })).rejects.toThrow(
      /Stop the Gateway first \(openclaw gateway stop --force\)/,
    );
    expect(mocks.finalize).not.toHaveBeenCalled();
    expect(getUpdateRun(run.runId)).toEqual(run);
    expect(mocks.reachable).not.toHaveBeenCalled();
  });
  it.each(["aborted", "publishing"])(
    "exits nonzero while a released %s package record remains pending",
    async (phase) => {
      const installKey = await mocks.resolveRoot();
      const anchor = resolvePackageActivationAnchor(installKey);
      fs.mkdirSync(anchor, { mode: 0o700 });
      const journal = path.join(anchor, "operation.sqlite");
      const operationId = randomUUID();
      const db = new DatabaseSync(journal);
      fs.chmodSync(journal, 0o600);
      try {
        db.exec("CREATE TABLE package_activation (slot INTEGER, phase TEXT, descriptor_json TEXT)");
        db.prepare("INSERT INTO package_activation VALUES (1, ?, ?)").run(
          phase,
          JSON.stringify({
            version: 1,
            operationId,
            authority: { installKey },
            anchorIdentity: packageActivationIdentity(anchor, true),
            journalIdentity: packageActivationIdentity(journal, false),
            parentIdentity: packageActivationIdentity(path.dirname(anchor), "parent"),
          }),
        );
      } finally {
        db.close();
      }
      const before = fs.readFileSync(journal);

      await runRegisteredCli({
        register: registerUpdateCli,
        argv: ["update", "repair", "--yes", "--json"],
      });

      expect(mocks.runtime.exit).toHaveBeenCalledWith(1);
      expect(mocks.runtime.error).toHaveBeenCalledWith(
        expect.stringContaining(path.join(anchor, "recovery.mjs")),
      );
      expect(mocks.finalize).not.toHaveBeenCalled();
      expect(readPackageActivationReceipt(installKey)).toMatchObject({ phase, operationId });
      expect(fs.readFileSync(journal)).toEqual(before);
    },
  );

  it.each([
    { legacy: true, target: "2026.9.3" },
    { legacy: false, target: "2026.9.2" },
    { legacy: false, target: "2026.9.2", tag: "preview-2026.9.2" },
  ])(
    "acknowledges a package-owner refusal without maintenance ($legacy)",
    async ({ legacy, target, tag }) => {
      const run = createUpdateRun({
        trigger: "cli",
        before: { version: "2026.9.2" },
        ...(tag ? { target: { tag } } : {}),
      });
      const tagLookup = tag
        ? vi.spyOn(updateCheck, "fetchNpmTagVersion").mockResolvedValue({ tag, version: target })
        : undefined;
      const detail =
        "Update refused: package manager owner is unknown; no changes were made. Run this OpenClaw install through its active npm, pnpm, or Bun global shim, or reinstall it with that package manager, then retry.";
      const captureSteps: UpdateRunRecord["steps"] = [
        {
          step: "original-state-capture",
          status: "completed",
          detail: "Original state retained for manual recovery.",
        },
        {
          step: "warning:original-state-capture:1",
          status: "completed",
          detail: "Optional plugin files could not be captured.",
        },
      ];
      recordUpdateRunStep(run.runId, { step: "driver:adopted", status: "completed" });
      if (legacy) {
        recordUpdateRunStep(run.runId, { step: "requested", status: "failed", detail });
      } else {
        recordUpdateRunStep(run.runId, { step: "installation-inspection", status: "in_progress" });
        for (const step of captureSteps) {
          recordUpdateRunStep(run.runId, step);
        }
      }
      finishUpdateRun(run.runId, {
        status: legacy ? "failed" : "skipped",
        reason: legacy ? "update-failed" : "unmanaged-package-install",
      });
      mocks.resolveChannel.mockResolvedValue({ tag: "latest", version: target });

      await runRegisteredCli({
        register: registerUpdateCli,
        argv: ["update", "repair", "--yes", "--json"],
      });

      expect(mocks.finalize).not.toHaveBeenCalled();
      expect(mocks.reachable).not.toHaveBeenCalled();
      expect(mocks.readiness).not.toHaveBeenCalled();
      if (tagLookup) {
        expect(tagLookup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ tag }));
      }
      const runStatus = await readUpdateRunStatus();
      if ("runStatusError" in runStatus) {
        throw new Error(runStatus.runStatusError);
      }
      // The acknowledged refusal never started an update, so it is not the last result.
      expect(runStatus.lastRun).toBeUndefined();
      const refusal = getUpdateRun(run.runId)!;
      expect(refusal).toMatchObject({
        runId: run.runId,
        status: "skipped",
        reason: "unmanaged-package-install",
      });
      expect(refusal.steps).toContainEqual(
        expect.objectContaining({ step: "reconcile:acknowledged", status: "completed" }),
      );
      if (legacy) {
        expect(refusal.steps).toContainEqual(
          expect.objectContaining({ step: "requested", detail }),
        );
      } else {
        expect(refusal.steps).toEqual(
          expect.arrayContaining(captureSteps.map((step) => expect.objectContaining(step))),
        );
      }
      expect(mocks.runtime.writeJson).toHaveBeenCalledWith(
        expect.objectContaining({
          status: "ok",
          coreUpdate: "completed",
          mode: "repair",
          restart: false,
          reconciledRuns: [run.runId],
        }),
      );
      await updateRepairCommand({});
      expect(mocks.finalize).toHaveBeenCalledExactlyOnceWith({}, [], undefined, undefined);
    },
  );

  it.each([
    "newer target",
    "unknown target",
    "mutated run",
    "unknown capture warning",
    "failed capture warning",
    "different failure",
    "new run during lookup",
  ])("does not acknowledge a refusal with %s", async (problem) => {
    const run = createUpdateRun({ trigger: "cli" });
    recordUpdateRunStep(run.runId, {
      step: "requested",
      status: "failed",
      detail:
        problem === "different failure"
          ? "Registry unavailable; no changes were made."
          : "Update refused: package manager owner is unknown; no changes were made.",
    });
    if (problem === "mutated run") {
      recordUpdateRunStep(run.runId, { step: "finalize:doctor", status: "failed" });
    }
    if (problem === "unknown capture warning") {
      recordUpdateRunStep(run.runId, {
        step: "warning:original-state-capture:restore",
        status: "completed",
      });
    } else if (problem === "failed capture warning") {
      recordUpdateRunStep(run.runId, {
        step: "warning:original-state-capture:1",
        status: "failed",
      });
    }
    finishUpdateRun(run.runId, { status: "failed", reason: "update-failed" });
    const before = getUpdateRun(run.runId);
    mocks.resolveChannel.mockImplementationOnce(async () => {
      if (problem === "new run during lookup") {
        vi.mocked(Date.now).mockReturnValue(now + 1);
        const newer = createUpdateRun({ trigger: "cli" });
        finishUpdateRun(newer.runId, { status: "failed", reason: "doctor-failed" });
      }
      return {
        tag: "latest",
        version:
          problem === "unknown target"
            ? null
            : problem === "newer target"
              ? "2026.9.4"
              : "2026.9.3",
      };
    });

    await updateRepairCommand({});

    expect(getUpdateRun(run.runId)).toEqual(before);
    expect(mocks.finalize).toHaveBeenCalledOnce();
  });

  it.each(["self", "parent"] as const)(
    "continues repair within its owning %s run",
    async (owner) => {
      const run = seedRun({ phase: "validating", driver: "live", ageMs: 60_000 });
      if (owner === "parent") {
        const driver = readUpdateRunDriver();
        const start = getFileLockProcessStartTime(process.ppid);
        if (!driver || start === null) {
          throw new Error("Controlling parent identity is unavailable");
        }
        recordUpdateRunPhase(run.runId, "validating", {
          origin: { driver: { ...driver, pid: process.ppid, startIdentity: String(start) } },
        });
      }
      vi.stubEnv("OPENCLAW_UPDATE_RUN_ID", run.runId);

      await updateRepairCommand({});

      expect(mocks.finalize).toHaveBeenCalledExactlyOnceWith({}, []);
      expect(getUpdateRun(run.runId)).toMatchObject({
        status: "running",
        phase: "validating",
        steps: expect.arrayContaining([
          expect.objectContaining({ step: "finalize:repair-continuation", status: "completed" }),
        ]),
      });
      expect(mocks.reachable).not.toHaveBeenCalled();
    },
  );

  it.each(["live", "unrelated inherited ID", "unrecorded adopter", "recent request"] as const)(
    "preserves the %s and refuses maintenance",
    async (owner) => {
      const young = owner === "recent request";
      const unobserved = owner === "unrelated inherited ID";
      const run = seedRun({
        phase: young ? undefined : "validating",
        driver: owner === "recent request" ? undefined : "live",
        ageMs: young ? 60_000 : undefined,
      });
      if (unobserved) {
        recordUpdateRunPhase(run.runId, "validating", {
          origin: { driver: { ...run.origin.driver!, host: "other-host.invalid" } },
        });
      }
      if (owner === "unrecorded adopter") {
        recordUpdateRunStep(run.runId, {
          step: "driver:identity-unavailable",
          status: "completed",
        });
      }
      if (owner === "unrelated inherited ID" || owner === "unrecorded adopter") {
        vi.stubEnv("OPENCLAW_UPDATE_RUN_ID", run.runId);
      }
      const current = getUpdateRun(run.runId)!;
      const pending = updateRepairCommand({});
      await expect(pending).rejects.toThrow(
        `Update ${run.runId} remains recorded as running (${run.phase});`,
      );
      if (owner === "live") {
        for (const detail of [
          `PID ${run.origin.driver!.pid}`,
          current.origin.driver!.host,
          unobserved ? "liveness: not observed" : "liveness: alive",
          `started ${new Date(run.createdAtMs).toISOString()}`,
          "age 3600s",
          `last activity ${new Date(current.updatedAtMs).toISOString()}`,
          "stop it through its owning host",
          "openclaw update repair",
        ]) {
          await expect(pending).rejects.toThrow(detail);
        }
      }
      if (owner === "unrecorded adopter") {
        await expect(pending).rejects.toThrow("unrecorded adopter");
        expect(getUpdateRun(run.runId)?.steps).not.toContainEqual(
          expect.objectContaining({ step: "finalize:repair-continuation" }),
        );
      }
      expect(getUpdateRun(run.runId)).toEqual(current);
      expect(mocks.finalize).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, "staging"] as const)(
    "repairs an abandoned %s row through the public command without maintenance",
    async (phase) => {
      const run = seedRun({ phase });
      vi.mocked(Date.now).mockReturnValue(run.updatedAtMs);
      recordUpdateRunStep(run.runId, {
        step: "preflight",
        status: "failed",
        failureFacts: [
          { check: "preflight", code: "preflight-failed", message: "Old preflight failure" },
        ],
      });
      vi.mocked(Date.now).mockReturnValue(now);

      await runRegisteredCli({ register: registerUpdateCli, argv: ["update", "repair", "--json"] });

      expect(getUpdateRun(run.runId)).toMatchObject({ status: "failed", reason: "abandoned" });
      expect(listUpdateRuns({ active: true })).toEqual([]);
      expect(mocks.finalize).not.toHaveBeenCalled();
      expect(mocks.runtime.writeJson).toHaveBeenCalledWith(
        expect.objectContaining({
          status: "ok",
          mode: "repair",
          restart: false,
          reconciledRuns: [run.runId],
        }),
      );
      expect(mocks.runtime.exit).not.toHaveBeenCalledWith(1);
      const repaired = getUpdateRun(run.runId)!;
      expect(
        formatUpdateRestartStatusValue(
          { kind: "update", status: "error", ts: now, stats: { runId: run.runId } },
          { warn: (message) => `warning: ${message}`, muted: (message) => `muted: ${message}` },
        ),
      ).toBe(
        "muted: ℹ️ OpenClaw abandoned update reconciled.\nFor details, open Settings → Updates in the OpenClaw app or run `openclaw update status` in your terminal.",
      );
      expect(getUpdateRun(run.runId)).toEqual(repaired);
      await updateRepairCommand({});
      expect(mocks.finalize).toHaveBeenCalledExactlyOnceWith({}, [], undefined, undefined);
      expect(getUpdateRun(run.runId)).toMatchObject({ status: "failed", reason: "abandoned" });
    },
  );

  it.each([
    { driver: "exited", ageMs: 60_000 },
    { driver: "reused", ageMs: 60_000 },
  ] as const)("repairs a dead driver without maintenance: %j", async (fixture) => {
    const run = seedRun(fixture);
    const recorded = getUpdateRun(run.runId);
    expect(await readUpdateRunStatus()).toMatchObject({
      abandonedRun: {
        runId: run.runId,
        rule: "inactive-driver-dead",
        nextAction: "Run `openclaw update repair` before retrying the update.",
      },
    });
    expect(getUpdateRun(run.runId)).toEqual(recorded);

    await runRegisteredCli({ register: registerUpdateCli, argv: ["update", "repair"] });

    expect(getUpdateRun(run.runId)).toMatchObject({
      status: "failed",
      phase: "finished",
      reason: "abandoned",
      steps: expect.arrayContaining([
        expect.objectContaining({ step: "reconcile:acknowledged", status: "completed" }),
      ]),
    });
    expect(listUpdateRuns({ active: true })).toEqual([]);
    expect(listUpdateRuns()).toHaveLength(1);
    expect(mocks.finalize).not.toHaveBeenCalled();
    expect(mocks.runtime.log).toHaveBeenCalledWith(
      "Gateway is healthy. Reconciled 1 abandoned update run. No maintenance or service restart was needed.",
    );
    expect(mocks.runtime.exit).not.toHaveBeenCalledWith(1);
  });

  it.each(["exited", "reused"] as const)(
    "settles a %s repair driver before later maintenance can fail",
    async (driver) => {
      const run = seedRun({ phase: "repairing", driver, ageMs: 60_000 });
      recordUpdateRunStep(run.runId, { step: "finalize:doctor", status: "in_progress" });
      let observedBeforeMaintenance: UpdateRunRecord | undefined;
      mocks.finalize.mockImplementationOnce(async () => {
        observedBeforeMaintenance = getUpdateRun(run.runId);
        throw new Error("Later maintenance failed");
      });

      await expect(updateRepairCommand({ yes: true })).rejects.toThrow("Later maintenance failed");

      expect(observedBeforeMaintenance).toMatchObject({
        phase: "finished",
        status: "failed",
        reason: "abandoned",
      });
      expect(getUpdateRun(run.runId)).toEqual(observedBeforeMaintenance);
      expect(observedBeforeMaintenance?.steps).not.toContainEqual(
        expect.objectContaining({ step: "reconcile:acknowledged" }),
      );
    },
  );

  it("reports cancelled custody it retains from the healthy-Gateway shortcut", async () => {
    const run = seedRun();
    finishUpdateRun(run.runId, { status: "failed", reason: "abandoned" });
    const root = fs.realpathSync(await mocks.resolveRoot());
    const handoff = createManagedHandoffRecoveryFixture(root);
    handoff.seedCancellation({ ageMs: 60_000 });
    handoff.processCensus.unverifiedPids.push(81236);
    const family = handoff.rows();

    await expect(withCliProcessScope(() => updateRepairCommand({ json: true }))).rejects.toEqual(
      new ExitError(2),
    );

    expect(mocks.finalize).not.toHaveBeenCalled();
    expect(mocks.runtime.writeJson).toHaveBeenCalledExactlyOnceWith({
      status: "warning",
      coreUpdate: "pending",
      mode: "repair",
      restart: false,
      reconciledRuns: [run.runId],
      message: expect.stringContaining("Gateway is healthy"),
      nextAction: expect.stringContaining("openclaw update repair"),
      retainedUpdateCustody: {
        key: root,
        owner: "original-owner",
        leaseVersion: 4,
        lastActivityAt: new Date(family[0]!.updated_at).toISOString(),
        reason: expect.stringContaining(
          "Handoff descendants remain alive or unverified: PID 81236",
        ),
      },
    });
    expect(handoff.rows()).toEqual(family);
  });

  it.each([1, 3])(
    "acknowledges a recently abandoned update after %s dry runs without maintenance",
    async (previews) => {
      const run = seedRun({ phase: "staging" });
      vi.mocked(Date.now).mockReturnValue(now - 60_000);
      finishUpdateRun(run.runId, { status: "failed", reason: "abandoned" });
      vi.mocked(Date.now).mockReturnValue(now);
      const recordPreviews = Array.from({ length: previews }, () => {
        const preview = createUpdateRun({ trigger: "cli" });
        recordUpdateRunPhase(preview.runId, "staging");
        finishUpdateRun(preview.runId, { status: "skipped", reason: "dry-run" });
        return preview.runId;
      });
      const recorded = recordPreviews.map((runId) => getUpdateRun(runId));

      await updateRepairCommand({});

      expect(mocks.finalize).not.toHaveBeenCalled();
      expect(getUpdateRun(run.runId)?.steps).toContainEqual(
        expect.objectContaining({ step: "reconcile:acknowledged", status: "completed" }),
      );
      expect(recordPreviews.map((runId) => getUpdateRun(runId))).toEqual(recorded);
    },
  );

  it("leaves an abandoned update behind 100 previews outside repair", async () => {
    const run = seedRun({ phase: "staging" });
    vi.mocked(Date.now).mockReturnValue(now - 60_000);
    finishUpdateRun(run.runId, { status: "failed", reason: "abandoned" });
    vi.mocked(Date.now).mockReturnValue(now);
    for (let i = 0; i < 100; i += 1) {
      const preview = createUpdateRun({ trigger: "cli" });
      finishUpdateRun(preview.runId, { status: "skipped", reason: "dry-run" });
    }
    const recorded = getUpdateRun(run.runId);

    await updateRepairCommand({});

    expect(mocks.finalize).toHaveBeenCalledExactlyOnceWith({}, [], undefined, undefined);
    expect(getUpdateRun(run.runId)).toEqual(recorded);
  });

  it.each([
    ["skipped", "already-current"],
    ["failed", "build-failed"],
  ] as const)("does not look past a %s/%s run preceding a preview", async (status, reason) => {
    const run = seedRun({ phase: "staging", ageMs: 90_000 });
    vi.mocked(Date.now).mockReturnValue(now - 60_000);
    finishUpdateRun(run.runId, { status: "failed", reason: "abandoned" });
    vi.mocked(Date.now).mockReturnValue(now - 30_000);
    const intervening = createUpdateRun({ trigger: "cli" });
    recordUpdateRunPhase(intervening.runId, "staging");
    finishUpdateRun(intervening.runId, { status, reason });
    vi.mocked(Date.now).mockReturnValue(now);
    const preview = createUpdateRun({ trigger: "cli" });
    recordUpdateRunPhase(preview.runId, "staging");
    finishUpdateRun(preview.runId, { status: "skipped", reason: "dry-run" });
    const readRuns = () => [run, intervening, preview].map((item) => getUpdateRun(item.runId));
    const recorded = readRuns();

    await updateRepairCommand({});

    expect(mocks.finalize).toHaveBeenCalledOnce();
    expect(readRuns()).toEqual(recorded);
  });

  it.each(["matching", "renamed-host sibling", "other"] as const)(
    "leaves a %s pending --no-restart activation to Gateway start after 30 minutes",
    async (trialOwner) => {
      const run = seedRun({ phase: "activating", ageMs: ABANDONED_UPDATE_RUN_MS * 2 });
      const sibling =
        trialOwner === "renamed-host sibling"
          ? seedRun({ phase: "validating", driver: "live" })
          : undefined;
      if (sibling) {
        recordUpdateRunPhase(sibling.runId, "validating", {
          origin: { driver: { ...sibling.origin.driver!, host: "other-host.invalid" } },
        });
      }
      const recorded = listUpdateRuns();
      const releases = path.join(process.env.OPENCLAW_STATE_DIR!, "git-install", "releases");
      fs.mkdirSync(releases, { recursive: true });
      writeFixtureJsonSync(path.join(releases, ".trial"), {
        v: 2,
        runId: trialOwner === "other" ? "other-run" : run.runId,
        phase: "pending",
        attempts: 0,
      });

      if (trialOwner !== "other") {
        await expect(updateRepairCommand({})).rejects.toThrow(
          `Update ${run.runId}: prepared and waiting for the next Gateway start`,
        );
        expect(mocks.finalize).not.toHaveBeenCalled();
        expect(listUpdateRuns()).toEqual(recorded);
      } else {
        await updateRepairCommand({});
        expect(mocks.finalize).toHaveBeenCalledWith({}, [run.runId], undefined, undefined);
      }
    },
  );

  it("keeps a pending activation while exclusive repair retires a sibling from a renamed host", async () => {
    const sibling = seedRun({ phase: "validating", driver: "live" });
    recordUpdateRunPhase(sibling.runId, "validating", {
      origin: { driver: { ...sibling.origin.driver!, host: "other-host.invalid" } },
    });
    vi.mocked(Date.now).mockReturnValue(now - ABANDONED_UPDATE_RUN_MS * 2);
    recordUpdateRunPhase(sibling.runId, "validating");
    vi.mocked(Date.now).mockReturnValue(now);
    const run = seedRun({ phase: "activating", ageMs: ABANDONED_UPDATE_RUN_MS * 2 });
    const releases = path.join(process.env.OPENCLAW_STATE_DIR!, "git-install", "releases");
    fs.mkdirSync(releases, { recursive: true });
    writeFixtureJsonSync(path.join(releases, ".trial"), {
      v: 2,
      runId: run.runId,
      phase: "pending",
      attempts: 0,
    });

    await withCliProcessScope(async () => {
      await expect(updateRepairCommand({})).rejects.toThrow(
        `Update ${run.runId}: prepared and waiting for the next Gateway start`,
      );
    });

    expect(getUpdateRun(sibling.runId)).toMatchObject({ status: "failed", reason: "abandoned" });
    expect(getUpdateRun(run.runId)).toEqual(run);
    expect(mocks.finalize).not.toHaveBeenCalled();
  });

  it.each([0, 1])(
    "keeps the lightweight repair window separate from acknowledgment (%sms)",
    async (offset) => {
      const run = seedRun();
      vi.mocked(Date.now).mockReturnValue(now - ABANDONED_UPDATE_RUN_MS - offset);
      finishUpdateRun(run.runId, { status: "failed", reason: "abandoned" });
      vi.mocked(Date.now).mockReturnValue(now);
      const recorded = getUpdateRun(run.runId);

      await updateRepairCommand({});

      if (offset > 0) {
        expect(mocks.finalize).toHaveBeenCalledWith({}, [run.runId], undefined, undefined);
        expect(getUpdateRun(run.runId)).toEqual(recorded);
      } else {
        expect(mocks.finalize).not.toHaveBeenCalled();
        expect(getUpdateRun(run.runId)?.steps).toContainEqual(
          expect.objectContaining({ step: "reconcile:acknowledged", status: "completed" }),
        );
      }
    },
  );

  it.each(["driver activity", "newer post-core history"] as const)(
    "rechecks %s after Gateway health inspection",
    async (change) => {
      const run = seedRun({ phase: "staging" });
      mocks.readiness.mockImplementationOnce(async () => {
        if (change === "driver activity") {
          recordUpdateRunStep(run.runId, {
            step: "build",
            status: "in_progress",
            startedAtMs: now,
          });
        } else {
          const newer = seedRun({ ageMs: 60_000, phase: "activating" });
          finishUpdateRun(newer.runId, { status: "failed", reason: "abandoned" });
        }
        return { healthz: 200, readyz: 200 };
      });
      await expect(updateRepairCommand({})).rejects.toThrow(
        change === "driver activity"
          ? "remains recorded as running"
          : /openclaw update repair.*openclaw gateway stop/,
      );
      if (change === "driver activity") {
        expect(getUpdateRun(run.runId)?.status).toBe("running");
      } else {
        expect(getUpdateRun(run.runId)).toEqual(run);
        expect(mocks.runtime.log).not.toHaveBeenCalledWith(expect.stringContaining("Reconciled"));
      }
      expect(mocks.finalize).not.toHaveBeenCalled();
    },
  );

  it.each<{
    opts?: Parameters<typeof updateRepairCommand>[0];
    phase?: UpdateRunRecord["phase"];
    reconciled?: boolean;
    failedStep?: boolean;
  }>([
    { opts: { channel: "beta" } },
    { opts: { acceptCapabilities: true } },
    { phase: "activating" },
    { phase: "restarting" },
    { phase: "verifying" },
    { phase: "repairing" },
    { phase: "verifying", reconciled: true },
    { failedStep: true },
  ])(
    "retains full repair for post-core work or explicit changes: %j",
    async ({ opts = {}, phase, reconciled, failedStep }) => {
      const run = seedRun({ phase: phase === "repairing" ? "verifying" : phase });
      vi.mocked(Date.now).mockReturnValue(run.updatedAtMs);
      if (phase === "repairing") {
        recordUpdateRunPhase(run.runId, phase);
      }
      if (failedStep) {
        recordUpdateRunStep(run.runId, { step: "finalize:doctor", status: "failed" });
      }
      vi.mocked(Date.now).mockReturnValue(now);
      if (reconciled) {
        finishUpdateRun(run.runId, { status: "failed", reason: "abandoned" });
      }
      const recorded = getUpdateRun(run.runId);
      mocks.finalize.mockRejectedValueOnce(new Error("Stop the service through its owner"));
      await expect(updateRepairCommand(opts)).rejects.toThrow("Stop the service through its owner");
      expect(getUpdateRun(run.runId)).toEqual(recorded);
      if (failedStep) {
        expect(getUpdateRun(run.runId)?.status).toBe("running");
      }
      expect(mocks.finalize).toHaveBeenCalledWith(opts, [run.runId], undefined, undefined);
    },
  );

  it.each([
    { step: "activating", reason: "abandoned", acknowledged: false, overflow: false },
    { step: "finalize:plugins", reason: "doctor-failed", acknowledged: false, overflow: false },
    { step: "finalize:doctor", reason: undefined, acknowledged: false, overflow: false },
    { step: "activating", reason: "abandoned", acknowledged: true, overflow: false },
    { step: "activating", reason: "abandoned", acknowledged: false, overflow: true },
  ])(
    "checks newer post-core history before ledger-only repair: %j",
    async ({ step, reason, acknowledged, overflow }) => {
      const old = seedRun({ ageMs: ABANDONED_UPDATE_RUN_MS * 4 });
      const newer = seedRun({ ageMs: ABANDONED_UPDATE_RUN_MS * 3 });
      vi.mocked(Date.now).mockReturnValue(now - ABANDONED_UPDATE_RUN_MS * 2);
      recordUpdateRunStep(newer.runId, { step, status: "completed" });
      finishUpdateRun(newer.runId, { status: "failed", reason });
      vi.mocked(Date.now).mockReturnValue(now);
      if (acknowledged) {
        acknowledgeAbandonedUpdateRun(newer.runId);
      }
      if (overflow) {
        for (let index = 0; index < 100; index++) {
          const run = createUpdateRun({ trigger: "cli" });
          finishUpdateRun(run.runId, { status: "skipped", reason: "already-current" });
        }
      }
      const recorded = listUpdateRuns();
      if (acknowledged) {
        await updateRepairCommand({});
        expect(getUpdateRun(old.runId)).toMatchObject({ status: "failed", reason: "abandoned" });
        expect(mocks.finalize).not.toHaveBeenCalled();
      } else {
        mocks.finalize.mockRejectedValueOnce(new Error("Stop the service through its owner"));
        await expect(updateRepairCommand({})).rejects.toThrow("Stop the service through its owner");
        if (!overflow) {
          expect(mocks.finalize).toHaveBeenCalledWith(
            {},
            [old.runId, newer.runId],
            undefined,
            undefined,
          );
        }
        expect(getUpdateRun(old.runId)).toEqual(old);
        expect(mocks.reachable).not.toHaveBeenCalled();
        expect(listUpdateRuns()).toEqual(recorded);
      }
    },
  );

  it.each([
    "newer post-core failure",
    "selected post-core marker",
    "newer preflight failure",
  ] as const)(
    "revalidates lightweight repair when %s appears before worker admission",
    async (change) => {
      vi.mocked(Date.now).mockRestore();
      const ownDriver = readUpdateRunDriver();
      if (!ownDriver) {
        throw new Error("The repair fixture requires its native process identity");
      }
      const driver = { ...ownDriver, startIdentity: String(Number(ownDriver.startIdentity) + 1) };
      expect(inspectUpdateRunDriver(driver)).toBe("dead");
      const created = createUpdateRun({ trigger: "control-ui", origin: { driver } });
      const createdAtMs = Date.now() - ABANDONED_UPDATE_RUN_MS * 2;
      openOpenClawStateDatabase()
        .db.prepare(
          "UPDATE update_runs SET created_at_ms = ?, updated_at_ms = ?, steps_json = ? WHERE run_id = ?",
        )
        .run(
          createdAtMs,
          createdAtMs,
          JSON.stringify([{ step: "requested", status: "in_progress", startedAtMs: createdAtMs }]),
          created.runId,
        );
      const before = getUpdateRun(created.runId)!;
      const createAdmission = sqliteWorkerStore.createSqliteWorkerWriteAdmission;
      let injected = false;
      let selectedAfterInjection: UpdateRunRecord | undefined;
      let added: UpdateRunRecord | undefined;
      const admission = vi
        .spyOn(sqliteWorkerStore, "createSqliteWorkerWriteAdmission")
        .mockImplementationOnce((assertCurrent, nativeLocations) => {
          const factory = createAdmission(assertCurrent, nativeLocations);
          return (operation) => {
            admission.mockRestore();
            expect(mocks.readiness).toHaveBeenCalledOnce();
            expect(getUpdateRun(created.runId)).toEqual(before);
            if (change === "selected post-core marker") {
              recordUpdateRunStep(created.runId, {
                step: "finalize:plugins",
                status: "failed",
                detail: "Synthetic interrupted plugin convergence",
              });
            } else {
              const newer = createUpdateRun({ trigger: "cli" });
              const postCore = change === "newer post-core failure";
              recordUpdateRunStep(newer.runId, {
                step: postCore ? "finalize:doctor" : "preflight",
                status: "failed",
              });
              added = finishUpdateRun(newer.runId, {
                status: "failed",
                reason: postCore ? "doctor-failed" : "preflight-failed",
              });
            }
            selectedAfterInjection = getUpdateRun(created.runId);
            injected = true;
            return factory(operation);
          };
        });
      try {
        await runRegisteredCli({ register: registerUpdateCli, argv: ["update", "repair"] });
        expect(injected).toBe(true);
        expect(mocks.finalize).not.toHaveBeenCalled();
        if (added) {
          expect(getUpdateRun(added.runId)).toEqual(added);
        }
        expect(listUpdateRuns()).toHaveLength(added ? 2 : 1);
        if (change === "newer preflight failure") {
          expect(mocks.runtime.error).not.toHaveBeenCalled();
          expect(mocks.runtime.exit).not.toHaveBeenCalledWith(1);
          expect(getUpdateRun(created.runId)).toMatchObject({
            status: "failed",
            reason: "abandoned",
            steps: expect.arrayContaining([
              expect.objectContaining({ step: "reconcile:acknowledged", status: "completed" }),
            ]),
          });
          expect(listUpdateRuns({ active: true })).toEqual([]);
          expect(mocks.runtime.log).toHaveBeenCalledWith(
            "Gateway is healthy. Reconciled 1 abandoned update run. No maintenance or service restart was needed.",
          );
        } else {
          expect(mocks.runtime.error).toHaveBeenCalledWith(
            expect.stringContaining("needs post-core maintenance"),
          );
          expect(mocks.runtime.exit).toHaveBeenCalledWith(1);
          expect(mocks.runtime.log).not.toHaveBeenCalledWith(expect.stringContaining("Reconciled"));
          expect(mocks.runtime.writeJson).not.toHaveBeenCalled();
          expect(getUpdateRun(created.runId)).toEqual(selectedAfterInjection);
          expect(getUpdateRun(created.runId)?.steps).not.toContainEqual(
            expect.objectContaining({ step: "reconcile:acknowledged" }),
          );
        }
      } finally {
        admission.mockRestore();
      }
    },
  );

  it.each([
    "version mismatch",
    "build mismatch",
    "missing running build",
    "missing installed build",
    "missing installed version",
    "config",
    "plugin",
    "channel-only outage",
    "readiness",
  ])("chooses repair from the serving generation's observed health: %s", async (problem) => {
    const run = seedRun();
    const root = await mocks.resolveRoot();
    if (problem === "missing installed build") {
      fs.unlinkSync(path.join(root, "dist", "build-info.json"));
    } else if (problem === "missing installed version") {
      fs.writeFileSync(path.join(root, "package.json"), "{}");
    }
    if (problem === "config") {
      mocks.readConfig.mockResolvedValue({ valid: false, config: {} });
    } else if (problem === "readiness") {
      mocks.readiness.mockResolvedValue({ healthz: 200, readyz: 503 });
    } else if (problem === "channel-only outage") {
      mocks.readiness.mockResolvedValue({
        healthz: 200,
        readyz: 503,
        coreReady: true,
        failingChannels: ["test"],
      });
    }
    mocks.reachable.mockResolvedValue({
      reachable: true,
      gatewayVersion: problem === "version mismatch" ? "2026.9.2" : "2026.9.3",
      gatewayBuildId:
        problem === "build mismatch"
          ? "previous-build"
          : problem === "missing running build"
            ? null
            : "installed-build",
      activatedPluginErrors: problem === "plugin" ? [{ id: "test", error: "failed" }] : [],
      channelProbeErrors:
        problem === "channel-only outage" ? [{ id: "test", error: "failed" }] : [],
    });
    if (problem === "channel-only outage") {
      await updateRepairCommand({});

      expect(mocks.finalize).not.toHaveBeenCalled();
      expect(getUpdateRun(run.runId)?.steps).toContainEqual(
        expect.objectContaining({ step: "reconcile:acknowledged", status: "completed" }),
      );
      expect(mocks.runtime.log).toHaveBeenCalledWith(
        expect.stringContaining(
          "Channel health warnings: test. Run openclaw channels status --probe.",
        ),
      );
      return;
    }
    mocks.finalize.mockRejectedValueOnce(new Error("Stop the service through its owner"));

    await expect(updateRepairCommand({})).rejects.toThrow("Stop the service through its owner");

    expect(getUpdateRun(run.runId)).toEqual(run);
    expect(mocks.finalize).toHaveBeenCalledWith({}, [run.runId], undefined, undefined);
    expect(mocks.runtime.log).not.toHaveBeenCalledWith(expect.stringContaining("Reconciled"));
  });
});
