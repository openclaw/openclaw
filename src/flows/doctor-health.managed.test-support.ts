// Register fixture mocks before loading maintenance owners.
import "./doctor-health.test-support.js";
import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { readWorkspaceStateSnapshot } from "../agents/workspace-state-store.js";
import { createCliTtyMock } from "../cli/test-runtime-capture.js";
import { maybeStopManagedServiceBeforeMutableUpdate } from "../cli/update-cli/update-command-service-maintenance.js";
import * as doctorConfigFlow from "../commands/doctor-config-flow.js";
import { mockDoctorServicePlatform } from "../commands/doctor-maintenance.state-owner.test-support.js";
import { collectSecurityWarnings } from "../commands/doctor-security.js";
import { resolveSqliteTranscriptArchiveDirectory } from "../config/sessions/session-accessor.sqlite-scope.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { ServiceInspectionError } from "../daemon/service-inspection-error.js";
import { seedCompletedRuntimePinMigration } from "../daemon/test-helpers/service-audit-runtime-pin.js";
import { sha256Hex } from "../infra/crypto-digest.js";
import { ExecApprovalsMigrationRequiredError } from "../infra/exec-approvals-migration-gate.js";
import {
  readExecApprovalsConfigRow,
  serializeExecApprovals,
  writeExecApprovalsConfigRow,
} from "../infra/exec-approvals-sqlite.js";
import { loadExecApprovalsReadOnly } from "../infra/exec-approvals-store.js";
import { tryAcquireGatewayStateOwner } from "../infra/gateway-state-owner.js";
import {
  detectLegacyExecApprovals,
  migrateLegacyExecApprovals,
} from "../infra/state-migrations.exec-approvals.js";
import * as mediaArchiveTransform from "../infra/state-migrations.media-persistence-transform.js";
import { migrateLegacyMediaPersistence } from "../infra/state-migrations.media-persistence.js";
import {
  detectLegacyWorkspaceState,
  migrateLegacyWorkspaceState,
} from "../infra/state-migrations.workspace-setup.js";
import { buildUpdateDoctorEnv } from "../infra/update-runner-doctor.js";
import { runUtf8CommandWithTimeout } from "../process/exec.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import {
  assertNoOpenClawAgentDatabaseLeases,
  claimOpenClawAgentDatabaseLease,
  releaseOpenClawAgentDatabaseLease,
} from "../state/openclaw-agent-db-lease.js";
import {
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
  OPENCLAW_AGENT_SCHEMA_VERSION,
} from "../state/openclaw-agent-db.js";
import { ensureSessionTranscriptArchiveSchema } from "../state/openclaw-agent-session-transcript-archive-schema.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import {
  createDoctorHealthContribution,
  renderStructuredHealthFindings,
} from "./doctor-health-contribution.js";
import { useDoctorHealthFixture } from "./doctor-health.fixture.test-support.js";
import { runDoctorHealthFlow } from "./doctor-health.js";
const { mocks, createDoctorRuntime, withDoctorState } =
  await import("./doctor-health.test-support.js");

type DoctorManagedRepairOutcome =
  | `interactive-${"ready" | "declined"}`
  | "ready"
  | "archive-verification"
  | `clean-stopped-${"repair" | "probe-timeout" | "owner-unknown" | "manager-unknown"}`
  | `clean-force-${"repair" | "inspect"}`
  | `update-${"no-restart" | "no-restart-stopped" | "parent-stopped" | "legacy"}`
  | `repair-${"failed" | "cancelled"}`
  | "store-close-failed"
  | "config-refused"
  | "workspace-cleanup-failed"
  | `approvals-${"malformed" | "conflicting" | "migrated"}`
  | "restart-unhealthy"
  | "ancestor-blocked";

function usesCurrentAgentSchema(outcome: DoctorManagedRepairOutcome) {
  return (
    outcome === "interactive-declined" ||
    outcome.startsWith("clean-") ||
    outcome.startsWith("update-") ||
    outcome === "archive-verification"
  );
}

export function registerDoctorManagedRepairTests(outcomes: readonly DoctorManagedRepairOutcome[]) {
  const fixture = useDoctorHealthFixture(
    outcomes.some(usesCurrentAgentSchema) ? ["main", "research"] : [],
  );
  it.each(outcomes)(
    "coordinates the matching managed writer through multi-agent repair: %s",
    (outcome) => runManagedRepair(outcome, fixture),
  );
}

async function runManagedRepair(
  outcome: DoctorManagedRepairOutcome,
  {
    materializeSharedStateDatabase,
    materializeCurrentAgentDatabases,
    openHistoricalAgentDatabase,
  }: ReturnType<typeof useDoctorHealthFixture>,
) {
  await withDoctorState(async (state) => {
    const { env } = state;
    const is = (...values: DoctorManagedRepairOutcome[]) => values.includes(outcome);
    materializeSharedStateDatabase(state.env);
    await seedCompletedRuntimePinMigration(state.env);
    const interactive = outcome.startsWith("interactive-");
    const legacyService = outcome === "interactive-ready" && process.platform === "linux";
    if (legacyService) {
      vi.stubEnv("XDG_CONFIG_HOME", state.stateDir);
      await state.writeText(
        "systemd/user/clawdbot-gateway.service",
        "[Service]\nExecStart=/usr/bin/node /opt/clawdbot/dist/entry.js gateway\n",
      );
    }
    const declined = outcome === "interactive-declined";
    const clean = declined || outcome.startsWith("clean-") || outcome.startsWith("update-");
    const archiveVerification = is("archive-verification", "update-parent-stopped");
    const current = usesCurrentAgentSchema(outcome);
    const inspectionOnly = outcome === "clean-force-inspect";
    const force = outcome.startsWith("clean-force-");
    const entries = {
      main: { workspace: state.workspaceDir },
      research: { workspace: state.path("research") },
    };
    const cfg: OpenClawConfig = { agents: { ownership: "explicit", entries } };
    const list = Object.entries(entries).map(([id, { workspace }]) => ({ id, workspace }));
    await state.writeConfig(current ? cfg : { agents: { list } });
    mocks.config.mockReturnValue(cfg);
    const configBefore = fs.readFileSync(state.configPath);
    const approvalsCase = outcome.startsWith("approvals-");
    const approvalsBlocked = approvalsCase && outcome !== "approvals-migrated";
    const approvalsPath = state.statePath("exec-approvals.json");
    const canonicalApprovals = {
      version: 1 as const,
      defaults: { security: "deny" as const },
      agents: {},
    };
    const approvalsBefore =
      outcome === "approvals-malformed"
        ? '{"version":1,"agents":'
        : serializeExecApprovals({ version: 1, defaults: { security: "full" }, agents: {} });
    if (approvalsCase) {
      fs.writeFileSync(approvalsPath, approvalsBefore);
      if (outcome === "approvals-conflicting") {
        writeExecApprovalsConfigRow({
          db: openOpenClawStateDatabase({ env }).db,
          file: canonicalApprovals,
        });
      }
    }
    if (outcome === "workspace-cleanup-failed") {
      fs.mkdirSync(state.workspaceDir, { recursive: true });
      fs.writeFileSync(
        path.join(state.workspaceDir, "openclaw-workspace-state.json"),
        JSON.stringify({ version: 1, setupCompletedAt: "2026-07-15T00:00:00.000Z" }),
      );
    }
    if (current) {
      materializeCurrentAgentDatabases(env);
    }
    const open = current ? openOpenClawAgentDatabase : openHistoricalAgentDatabase;
    const initial = open({ agentId: "main", env });
    const secondary = open({ agentId: "research", env });
    if (archiveVerification) {
      const bytes = Buffer.from(
        '{"type":"message","message":{"role":"user","content":"retained history"}}\n',
      );
      const archiveName = "retained.jsonl.deleted.1234";
      ensureSessionTranscriptArchiveSchema(initial.db);
      initial.db
        .prepare(
          `INSERT INTO session_transcript_archives
           (session_id,generation,session_key,reason,encoding,archive_blob,archive_sha256,
            archive_name,created_at,published_at)
           VALUES('retained','retained-generation','agent:main:retained','deleted','identity',?,?,?,1234,1234)`,
        )
        .run(bytes, sha256Hex(bytes), archiveName);
      const archiveDirectory = resolveSqliteTranscriptArchiveDirectory({
        agentId: "main",
        path: initial.path,
      });
      fs.mkdirSync(archiveDirectory, { recursive: true });
      fs.writeFileSync(path.join(archiveDirectory, archiveName), bytes);
    }
    if (!current) {
      secondary.db.close();
      initial.db.close();
    }
    closeOpenClawAgentDatabasesForTest();
    const leaseId = claimOpenClawAgentDatabaseLease({ agentId: "main", path: initial.path, env });
    const agentBefore = fs.readFileSync(initial.path);
    const expectUnchanged = () => {
      expect(fs.readFileSync(state.configPath)).toEqual(configBefore);
      expect(fs.readFileSync(initial.path)).toEqual(agentBefore);
    };
    const events: string[] = [];
    const work = new AsyncWorkScope();
    const cancellation = new DOMException("CLI stopping (SIGTERM)", "AbortError");
    const initiallyStopped =
      outcome.startsWith("clean-stopped-") || outcome === "update-no-restart-stopped";
    const inconclusiveActivation =
      outcome.startsWith("clean-stopped-") && outcome !== "clean-stopped-repair";
    const linuxService = is("clean-stopped-manager-unknown", "ready");
    if (linuxService) {
      mockDoctorServicePlatform("linux");
    }
    let running = !initiallyStopped;
    if (initiallyStopped) {
      releaseOpenClawAgentDatabaseLease(leaseId, { env });
    }
    const pid = outcome === "ancestor-blocked" ? process.pid : process.pid + 1;
    if (legacyService) {
      const wait = mocks.waitForGatewayHealthyRestart.getMockImplementation()!;
      mocks.waitForGatewayHealthyRestart.mockImplementationOnce(async (params) => {
        const result = await wait(params);
        result.portUsage.listeners.push({ pid });
        return result;
      });
    }
    mocks.resident.mockImplementation(() => (running ? { pid } : undefined));
    const packageRoot = process.cwd();
    mocks.packageRoot.mockReturnValue(packageRoot);
    const command = {
      programArguments: [process.execPath, path.join(packageRoot, "openclaw.mjs"), "gateway"],
      environment: {
        OPENCLAW_STATE_DIR: state.stateDir,
        OPENCLAW_CONFIG_PATH: state.configPath,
        OPENCLAW_GATEWAY_TOKEN: "doctor-managed-test-token",
      },
    };
    const stop = vi.fn(async () => {
      events.push("stop");
      running = false;
      releaseOpenClawAgentDatabaseLease(leaseId, { env });
    });
    const restart = vi.fn(async () => {
      if (outcome === "repair-cancelled") {
        const child = await runUtf8CommandWithTimeout(
          [process.execPath, "-e", 'process.stdout.write("restored")'],
          {},
        );
        expect(child).toMatchObject({ code: 0, stdout: "restored" });
      }
      events.push("restart");
      if (is("ready", "interactive-ready")) {
        for (const agentId of ["main", "research"]) {
          expect(() => assertNoOpenClawAgentDatabaseLeases(agentId, { env })).not.toThrow();
        }
      }
      // Pre-convergence refusals restore the prior runtime; otherwise all schemas must reopen.
      if (!is("repair-failed", "repair-cancelled", "config-refused")) {
        for (const agentId of ["main", "research"]) {
          const reopened = openOpenClawAgentDatabase({ agentId, env });
          expect(reopened.db.prepare("PRAGMA user_version").get()?.user_version).toBe(
            OPENCLAW_AGENT_SCHEMA_VERSION,
          );
        }
      }
      // Running-but-unverified readiness has separate coverage; this case remains stopped.
      running = outcome !== "restart-unhealthy";
      return { outcome: "completed" as const };
    });
    const start = vi.fn(async () => {
      events.push("start");
      running = true;
    });
    mocks.service.mockReturnValue({
      readCommand: async () => {
        if (!events.includes("repair")) {
          return command;
        }
        if (outcome === "clean-stopped-probe-timeout") {
          throw new ServiceInspectionError("systemd-inspection-deadline-exceeded");
        }
        return outcome === "clean-stopped-owner-unknown" ? null : command;
      },
      readRuntime: async () => ({
        status: running ? "running" : "stopped",
        systemd:
          outcome === "clean-stopped-manager-unknown" && events.includes("repair")
            ? undefined
            : { managerUid: process.getuid?.() ?? 2001 },
        ...(running ? { pid } : {}),
      }),
      readLoadState: async () => ({ status: running ? "loaded" : "not-loaded" }),
      isLoaded: async () => running,
      // Stopping the process leaves the native autostart policy unchanged.
      isEnabled: async () => true,
      stop,
      start,
      restart,
    });
    mocks.runContributions.mockImplementation(async (ctx) => {
      events.push("repair");
      // Doctor's own stop holds diagnostics for after the restart; an updater's run does not.
      expect(ctx.afterRestartContributions !== undefined).toBe(
        ctx.gatewayMaintenanceActive === true && !outcome.startsWith("update-"),
      );
      ctx.afterRestartContributions?.push(
        createDoctorHealthContribution("doctor:fixture-diagnostic", "Fixture diagnostic", {
          pending: "diagnostic-only",
          placement: "after-restart",
          async run(diagnosisCtx) {
            events.push("diagnose");
            renderStructuredHealthFindings(diagnosisCtx, [
              {
                checkId: "core/doctor/fixture-diagnostic",
                severity: "warning",
                message: `fixture diagnostic finding (Gateway ${running ? "running" : "stopped"})`,
              },
            ]);
          },
        }),
      );
      expect(ctx.gatewayMaintenanceActive).toBe(!inspectionOnly && !declined);
      if (interactive) {
        expect(ctx.prompter.shouldRepair).toBe(false);
        expect(running).toBe(declined);
        expect(
          await ctx.prompter.confirmAutoFix({
            message: "Apply a selected repair?",
            initialValue: true,
          }),
        ).toBe(false);
      }
      if (clean || archiveVerification) {
        return;
      }
      if (outcome === "repair-failed") {
        throw new Error("synthetic migration failure");
      }
      if (outcome === "repair-cancelled") {
        work.beginClose(cancellation);
        throw cancellation;
      }
      if (outcome === "config-refused") {
        ctx.configWriteRefusal = "validation";
        return;
      }
      const result = await migrateLegacyMediaPersistence();
      expect(result.warnings).toEqual([]);
      if (approvalsCase) {
        const approvals = await migrateLegacyExecApprovals({
          stateDir: state.stateDir,
          env,
          detected: detectLegacyExecApprovals({
            stateDir: state.stateDir,
            doctorOnlyStateMigrations: true,
          }),
        });
        expect(approvals.warnings.length > 0, JSON.stringify(approvals)).toBe(approvalsBlocked);
        if (approvalsBlocked) {
          expect(approvals.warnings.join("\n")).toContain(
            outcome === "approvals-malformed"
              ? "Invalid legacy exec approvals"
              : "Conflicting legacy exec approvals remain",
          );
        }
        await collectSecurityWarnings(ctx.cfg, state.env);
      }
      if (is("ready", "interactive-ready", "store-close-failed")) {
        // Later diagnostics reopen runtime handles after the migration closes its own.
        const reopened = openOpenClawAgentDatabase({ agentId: "main", env });
        openOpenClawAgentDatabase({ agentId: "research", env });
        if (outcome === "store-close-failed") {
          vi.spyOn(reopened.db, "close").mockImplementationOnce(() => {
            throw new Error("synthetic database close failure");
          });
        }
      }
      if (outcome === "workspace-cleanup-failed") {
        const migration = await migrateLegacyWorkspaceState({
          stateDir: state.stateDir,
          env,
          detected: await detectLegacyWorkspaceState({
            cfg: ctx.cfg,
            stateDir: state.stateDir,
            env,
            homedir: () => state.home,
            doctorOnlyStateMigrations: true,
          }),
          removeSource: () => {
            throw new Error("simulated unlink failure");
          },
        });
        expect(migration.warnings.join("\n")).toContain("legacy cleanup failed");
        expect((await readWorkspaceStateSnapshot(state.workspaceDir)).setup.setupCompletedAt).toBe(
          "2026-07-15T00:00:00.000Z",
        );
      }
    });
    const runtime = createDoctorRuntime();
    if (declined) {
      mocks.lint.mockImplementation(async (diagnosticRuntime) => {
        expect(running).toBe(true);
        expect(events).toEqual([]);
        diagnosticRuntime.log("Synthetic diagnostic finding; repairs remain pending.");
        return 1;
      });
    }
    const archiveTransform = archiveVerification
      ? vi.spyOn(mediaArchiveTransform, "transformMediaArchiveContent")
      : undefined;
    const loadConfig = doctorConfigFlow.loadAndMaybeMigrateDoctorConfig;
    const archiveRepair = archiveVerification
      ? vi
          .spyOn(doctorConfigFlow, "loadAndMaybeMigrateDoctorConfig")
          .mockImplementation(async (params) => {
            expect(running).toBe(false);
            expect(
              await migrateLegacyMediaPersistence({
                preparedDiscovery: params.agentDatabaseMigrationDiscovery,
              }),
            ).toEqual({ changes: [], warnings: [] });
            return await loadConfig(params);
          })
      : undefined;
    const expectProcessOwnerReleased = () => {
      const owner = tryAcquireGatewayStateOwner(resolveOpenClawStateSqlitePath(state.env));
      expect(owner).not.toBeNull();
      owner?.release();
    };
    if (outcome === "config-refused") {
      runtime.exit.mockImplementation(expectProcessOwnerReleased);
    }
    const ttyMock = createCliTtyMock([process.stdin]);
    if (interactive) {
      ttyMock.set(true);
      mocks.confirm.mockReset().mockResolvedValue(false).mockResolvedValueOnce(!declined);
    }
    try {
      const modernUpdate = outcome.startsWith("update-") && outcome !== "update-legacy";
      if (modernUpdate) {
        const parentRestarts = outcome === "update-parent-stopped";
        const prepared = await maybeStopManagedServiceBeforeMutableUpdate({
          updateInstallKind: "package",
          root: packageRoot,
          shouldRestart: parentRestarts,
          jsonMode: true,
        });
        expect(prepared.stopped).toBe(parentRestarts);
        expect(running).toBe(outcome === "update-no-restart");
        expect(events).toEqual(parentRestarts ? ["stop"] : []);
        events.length = 0;
        stop.mockClear();
        // Published parents grant repair; the candidate still owns maintenance inspection.
        for (const [key, value] of Object.entries(
          buildUpdateDoctorEnv({
            allowGatewayServiceRepair: true,
            allowGatewayActivation: parentRestarts,
          }),
        )) {
          vi.stubEnv(key, value);
        }
      } else if (outcome === "update-legacy") {
        vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", "1");
      }
      mocks.restartedHealthy = outcome !== "restart-unhealthy";
      const inspect = () =>
        runDoctorHealthFlow(runtime, {
          ...(interactive || inspectionOnly ? {} : { repair: true }),
          force,
          ...(interactive ? {} : { nonInteractive: true }),
        });
      const run = outcome === "repair-cancelled" ? work.track(inspect) : inspect();
      if (outcome === "update-no-restart") {
        await expect(run).rejects.toThrow("update parent");
        expect(events).toEqual([]);
        expectUnchanged();
        return;
      }
      if (inconclusiveActivation) {
        await run;
        // Diagnostics still run when Doctor leaves the Gateway stopped.
        expect(events).toEqual(["repair", "diagnose"]);
        expect(running).toBe(false);
        expect(mocks.waitForGatewayHealthyRestart).not.toHaveBeenCalled();
        expect(runtime.log).toHaveBeenCalledWith(
          expect.stringMatching(/Gateway activation skipped.*inconclusive.*gateway status --deep/s),
        );
        expectProcessOwnerReleased();
        return;
      }
      if (outcome === "ancestor-blocked") {
        await expect(run).rejects.toThrow("openclaw doctor --fix");
        await expect(run).rejects.toThrow("from a shell outside the gateway service");
        await expect(run).rejects.not.toThrow("openclaw update");
        expect(events).toEqual([]);
        expect(mocks.outro).not.toHaveBeenCalledWith("Doctor complete.");
        return;
      }
      if (outcome === "repair-failed") {
        await expect(run).rejects.toThrow("synthetic migration failure");
      } else if (outcome === "repair-cancelled") {
        await expect(run).rejects.toBe(cancellation);
        await work.drain();
      } else if (outcome === "config-refused") {
        await run;
        expect(runtime.exit).toHaveBeenCalledWith(1);
      } else if (outcome === "store-close-failed") {
        await expect(run).rejects.toThrow("synthetic database close failure");
        expectProcessOwnerReleased();
      } else if (outcome === "workspace-cleanup-failed") {
        await expect(run).rejects.toThrow(/workspace.*requires migration/);
      } else if (outcome === "restart-unhealthy") {
        await expect(run).rejects.toThrow("managed Gateway did not become ready");
      } else {
        await run;
      }
      if (modernUpdate) {
        expect(events.filter((event) => event !== "repair")).toEqual([]);
        if (archiveTransform) {
          expect(archiveTransform).not.toHaveBeenCalled();
        }
        expectUnchanged();
        return;
      }
      if (declined) {
        expect(events).toEqual([]);
        expect(runtime.log).toHaveBeenCalledWith(
          "Synthetic diagnostic finding; repairs remain pending.",
        );
        expect(runtime.exit).toHaveBeenCalledExactlyOnceWith(1);
        expect(mocks.lint).toHaveBeenCalledBefore(runtime.exit);
        expectUnchanged();
        return;
      }
      if (legacyService) {
        expect(mocks.confirm).toHaveBeenLastCalledWith(
          expect.objectContaining({
            message: expect.stringContaining("Remove legacy gateway services now?"),
          }),
        );
        expect(mocks.confirm.mock.invocationCallOrder.at(-1)).toBeGreaterThan(
          mocks.waitForGatewayHealthyRestart.mock.invocationCallOrder[0]!,
        );
      }
      if (outcome === "ready") {
        expect(runtime.log).not.toHaveBeenCalledWith(
          expect.stringContaining("Gateway maintenance drain deadline reached"),
        );
      }
      // Declined, update-owned and inconclusive activation cases returned above.
      // A refusal summary closes the report inside the stop, so its diagnostics run first.
      expect(events).toEqual(
        inspectionOnly
          ? ["repair"]
          : [
              ...(initiallyStopped ? [] : ["stop"]),
              "repair",
              ...(outcome === "config-refused"
                ? ["diagnose", "restart"]
                : ["restart", ...(outcome === "update-legacy" ? [] : ["diagnose"])]),
            ],
      );
      if (!inspectionOnly && outcome !== "update-legacy") {
        // The finding reaches the report whether or not the restart succeeded.
        const gateway = is("config-refused", "restart-unhealthy") ? "stopped" : "running";
        expect(runtime.log).toHaveBeenCalledWith(
          `- fixture diagnostic finding (Gateway ${gateway})`,
        );
      }
      if (!inspectionOnly) {
        expect(restart).toHaveBeenCalledWith(expect.objectContaining({ preserveDefinition: true }));
        expect(mocks.waitForGatewayHealthyRestart).toHaveBeenCalledWith(
          expect.objectContaining({ requireRunningService: true }),
        );
      }
      if (clean) {
        expectUnchanged();
      }
      if (archiveTransform) {
        expect(archiveTransform).toHaveBeenCalledTimes(1);
        expect(archiveTransform.mock.invocationCallOrder[0]).toBeLessThan(
          stop.mock.invocationCallOrder[0]!,
        );
      }
      if (approvalsCase) {
        expectProcessOwnerReleased();
        if (approvalsBlocked) {
          expect(fs.readFileSync(approvalsPath, "utf8")).toBe(approvalsBefore);
          if (outcome === "approvals-malformed") {
            expect(() => loadExecApprovalsReadOnly()).toThrow(ExecApprovalsMigrationRequiredError);
          } else {
            expect(loadExecApprovalsReadOnly().defaults?.security).toBe("deny");
          }
        } else {
          expect(fs.existsSync(approvalsPath)).toBe(false);
          expect(loadExecApprovalsReadOnly().defaults?.security).toBe("full");
        }
        if (outcome === "approvals-conflicting") {
          expect(readExecApprovalsConfigRow(openOpenClawStateDatabase({ env }).db)?.raw_json).toBe(
            serializeExecApprovals(canonicalApprovals),
          );
        }
      }
      if (clean || approvalsCase || is("ready", "interactive-ready", "archive-verification")) {
        expect(mocks.outro).toHaveBeenCalledWith("Doctor complete.");
      } else {
        expect(mocks.outro).not.toHaveBeenCalledWith("Doctor complete.");
      }
    } finally {
      if (interactive) {
        ttyMock.restore();
        mocks.confirm.mockReset().mockResolvedValue(true);
      }
      archiveRepair?.mockRestore();
      archiveTransform?.mockRestore();
      releaseOpenClawAgentDatabaseLease(leaseId, { env });
      if (linuxService) {
        vi.restoreAllMocks();
      }
    }
  });
}
