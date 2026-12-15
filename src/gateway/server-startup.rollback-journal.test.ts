import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import {
  loadSessionEntryReadOnly,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { retireSqliteDatabaseAdmissionForPath } from "../infra/sqlite-database-admission.js";
import { sqliteWorkerPreloadEnv } from "../infra/sqlite-worker-preload.test-support.js";
import { withAgentDatabaseStartupAdmission } from "../state/agent-database-startup.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.js";
import { assertOpenClawDatabasesReady } from "../state/openclaw-database-preflight.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { getFreePort } from "../test-utils/ports.js";
import { createStartupTestState, gatewayStartupOptions } from "./server-startup.test-support.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.skipIf(process.platform !== "linux").for([
  { policy: "wal", initial: "wal" },
  { policy: "rollback", initial: "delete" },
  { policy: "rollback", initial: "wal" },
] as const)(
  "restarts $initial stores with $policy journaling",
  { timeout: 180_000 },
  async ({ policy, initial }) => {
    await using state = await createStartupTestState("gateway-rollback-journal");
    const port = await getFreePort();
    const options = gatewayStartupOptions(randomUUID());
    const scope = {
      agentId: "main",
      env: state.env,
      sessionId: "retained",
      sessionKey: "agent:main:retained",
    };
    const config = { gateway: { auth: options.auth, controlUi: { enabled: false }, port } };
    await state.writeConfig(config);
    state.applyEnv();
    await state.writeAuthProfiles({ version: 1, profiles: {} });
    const { startGatewayServer } = await import("./server.js");
    const first = await startGatewayServer(port, options);
    try {
      await upsertSessionEntryCore(scope, {
        sessionId: "retained",
        updatedAt: 1,
        label: "before-transition",
      });
    } finally {
      await first.close();
    }
    const paths = [
      resolveOpenClawStateSqlitePath(state.env),
      resolveOpenClawAgentSqlitePath({ agentId: "main", env: state.env }),
    ];
    for (const pathname of paths) {
      expect([...fs.readFileSync(pathname).subarray(18, 20)]).toEqual([2, 2]);
      retireSqliteDatabaseAdmissionForPath(pathname);
      if (initial === "delete") {
        const database = new DatabaseSync(pathname);
        try {
          database.exec("PRAGMA journal_mode = DELETE");
        } finally {
          database.close();
        }
      }
    }
    const fsType = policy === "rollback" ? 0x01021997 : 0xef53;
    const preload = state.path("rollback-filesystem.cjs");
    fs.writeFileSync(
      preload,
      `const fs = require("node:fs");
const original = fs.statfsSync;
fs.statfsSync = function(pathname, ...args) {
  const result = original.call(this, pathname, ...args);
  if (String(pathname).startsWith(${JSON.stringify(state.home)})) result.type = ${fsType};
  return result;
};
require("node:module").syncBuiltinESMExports();
`,
    );
    const statfs = fs.statfsSync;
    vi.spyOn(fs, "statfsSync").mockImplementation((...args) => {
      const result = statfs(...args);
      if (String(args[0]).startsWith(state.home)) {
        result.type = fsType;
      }
      return result;
    });
    for (const [name, value] of Object.entries(sqliteWorkerPreloadEnv(preload))) {
      vi.stubEnv(name, value);
    }
    await withAgentDatabaseStartupAdmission(async (admission) => {
      await assertOpenClawDatabasesReady({ env: state.env, operation: "gateway-startup", config });
      const second = await startGatewayServer(port, options);
      try {
        await admission.waitForAgentPreparation("main", { env: state.env });
        expect(loadSessionEntryReadOnly(scope)).toMatchObject({
          sessionId: "retained",
          label: "before-transition",
        });
        await upsertSessionEntryCore(scope, {
          sessionId: "retained",
          updatedAt: 2,
          label: "after-transition",
        });
        expect(loadSessionEntryReadOnly(scope)).toMatchObject({
          sessionId: "retained",
          label: "after-transition",
        });
        const response = await fetch(`http://localhost:${port}/healthz`);
        expect(response.ok).toBe(true);
        for (const pathname of paths) {
          const headerMode = policy === "rollback" ? 1 : 2;
          expect([...fs.readFileSync(pathname).subarray(18, 20)], pathname).toEqual([
            headerMode,
            headerMode,
          ]);
        }
      } finally {
        await second.close();
      }
    });
  },
);
