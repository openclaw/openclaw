import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { runStartupConfigPreflight } from "../commands/startup-config-preflight.js";
import { resolveExecApprovalsPath } from "../infra/exec-approvals-config.js";
import { resetExecApprovalsMigrationGateForTest } from "../infra/exec-approvals-migration-gate.js";
import { writeExecApprovalsConfigRow } from "../infra/exec-approvals-sqlite.js";
import { loadExecApprovalsReadOnlyAsync } from "../infra/exec-approvals-store.js";
import { acquireGatewayLock } from "../infra/gateway-lock.js";
import { readGatewayShellPath, withGatewayCatalogPath } from "../infra/gateway-shell-path.js";
import * as shellEnv from "../infra/shell-env.js";
import { retireSqliteDatabaseAdmissionForPath } from "../infra/sqlite-database-admission.js";
import * as integrityWorker from "../infra/sqlite-integrity-worker.js";
import { readStartupMigrationWarning } from "../infra/state-migrations.messages.js";
import { writeArtifacts } from "../plugins/public-surface.test-support.js";
import { getActivePluginRegistry } from "../plugins/runtime.js";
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

async function startGateway(
  claim: Awaited<ReturnType<typeof acquireGatewayE2ePortBlock>>,
  token: string,
  env: NodeJS.ProcessEnv,
) {
  return await startClaimedGateway(claim, async () => {
    const preflight = await runStartupConfigPreflight({ gateway: true, observe: false });
    try {
      const { startGatewayServer } = await import("./server.js");
      const owner = await acquireGatewayLock({ env, port: claim.port, allowInTests: true });
      if (!owner) {
        throw new Error("Gateway state ownership is unavailable");
      }
      try {
        const server = await startGatewayServer(claim.port, {
          ...gatewayStartupOptions(token),
          gatewayStateOwner: owner,
          startupConfigSnapshotRead: preflight,
        });
        return {
          ...server,
          async close(...args: Parameters<typeof server.close>) {
            try {
              await server.close(...args);
            } finally {
              try {
                await owner.release();
              } finally {
                await preflight.pluginCache?.[Symbol.asyncDispose]();
              }
            }
          },
        };
      } catch (error) {
        await owner.release();
        throw error;
      }
    } catch (error) {
      await preflight.pluginCache?.[Symbol.asyncDispose]();
      throw error;
    }
  });
}

it.skipIf(process.platform === "win32")(
  "starts listening independently of the login PATH and releases it on close",
  async () => {
    await using state = await createStartupTestState("gateway-login-startup", {
      OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
      OPENCLAW_LOAD_SHELL_ENV: "0",
      OPENCLAW_GATEWAY_PASSWORD: undefined,
      OPENCLAW_GATEWAY_TOKEN: undefined,
    });
    const claim = await acquireGatewayE2ePortBlock();
    const token = "synthetic-startup-login-token";
    await state.writeConfig({
      gateway: {
        mode: "local",
        auth: { mode: "token", token },
        port: claim.port,
        controlUi: { enabled: false },
      },
      agents: { entries: { main: {} } },
      plugins: { enabled: false },
      discovery: { mdns: { mode: "off" } },
    });
    state.applyEnv();
    const lookup = Promise.withResolvers<string>();
    using prepare = vi
      .spyOn(shellEnv, "prepareShellPathFromLoginShell")
      .mockReturnValue(lookup.promise);
    const server = await startGateway(claim, token, state.env);
    try {
      expect(prepare).toHaveBeenCalledOnce();
      const pending = readGatewayShellPath();
      lookup.resolve("/login/bin");
      await expect(pending).resolves.toBe("/login/bin");
    } finally {
      await server.close();
    }
    await expect(readGatewayShellPath()).rejects.toThrow("no active owner");
  },
);

it.skipIf(process.platform === "win32")(
  "prepares login PATH for a local catalog attached after startup with host exec disabled",
  async () => {
    await using state = await createStartupTestState("gateway-catalog-path", {
      OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
      OPENCLAW_LOAD_SHELL_ENV: "0",
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
      OPENCLAW_GATEWAY_PASSWORD: undefined,
      OPENCLAW_GATEWAY_TOKEN: undefined,
      SHELL: "/bin/sh",
    });
    const plugin = path.join(state.root, "catalog");
    const id = "local-catalog";
    writeArtifacts(plugin, {
      "package.json": { name: id, openclaw: { extensions: ["./index.cjs"] } },
      "openclaw.plugin.json": {
        id,
        activation: { onStartup: true },
        configSchema: { type: "object", properties: {} },
      },
      "index.cjs": `module.exports = {
        id: "local-catalog",
        register(api) {
          api.registerSessionCatalog({
            id: "local", label: "Local", usesLoginShellPath: true, supportsProcessHomeIsolation: true,
            list: async () => [], read: async ({hostId, threadId}) => ({hostId, threadId, items: []})
          });
        }
      };`,
    });
    const claim = await acquireGatewayE2ePortBlock();
    const token = "synthetic-catalog-path-token";
    await state.writeConfig({
      gateway: {
        mode: "local",
        auth: { mode: "token", token },
        port: claim.port,
        controlUi: { enabled: false },
      },
      tools: { deny: ["exec"] },
      plugins: { allow: [id], load: { paths: [plugin] }, entries: { [id]: { enabled: true } } },
      discovery: { mdns: { mode: "off" } },
    });
    state.applyEnv();
    const server = await startGateway(claim, token, state.env);
    try {
      await server.startupSettled;
      expect(getActivePluginRegistry()?.sessionCatalogs.map((entry) => entry.pluginId)).toContain(
        id,
      );
      await expect(readGatewayShellPath()).rejects.toThrow("disabled");
      const read = () =>
        withGatewayCatalogPath("main", async () =>
          shellEnv.getShellPathFromLoginShell({ env: process.env }),
        );
      await expect(read()).resolves.toEqual(expect.any(String));
    } finally {
      await server.close();
    }
  },
);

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
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "admits startup with an unreadable legacy agent directory as the only source",
  async () => {
    await using state = await createStartupTestState("gateway-unreadable-legacy-agent");
    await state.writeConfig({
      gateway: { mode: "local", auth: { mode: "token", token: "synthetic-legacy-agent-token" } },
      plugins: { enabled: false },
    });
    state.applyEnv();
    openOpenClawStateDatabase({ env: state.env });
    await closeOpenClawStateDatabaseAsync();
    const directory = path.join(state.stateDir, "agent");
    await state.writeText("agent/legacy.txt", "retained source");
    await fs.chmod(directory, 0o000);
    try {
      await expect(fs.readdir(directory)).rejects.toMatchObject({ code: "EACCES" });
      expect(await upgradeStateOnGatewayStart(state.env, () => true)).toEqual({
        status: "current",
      });
    } finally {
      await fs.chmod(directory, 0o700);
    }
    expect(await fs.readFile(path.join(directory, "legacy.txt"), "utf8")).toBe("retained source");
  },
);

it("imports a legacy session at Gateway startup without integrity verification", async () => {
  await using state = await createStartupTestState("gateway-deferred-session-import");
  const claim = await acquireGatewayE2ePortBlock();
  const token = "synthetic-session-import-gateway-token";
  await state.writeConfig({
    agents: {
      ownership: "explicit",
      defaults: { model: { primary: "openai/gpt-5.6-sol" } },
      entries: { main: {} },
    },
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
  const agentPath = openOpenClawAgentDatabase({ agentId: "main", env: state.env }).path;
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  await upgradeStateOnGatewayStart(state.env, () => true);
  retireSqliteDatabaseAdmissionForPath(agentPath);
  await fs.copyFile(agentPath, `${agentPath}.test-copy`);
  await fs.rename(`${agentPath}.test-copy`, agentPath);
  const store = path.join(state.stateDir, "agents", "main", "sessions", "sessions.json");
  const source = JSON.stringify({
    "agent:main:legacy": { sessionId: "legacy-session", updatedAt: 1, chatType: "direct" },
  });
  await state.writeText(path.relative(state.stateDir, store), source);
  using checks = vi.spyOn(integrityWorker, "assertSqliteIntegrityInWorker");
  await withAgentDatabaseStartupAdmission(
    async () => {
      const server = await startGateway(claim, token, state.env);
      try {
        await server.startupSettled;
        await vi.waitFor(
          async () => {
            const response = await fetch(`http://127.0.0.1:${claim.port}/readyz`);
            expect(response.status, await response.text()).toBe(200);
          },
          { timeout: 10_000 },
        );
        await vi.waitFor(
          async () => {
            using db = new DatabaseSync(agentPath, { readOnly: true });
            expect(
              db
                .prepare("SELECT session_id, chat_type FROM session_windows WHERE session_id = ?")
                .all("legacy-session"),
            ).toEqual([{ session_id: "legacy-session", chat_type: "direct" }]);
            await expect(fs.stat(store)).rejects.toMatchObject({ code: "ENOENT" });
          },
          { timeout: 10_000 },
        );
        expect(checks.mock.calls.filter(([pathname]) => pathname === agentPath)).toEqual([]);
      } finally {
        await server.close();
      }
    },
    { deferInspections: true },
  );
});
