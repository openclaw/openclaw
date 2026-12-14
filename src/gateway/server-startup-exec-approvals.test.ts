import fs from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { runStartupConfigPreflight } from "../commands/startup-config-preflight.js";
import { resolveExecApprovalsPath } from "../infra/exec-approvals-config.js";
import { resetExecApprovalsMigrationGateForTest } from "../infra/exec-approvals-migration-gate.js";
import { writeExecApprovalsConfigRow } from "../infra/exec-approvals-sqlite.js";
import { loadExecApprovalsReadOnlyAsync } from "../infra/exec-approvals-store.js";
import { retireSqliteDatabaseAdmissionForPath } from "../infra/sqlite-database-admission.js";
import * as integrityWorker from "../infra/sqlite-integrity-worker.js";
import { readStartupMigrationWarning } from "../infra/state-migrations.messages.js";
import { withAgentDatabaseStartupAdmission } from "../state/agent-database-startup.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import * as stateDoctorRepairPlan from "../state/openclaw-state-db-doctor-repair-plan.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { upgradeStateOnGatewayStart } from "../state/state-upgrade-startup.js";
import { createStartupTestState, gatewayStartupOptions } from "./server-startup.test-support.js";
import { acquireGatewayE2ePortBlock, startClaimedGateway } from "./test-helpers.listener.js";

it("serves readiness without foreground agent integrity checks for retained legacy approvals", async () => {
  await using state = await createStartupTestState("gateway-conflicting-legacy-approvals");
  const token = "synthetic-legacy-approvals-gateway-token";
  const claim = await acquireGatewayE2ePortBlock();
  await state.writeConfig({
    agents: { defaults: { model: { primary: "openai/gpt-5.6-sol" } } },
    gateway: {
      mode: "local",
      auth: { mode: "token", token },
      port: claim.port,
      controlUi: { enabled: false },
    },
    plugins: { enabled: false },
    discovery: { mdns: { mode: "off" } },
  });
  state.applyEnv();
  writeExecApprovalsConfigRow({
    db: openOpenClawStateDatabase({ env: state.env }).db,
    file: { version: 1, defaults: { security: "deny", ask: "off" }, agents: {} },
  });
  const agentPath = openOpenClawAgentDatabase({ agentId: "main", env: state.env }).path;
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  retireSqliteDatabaseAdmissionForPath(agentPath);
  await fs.rm(`${agentPath}.seal`, { force: true });
  const sourcePath = resolveExecApprovalsPath(state.env);
  const legacy = JSON.stringify(
    {
      version: 1,
      defaults: { security: "full", ask: "off", askFallback: "deny", autoAllowSkills: false },
      agents: {
        main: { security: "full", ask: "off", askFallback: "deny" },
        other: {},
        "*": { autoAllowSkills: false },
      },
    },
    null,
    2,
  );
  await fs.writeFile(sourcePath, legacy);
  resetExecApprovalsMigrationGateForTest();
  using checks = vi.spyOn(integrityWorker, "assertSqliteIntegrityInWorker");
  using sharedRepair = vi.spyOn(stateDoctorRepairPlan, "planOpenClawStateDatabaseDoctorRepair");
  await withAgentDatabaseStartupAdmission(async () => {
    const server = await startClaimedGateway(claim, async () => {
      const preflight = await runStartupConfigPreflight({ gateway: true, observe: false });
      try {
        const { startGatewayServer } = await import("./server.js");
        return await startGatewayServer(claim.port, {
          ...gatewayStartupOptions(token),
          startupConfigSnapshotRead: preflight,
        });
      } finally {
        await preflight.pluginCache?.[Symbol.asyncDispose]();
      }
    });
    try {
      await server.startupSettled;
      expect((await fetch(`http://127.0.0.1:${claim.port}/readyz`)).status).toBe(200);
      expect(
        checks.mock.calls.some(
          (args) => args[0] === agentPath && args[6]?.priority !== "background",
        ),
      ).toBe(false);
      expect(sharedRepair).not.toHaveBeenCalled();
      const policy = await loadExecApprovalsReadOnlyAsync({ env: state.env });
      expect(policy.defaults).toMatchObject({
        security: "deny",
        ask: "off",
      });
      expect(policy.agents).toEqual({});
      expect(await fs.readFile(sourcePath, "utf8")).toBe(legacy);
      const warning = readStartupMigrationWarning();
      expect(warning).toContain("legacy-exec-approvals-conflict");
      expect(warning).toContain("older node host or external writer");
      expect(warning).toContain("reconcile this file");
      expect(warning).not.toContain('"autoAllowSkills"');
      expect(readStartupMigrationWarning(false)).not.toContain(state.stateDir);
    } finally {
      await server.close();
    }
  });
  expect(await upgradeStateOnGatewayStart(state.env, () => true)).toEqual({ status: "current" });
  await state.writeText("agent", "uninspectable legacy agent directory");
  expect(await upgradeStateOnGatewayStart(state.env, () => true)).toEqual({ status: "current" });
}, 60_000);
