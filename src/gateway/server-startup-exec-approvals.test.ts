import fs from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { runStartupConfigPreflight } from "../commands/startup-config-preflight.js";
import { resolveExecApprovalsPath } from "../infra/exec-approvals-config.js";
import { resetExecApprovalsMigrationGateForTest } from "../infra/exec-approvals-migration-gate.js";
import { writeExecApprovalsConfigRow } from "../infra/exec-approvals-sqlite.js";
import { loadExecApprovalsReadOnlyAsync } from "../infra/exec-approvals-store.js";
import { executeSqliteQueryTakeFirstSync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import {
  detectLegacyExecApprovals,
  migrateLegacyExecApprovals,
} from "../infra/state-migrations.exec-approvals.js";
import { readStartupMigrationWarning } from "../infra/state-migrations.messages.js";
import type { DB } from "../state/openclaw-state-db.generated.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { createStartupTestState, gatewayStartupOptions } from "./server-startup.test-support.js";
import { acquireGatewayE2ePortBlock, startClaimedGateway } from "./test-helpers.listener.js";

// Observe, without replacing, whether boot runs Doctor's migration graph.
const graph = vi.hoisted(() => ({ runs: 0 }));
vi.mock("../infra/state-migrations.doctor.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../infra/state-migrations.doctor.js")>();
  return {
    ...actual,
    autoMigrateLegacyState: (...args: Parameters<typeof actual.autoMigrateLegacyState>) => {
      graph.runs += 1;
      return actual.autoMigrateLegacyState(...args);
    },
  };
});

const token = "synthetic-legacy-approvals-gateway-token";
const legacy = JSON.stringify({
  version: 1,
  defaults: { security: "full", ask: "off" },
  socket: { token: "synthetic-private-legacy-socket-token" },
  agents: { "synthetic-private-agent": { allowlist: ["/synthetic-private-command"] } },
});

async function conflictingState(label: string) {
  const state = await createStartupTestState(label);
  state.applyEnv();
  writeExecApprovalsConfigRow({
    db: openOpenClawStateDatabase({ env: state.env }).db,
    file: { version: 1, defaults: { security: "deny", ask: "off" }, agents: {} },
  });
  await closeOpenClawStateDatabaseAsync();
  const sourcePath = resolveExecApprovalsPath(state.env);
  await fs.writeFile(sourcePath, legacy);
  return Object.assign(state, { sourcePath });
}

async function startAndExpectReady(state: Awaited<ReturnType<typeof conflictingState>>) {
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
  resetExecApprovalsMigrationGateForTest();
  const graphRunsBefore = graph.runs;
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
    expect((await loadExecApprovalsReadOnlyAsync({ env: state.env })).defaults).toMatchObject({
      security: "deny",
      ask: "off",
    });
    expect(await fs.readFile(state.sourcePath, "utf8")).toBe(legacy);
    const warning = readStartupMigrationWarning();
    expect(warning).toContain("legacy-exec-approvals-conflict");
    expect(warning).toContain(state.sourcePath);
    expect(warning).toContain("older node host or external writer");
    expect(warning).toContain("reconcile this file");
    expect(warning).not.toContain("synthetic-private");
    expect(readStartupMigrationWarning(false)).not.toContain(state.stateDir);
  } finally {
    await server.close();
    await closeOpenClawStateDatabaseAsync();
  }
  return { graphRuns: graph.runs - graphRunsBefore };
}

async function readReceipt(env: NodeJS.ProcessEnv) {
  const db = openOpenClawStateDatabase({ env }).db;
  const row = executeSqliteQueryTakeFirstSync(
    db,
    getNodeSqliteKysely<Pick<DB, "migration_sources">>(db)
      .selectFrom("migration_sources")
      .selectAll()
      .where("migration_kind", "=", "legacy-exec-approvals-json"),
  );
  await closeOpenClawStateDatabaseAsync();
  return row;
}

it("starts with canonical approvals and reports a retained conflicting legacy policy", async () => {
  await using state = await conflictingState("gateway-conflicting-legacy-approvals");
  expect(await startAndExpectReady(state)).toEqual({ graphRuns: 1 });
  expect(await readReceipt(state.env)).toMatchObject({ removed_source: 0 });
});

it("starts without the migration graph when the same conflict was already retained", async () => {
  await using state = await conflictingState("gateway-recorded-legacy-approvals");
  const detect = () =>
    detectLegacyExecApprovals({ stateDir: state.stateDir, doctorOnlyStateMigrations: true });
  // A previous start or Doctor run recorded the retained decision for these exact bytes.
  const retained = await migrateLegacyExecApprovals({
    stateDir: state.stateDir,
    env: state.env,
    detected: detect(),
  });
  expect(retained.warnings.join("\n")).toContain("Conflicting legacy exec approvals remain");
  const recorded = await readReceipt(state.env);
  expect(detect().hasLegacy).toBe(false);

  expect(await startAndExpectReady(state)).toEqual({ graphRuns: 0 });
  expect(await readReceipt(state.env)).toEqual(recorded);
});
