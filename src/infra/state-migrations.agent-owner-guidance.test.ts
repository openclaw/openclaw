import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { rethrowStartupConfigFailure } from "../commands/doctor-startup-migration-refusal.js";
import {
  AgentDatabaseAdmissionError,
  classifyAgentDatabaseFailure,
  createAgentDatabaseInspectionRefusal,
  failsAgentDatabaseReadiness,
  listAgentDatabaseAdmissionRefusals,
} from "../state/agent-database-admission.js";
import { withAgentDatabaseStartupAdmission } from "../state/agent-database-startup.js";
import { withLiveStateReads } from "../state/artifact-preserving-state-reads.js";
import { invalidateOpenClawAgentDatabaseIntegrityBeforeMutation } from "../state/openclaw-agent-db-lease.js";
import {
  closeOpenClawAgentDatabaseByPathAsync,
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import { assertOpenClawDatabasesReady } from "../state/openclaw-database-preflight.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { discoverDatabases } from "../state/state-upgrade-databases.js";
import { upgradeStateOnGatewayStart } from "../state/state-upgrade-startup.js";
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

it("fails the update canary on a malformed agent store by naming the agent, not the shared store", async () => {
  const stateDir = tempDirs.make("agent-database-canary-malformed-");
  const configPath = `${stateDir}/openclaw.json`;
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
  const env = { ...process.env };
  const config = {
    gateway: { mode: "local" as const },
    agents: { entries: { main: {}, beta: {} } },
  };
  fs.writeFileSync(configPath, JSON.stringify(config));
  const healthy = openOpenClawAgentDatabase({ agentId: "main", env });
  const pathname = openOpenClawAgentDatabase({ agentId: "beta", env }).path;
  await closeOpenClawAgentDatabaseByPathAsync(healthy.path);
  await closeOpenClawAgentDatabaseByPathAsync(pathname, "beta");
  closeOpenClawStateDatabaseForTest();
  invalidateOpenClawAgentDatabaseIntegrityBeforeMutation(pathname);
  const checkpoint = new DatabaseSync(pathname);
  checkpoint.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  checkpoint.close();
  fs.rmSync(`${pathname}-wal`, { force: true });
  fs.rmSync(`${pathname}-shm`, { force: true });
  const fd = fs.openSync(pathname, "r+");
  fs.writeSync(fd, Buffer.alloc(400, 0xff), 0, 400, 100);
  fs.closeSync(fd);
  const probe = new DatabaseSync(pathname);
  expect(() => probe.prepare("SELECT count(*) FROM sqlite_schema").get()).toThrow(
    expect.objectContaining({ errcode: 11 }),
  );
  probe.close();

  const canary = withAgentDatabaseStartupAdmission(
    () =>
      withLiveStateReads(async () => {
        try {
          await upgradeStateOnGatewayStart(env, () => true);
          await assertOpenClawDatabasesReady({ env, operation: "gateway-startup", config });
        } catch (error) {
          rethrowStartupConfigFailure(error);
        }
      }),
    { deferInspections: false, updateCanary: true },
  );
  const failure = await canary.then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(Error);
  const message = String((failure as Error).message);
  expect(message).toContain("--session-sqlite-agent beta");
  expect(message).not.toContain(`${stateDir}/state/openclaw.sqlite`);
  expect(message).not.toContain("backup restore");
});

it("fails the update canary on a corrupt leftover agent store", async () => {
  const env = { OPENCLAW_STATE_DIR: tempDirs.make("agent-database-canary-leftover-") };
  const healthy = openOpenClawAgentDatabase({ agentId: "main", env });
  const pathname = openOpenClawAgentDatabase({ agentId: "ghost", env }).path;
  await closeOpenClawAgentDatabaseByPathAsync(healthy.path);
  await closeOpenClawAgentDatabaseByPathAsync(pathname, "ghost");
  closeOpenClawStateDatabaseForTest();
  invalidateOpenClawAgentDatabaseIntegrityBeforeMutation(pathname);
  fs.writeFileSync(pathname, Buffer.alloc(4096, "X"));
  const config = { agents: { entries: { main: {} } } };
  const ready = (updateCanary: boolean) =>
    withAgentDatabaseStartupAdmission(
      () => assertOpenClawDatabasesReady({ env, operation: "gateway-startup", config }),
      { deferInspections: false, updateCanary },
    );
  await discoverDatabases(env.OPENCLAW_STATE_DIR, config, env, { skipCorruptAgentStores: true });
  await expect(ready(true)).rejects.toThrow("--session-sqlite-agent ghost");
  await ready(false);
});

it("fails the update canary on every distinct refusal for one agent", async () => {
  const env = { OPENCLAW_STATE_DIR: tempDirs.make("agent-database-canary-mixed-") };
  const pathname = openOpenClawAgentDatabase({ agentId: "main", env }).path;
  await closeOpenClawAgentDatabaseByPathAsync(pathname, "main");
  closeOpenClawStateDatabaseForTest();
  invalidateOpenClawAgentDatabaseIntegrityBeforeMutation(pathname);
  const writer = new DatabaseSync(pathname);
  writer.prepare("UPDATE schema_meta SET agent_id = ? WHERE meta_key = 'primary'").run("foreign");
  writer.close();
  const malformed = Object.assign(new Error("database disk image is malformed"), { errcode: 11 });
  classifyAgentDatabaseFailure("main", `${env.OPENCLAW_STATE_DIR}/old/main.sqlite`, malformed, {
    env,
  });
  const config = { agents: { entries: { main: {} } } };
  const canary = withAgentDatabaseStartupAdmission(
    () => assertOpenClawDatabasesReady({ env, operation: "gateway-startup", config }),
    { deferInspections: false, updateCanary: true },
  );
  await expect(canary).rejects.toThrow(
    /belongs to agent foreign[\s\S]*is corrupt|is corrupt[\s\S]*belongs to agent foreign/,
  );
});

it.each([
  { agentId: "ghost", failsReadiness: false },
  { agentId: "openclaw", failsReadiness: true },
  { agentId: "crestodian", failsReadiness: true },
])(
  "keeps corrupt $agentId visible to discovery; readiness fails: $failsReadiness",
  async ({ agentId, failsReadiness }) => {
    const env = { OPENCLAW_STATE_DIR: tempDirs.make("agent-database-leftover-") };
    const pathname = openOpenClawAgentDatabase({ agentId, env }).path;
    await closeOpenClawAgentDatabaseByPathAsync(pathname, agentId);
    invalidateOpenClawAgentDatabaseIntegrityBeforeMutation(pathname);
    fs.writeFileSync(pathname, Buffer.alloc(4096, "X"));
    expect(() => openOpenClawAgentDatabase({ agentId, env })).toThrow(AgentDatabaseAdmissionError);
    const refusals = listAgentDatabaseAdmissionRefusals({ env });
    expect(refusals.map((refusal) => refusal.agentId)).toEqual([agentId]);
    const config = { agents: { entries: { main: {} } } };
    expect(refusals.filter((refusal) => failsAgentDatabaseReadiness(config, refusal))).toEqual(
      failsReadiness ? refusals : [],
    );
  },
);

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

it("keeps a managed restart strict for a corrupt agent that cannot be isolated", async () => {
  const env = { OPENCLAW_STATE_DIR: tempDirs.make("agent-database-restart-") };
  const pathname = openOpenClawAgentDatabase({ agentId: "main", env }).path;
  await closeOpenClawAgentDatabaseByPathAsync(pathname, "main");
  closeOpenClawStateDatabaseForTest();
  invalidateOpenClawAgentDatabaseIntegrityBeforeMutation(pathname);
  fs.writeFileSync(pathname, Buffer.alloc(4096, "X"));
  await expect(
    assertOpenClawDatabasesReady({ env, operation: "gateway-restart", config: {} }),
  ).rejects.toThrow();
});
