import fs from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  AgentDatabaseAdmissionError,
  createAgentDatabaseInspectionRefusal,
  failsAgentDatabaseReadiness,
  listAgentDatabaseAdmissionRefusals,
} from "../state/agent-database-admission.js";
import { withAgentDatabaseStartupAdmission } from "../state/agent-database-startup.js";
import { invalidateOpenClawAgentDatabaseIntegrityBeforeMutation } from "../state/openclaw-agent-db-lease.js";
import {
  closeOpenClawAgentDatabaseByPathAsync,
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import { assertOpenClawDatabasesReady } from "../state/openclaw-database-preflight.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { migrateLegacyMediaPersistence } from "./state-migrations.media-persistence.js";
import {
  createLegacyStateMigrationStepReceipt,
  DoctorStateMigrationRefusalError,
} from "./state-migrations.messages.js";
import { migrationStepInput } from "./state-migrations.step.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
  vi.unstubAllEnvs();
});

it.each([
  { agentId: "worker", profile: undefined },
  { agentId: "a".repeat(64), profile: "p".repeat(64) },
])("reports corrupt $agentId recovery in Gateway and Doctor", async ({ agentId, profile }) => {
  vi.stubEnv("OPENCLAW_PROFILE", profile);
  vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
  const env = { OPENCLAW_STATE_DIR: tempDirs.make("agent-database-recovery-") };
  const pathname = openOpenClawAgentDatabase({ agentId, env }).path;
  await closeOpenClawAgentDatabaseByPathAsync(pathname, agentId);
  closeOpenClawStateDatabaseForTest();
  const damaged = fs.readFileSync(pathname);
  damaged.write("XXXXXXXXX", 0);
  invalidateOpenClawAgentDatabaseIntegrityBeforeMutation(pathname);
  fs.writeFileSync(pathname, damaged);
  const command = `openclaw${profile ? ` --profile ${profile}` : ""} doctor --session-sqlite recover --session-sqlite-agent ${agentId}`;
  const config = { agents: { entries: { [agentId]: {} }, defaults: { systemAgent: { agentId } } } };
  await withAgentDatabaseStartupAdmission(
    () => assertOpenClawDatabasesReady({ env, operation: "gateway-startup", config }),
    { deferInspections: false },
  );
  expect
    .soft(listAgentDatabaseAdmissionRefusals({ env }).map((refusal) => refusal.repairHint))
    .toEqual([expect.stringContaining(command)]);
  const receipt = createLegacyStateMigrationStepReceipt(
    migrationStepInput("media-persistence", "required", "checkpoint-required"),
    await migrateLegacyMediaPersistence({ env }),
  );
  expect(receipt.outcome).toBe("refused");
  expect.soft(new DoctorStateMigrationRefusalError([receipt]).message).toContain(command);
  expect(fs.readFileSync(pathname)).toEqual(damaged);
});

it("classifies a corrupt agent database once at the opener", async () => {
  const env = { OPENCLAW_STATE_DIR: tempDirs.make("agent-database-owner-") };
  const pathname = openOpenClawAgentDatabase({ agentId: "beta", env }).path;
  await closeOpenClawAgentDatabaseByPathAsync(pathname, "beta");
  invalidateOpenClawAgentDatabaseIntegrityBeforeMutation(pathname);
  fs.writeFileSync(pathname, Buffer.alloc(4096, "X"));
  let refused: unknown;
  try {
    openOpenClawAgentDatabase({ agentId: "beta", env });
  } catch (error) {
    refused = error;
  }
  expect(refused).toBeInstanceOf(AgentDatabaseAdmissionError);
  expect(() => openOpenClawAgentDatabase({ agentId: "beta", env })).toThrow(refused as Error);
  expect(listAgentDatabaseAdmissionRefusals({ env })).toEqual([
    (refused as AgentDatabaseAdmissionError).refusal,
  ]);
});

it.each(["main", "beta"])("starts with corrupt %s but fails the update canary", async (agentId) => {
  const env = { OPENCLAW_STATE_DIR: tempDirs.make("agent-database-canary-") };
  const healthy = openOpenClawAgentDatabase({ agentId: agentId === "main" ? "beta" : "main", env });
  const pathname = openOpenClawAgentDatabase({ agentId, env }).path;
  await closeOpenClawAgentDatabaseByPathAsync(healthy.path);
  await closeOpenClawAgentDatabaseByPathAsync(pathname, agentId);
  closeOpenClawStateDatabaseForTest();
  invalidateOpenClawAgentDatabaseIntegrityBeforeMutation(pathname);
  fs.writeFileSync(pathname, Buffer.alloc(4096, "X"));
  const config = { agents: { entries: { main: {}, beta: {} } } };
  const ready = (updateCanary: boolean) =>
    withAgentDatabaseStartupAdmission(
      () => assertOpenClawDatabasesReady({ env, operation: "gateway-startup", config }),
      { deferInspections: false, updateCanary },
    );
  await ready(false);
  await expect(ready(true)).rejects.toThrow(`--session-sqlite-agent ${agentId}`);
});

it("keeps a corrupt unconfigured agent out of readiness but visible to Doctor", async () => {
  const env = { OPENCLAW_STATE_DIR: tempDirs.make("agent-database-leftover-") };
  const pathname = openOpenClawAgentDatabase({ agentId: "ghost", env }).path;
  await closeOpenClawAgentDatabaseByPathAsync(pathname, "ghost");
  invalidateOpenClawAgentDatabaseIntegrityBeforeMutation(pathname);
  fs.writeFileSync(pathname, Buffer.alloc(4096, "X"));
  expect(() => openOpenClawAgentDatabase({ agentId: "ghost", env })).toThrow(
    AgentDatabaseAdmissionError,
  );
  const refusals = listAgentDatabaseAdmissionRefusals({ env });
  expect(refusals.map((refusal) => refusal.agentId)).toEqual(["ghost"]);
  const config = { agents: { entries: { main: {} } } };
  expect(refusals.filter((refusal) => failsAgentDatabaseReadiness(config, refusal))).toEqual([]);
  const owned = {
    agents: { entries: { ghost: {} }, defaults: { systemAgent: { agentId: "ghost" } } },
  };
  expect(refusals.filter((refusal) => failsAgentDatabaseReadiness(owned, refusal))).toEqual(
    refusals,
  );
});

const nativeError = (fields: object) => Object.assign(new Error("native failure"), fields);
it.each([
  [{ errcode: 11 }, true],
  [{ errcode: 267 }, true],
  [{ code: "SQLITE_NOTADB" }, true],
  [{ name: "SqliteIntegrityError" }, true],
  [{ errcode: 5 }, false],
  [{ errcode: 13 }, false],
  [{ name: "SqliteIntegrityError", cause: nativeError({ errcode: 5 }) }, false],
] as const)("selects recovery from wrapped %j", (fields, recover) => {
  const refusal = createAgentDatabaseInspectionRefusal({
    agentId: "worker",
    paths: [],
    reason: "inspection failed",
    cause: new Error("inspection failed", { cause: nativeError(fields) }),
  });
  const recoveryHint = "--session-sqlite recover --session-sqlite-agent worker";
  expect(refusal.repairHint.includes(recoveryHint)).toBe(recover);
});
