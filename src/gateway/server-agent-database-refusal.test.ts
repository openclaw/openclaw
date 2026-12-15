import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from "vitest";
import { waitForGatewayStartup } from "../../test/helpers/gateway-startup.js";
import { onceMessage } from "../../test/helpers/gateway-websocket.js";
import { withinTest } from "../../test/helpers/promise.js";
import { createAcpMeta } from "../acp/runtime/session-meta-lifecycle.test-support.js";
import { writeAcpSessionMetaForMigration } from "../acp/runtime/session-meta.js";
import { resolveStateDir } from "../config/paths.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import {
  retireSqliteDatabaseAdmissionForPath,
  revokeSqliteDatabaseAdmissionsForPath,
} from "../infra/sqlite-database-admission.js";
import * as integrityWorker from "../infra/sqlite-integrity-worker.js";
import { extractFirstTextBlock } from "../shared/chat-message-content.js";
import {
  readAgentDatabaseAdmissionRefusal,
  type AgentDatabaseAdmissionRefusal,
} from "../state/agent-database-admission.js";
import { withAgentDatabaseStartupAdmission } from "../state/agent-database-startup.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import { assertOpenClawDatabasesReady } from "../state/openclaw-database-preflight.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { upgradeStateOnGatewayStart } from "../state/state-upgrade-startup.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { createTrialPending, resolvePrefix, writeTrial } from "../update/store.js";
import "./server-methods/chat-send-external-entry.js";
import { loadGatewayTestConfig } from "./test-helpers.config-runtime.js";
import { gatewayReplyMock, testState } from "./test-helpers.runtime-state.js";
import {
  installGatewayTestHooks,
  rpcReq,
  startConnectedServerWithClient,
} from "./test-helpers.server.js";

installGatewayTestHooks();
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function closeDatabases() {
  await closeOpenClawAgentDatabasesAsync();
  closeOpenClawAgentDatabasesForTest();
  await closeStateDatabaseForTest();
}

async function seedLegacyWorktree() {
  const env = { ...process.env };
  const stateDir = resolveStateDir(env);
  const cfg = loadGatewayTestConfig();
  setRuntimeConfigSnapshot(cfg);
  const agentPath = openOpenClawAgentDatabase({ agentId: "main", env }).path;
  const statePath = openOpenClawStateDatabase({ env }).path;
  fs.writeFileSync(path.join(stateDir, "openclaw.json"), JSON.stringify(cfg));
  await closeDatabases();
  retireSqliteDatabaseAdmissionForPath(agentPath);
  fs.rmSync(`${agentPath}.seal`, { force: true });
  {
    using db = new DatabaseSync(statePath);
    db.prepare(
      `INSERT INTO worktrees
        (id, repo_fingerprint, repo_root, path, branch, base_ref, owner_kind, created_at, last_active_at)
        VALUES ('legacy', 'repo', ?, ?, 'openclaw/legacy', 'HEAD', 'manual', 1, 1)`,
    ).run(stateDir, path.join(stateDir, "worktrees", "repo", "legacy"));
  }
  const verify = integrityWorker.assertSqliteIntegrityInWorker;
  const backgroundCheck = Promise.withResolvers<void>();
  const resumeCheck = Promise.withResolvers<void>();
  const checks = vi
    .spyOn(integrityWorker, "assertSqliteIntegrityInWorker")
    .mockImplementation(async (...args) => {
      if (args[0] === agentPath && args[6]?.priority === "background") {
        backgroundCheck.resolve();
        await resumeCheck.promise;
      }
      return verify(...args);
    });
  const agentChecks = () => checks.mock.calls.filter(([pathname]) => pathname === agentPath);
  expect(await upgradeStateOnGatewayStart(env, () => true)).toEqual({ status: "upgraded" });
  expect(agentChecks()).toEqual([]);
  expect(await upgradeStateOnGatewayStart(env, () => true)).toEqual({ status: "current" });
  return { env, cfg, agentChecks, backgroundCheck, resumeCheck };
}

describe("legacy worktree migration", () => {
  let seed: Awaited<ReturnType<typeof seedLegacyWorktree>>;
  aroundEach((run) => withAgentDatabaseStartupAdmission(() => run()));
  beforeEach(async () => {
    seed = await seedLegacyWorktree();
  }, 30_000);

  it("serves readiness while an unsealed agent is verified after legacy worktree migration", async ({
    signal,
  }) => {
    const { env, cfg, agentChecks, backgroundCheck, resumeCheck } = seed;
    vi.stubEnv("OPENCLAW_TEST_MINIMAL_GATEWAY", "0");
    await assertOpenClawDatabasesReady({ env, operation: "gateway-startup", config: cfg });
    const started = await startConnectedServerWithClient();
    try {
      await withinTest(backgroundCheck.promise, signal);
      await waitForGatewayStartup(started.port);
      expect((await fetch(`http://127.0.0.1:${started.port}/readyz`)).status).toBe(200);
      expect(agentChecks().map((args) => args[6]?.priority)).toEqual(["background"]);
    } finally {
      resumeCheck.resolve();
      started.ws.close();
      await started.server.close();
      started.envSnapshot.restore();
    }
  }, 30_000);
});

it.each([false, true])(
  "keeps serving main when b has a deferred custom agentDir store refusal (trial=%s)",
  async (trial) => {
    const env = { ...process.env };
    const agentDir = path.join(resolveStateDir(env), "agents", "b");
    testState.agentsConfig = {
      ownership: "explicit",
      entries: { main: {}, b: { agentDir } },
    };
    testState.agentConfig = { systemAgent: { agentId: "main" } };
    const cfg = loadGatewayTestConfig();
    setRuntimeConfigSnapshot(cfg);
    const paths = [
      openOpenClawAgentDatabase({ agentId: "main", env }).path,
      openOpenClawAgentDatabase({ agentId: "b", env }).path,
      openOpenClawAgentDatabase({
        agentId: "b",
        path: path.join(agentDir, "openclaw-agent.sqlite"),
        env,
      }).path,
    ];
    await upsertSessionEntryCore(
      { agentId: "b", sessionKey: "agent:b:acp:retained", env },
      { sessionId: "retained", lifecycleRevision: "retained-revision", updatedAt: 100 },
    );
    writeAcpSessionMetaForMigration({
      env,
      sessionKey: "agent:B:acp:retained",
      lifecycleRevision: "retained-revision",
      meta: createAcpMeta({ agent: "b" }),
      now: () => 100,
    });
    fs.writeFileSync(path.join(resolveStateDir(env), "openclaw.json"), JSON.stringify(cfg));
    if (trial) {
      const target = path.join(resolvePrefix(env), "releases", "candidate", "openclaw");
      fs.mkdirSync(target, { recursive: true });
      const pending = await createTrialPending(
        {
          runId: "agent-store-refusal",
          target,
          previous: resolveStateDir(env),
          version: "synthetic",
        },
        resolvePrefix(env),
      );
      await writeTrial({ ...pending, phase: "trial" }, resolvePrefix(env));
    }
    await closeDatabases();
    for (const pathname of paths) {
      retireSqliteDatabaseAdmissionForPath(pathname);
    }
    const brokenPath = paths[2]!;
    revokeSqliteDatabaseAdmissionsForPath(brokenPath);
    {
      using db = new DatabaseSync(brokenPath);
      db.exec(
        "PRAGMA foreign_keys=OFF; CREATE TABLE broken_parent(id INTEGER PRIMARY KEY); CREATE TABLE broken_child(parent_id REFERENCES broken_parent(id)); INSERT INTO broken_child VALUES (42)",
      );
    }
    await upgradeStateOnGatewayStart(env, () => true);
    vi.stubEnv("OPENCLAW_TEST_MINIMAL_GATEWAY", "0");
    let preparation: Promise<unknown> | undefined;
    const startup = withAgentDatabaseStartupAdmission(async (admission) => {
      await assertOpenClawDatabasesReady({ env, operation: "gateway-startup", config: cfg });
      preparation = admission.pendingPreparation;
      return startConnectedServerWithClient();
    });
    if (trial) {
      await expect(startup).rejects.toMatchObject({
        name: "AgentDatabaseAdmissionError",
        refusal: { agentId: "b", code: "agent-database-inspection-pending" },
      });
      return;
    }
    const started = await startup;
    try {
      await started.server.startupSettled;
      await preparation;
      await waitForGatewayStartup(started.port);
      expect((await fetch(`http://127.0.0.1:${started.port}/readyz`)).status).toBe(200);
      expect(readAgentDatabaseAdmissionRefusal("main", { env })).toBeUndefined();
      expect(readAgentDatabaseAdmissionRefusal("b", { env })).toMatchObject({
        agentId: "b",
        code: "agent-database-inspection-failed",
        repairHint: expect.stringContaining("openclaw doctor"),
      });
      const repairCommand = "openclaw doctor --fix";
      const agents = await rpcReq<{
        agents: Array<{
          id: string;
          status?: string;
          admissionRefusal?: AgentDatabaseAdmissionRefusal;
        }>;
      }>(started.ws, "agents.list", {});
      expect(agents.ok).toBe(true);
      expect(agents.payload?.agents).toContainEqual(
        expect.objectContaining({
          id: "b",
          status: "degraded",
          admissionRefusal: expect.objectContaining({
            agentId: "b",
            repairHint: expect.stringContaining(repairCommand),
          }),
        }),
      );
      const refused = await rpcReq(started.ws, "chat.send", {
        sessionKey: "agent:b:acp:retained",
        message: "Can b answer?",
        idempotencyKey: "agent-store-refused-b",
      });
      expect(refused).toMatchObject({
        ok: false,
        error: {
          code: "UNAVAILABLE",
          message: expect.stringContaining(repairCommand),
          details: expect.objectContaining({ agentId: "b" }),
        },
      });
      const sessionKey = "agent:main:agent-store-healthy";
      expect(
        await rpcReq(started.ws, "sessions.create", { key: sessionKey, agentId: "main" }),
      ).toMatchObject({ ok: true });
      gatewayReplyMock.mockResolvedValueOnce({ text: "main is healthy" });
      const final = onceMessage(
        started.ws,
        (event) =>
          event.event === "chat" &&
          event.payload?.state === "final" &&
          event.payload?.runId === "agent-store-healthy-main",
      );
      expect(
        await rpcReq(started.ws, "chat.send", {
          sessionKey,
          message: "Can main answer?",
          idempotencyKey: "agent-store-healthy-main",
        }),
      ).toMatchObject({ ok: true });
      expect(extractFirstTextBlock((await final).payload?.message)).toBe("main is healthy");
    } finally {
      started.ws.close();
      await started.server.close();
      started.envSnapshot.restore();
    }
  },
);
