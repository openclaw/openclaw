import path from "node:path";
import { withTempHome } from "openclaw/plugin-sdk/test-env";
import { describe, expect, it } from "vitest";
import { closeOpenClawAgentDatabaseByPathAsync } from "../../state/openclaw-agent-db-lifecycle.js";
import {
  registerOpenClawAgentDatabase,
  unregisterOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db-registry.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import {
  loadSessionEntry,
  loadSessionEntryReadOnly,
  replaceSessionEntry,
} from "./session-accessor.js";
import { resolveSqliteTargetFromSessionStorePath } from "./session-sqlite-target.js";

describe("explicit SQLite session target ownership", () => {
  it("requires the registry and file to agree before overriding a directory hint", async () => {
    await withTempHome(async (home) => {
      const env = { ...process.env, OPENCLAW_STATE_DIR: path.join(home, ".openclaw") };
      const directory = path.join(env.OPENCLAW_STATE_DIR, "agents", "former");
      const file = path.join(directory, "agent", "openclaw-agent.sqlite");
      const target = { agentId: "scribe", path: file, env };
      openOpenClawAgentDatabase(target);
      await closeOpenClawAgentDatabaseByPathAsync(file);
      expect(resolveSqliteTargetFromSessionStorePath(file, target).agentId).toBe("scribe");
      expect(
        resolveSqliteTargetFromSessionStorePath(
          path.join(directory, "sessions", "sessions.json"),
          target,
        ).agentId,
      ).toBe("former");
      unregisterOpenClawAgentDatabase(target);
      expect(resolveSqliteTargetFromSessionStorePath(file, target).agentId).toBe("former");
      const other = { ...target, agentId: "other" };
      registerOpenClawAgentDatabase(other);
      expect(resolveSqliteTargetFromSessionStorePath(file, other).agentId).toBe("former");
      registerOpenClawAgentDatabase(target);
      expect(resolveSqliteTargetFromSessionStorePath(file, target).agentId).toBe("former");
    });
  });

  it("keeps scoped rows for multiple agents in one exact SQLite locator", async () => {
    await withTempHome(async (home) => {
      const env = { ...process.env, OPENCLAW_STATE_DIR: path.join(home, ".openclaw") };
      const storePath = path.join(home, "shared.sqlite");
      const mainScope = {
        agentId: "main",
        defaultAgentId: "main",
        env,
        sessionKey: "agent:main:main",
        storePath,
      };
      const opsScope = {
        agentId: "ops",
        defaultAgentId: "main",
        env,
        sessionKey: "agent:ops:main",
        storePath,
      };

      const now = Date.now();
      await replaceSessionEntry(mainScope, { sessionId: "main-session", updatedAt: now });
      await replaceSessionEntry(opsScope, { sessionId: "ops-session", updatedAt: now + 1 });

      expect(loadSessionEntry(mainScope)).toMatchObject({ sessionId: "main-session" });
      expect(loadSessionEntry(opsScope)).toMatchObject({ sessionId: "ops-session" });
    });
  });

  it.each(["missing", "ambiguous"])(
    "honors cold durable ownership when registration is %s",
    async (registration) => {
      await withTempHome(async (home) => {
        const stateDir = path.join(home, ".openclaw");
        const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
        const databasePath = path.join(home, "shared.sqlite");
        openOpenClawAgentDatabase({ agentId: "ops", env, path: databasePath });
        await closeOpenClawAgentDatabaseByPathAsync(databasePath);
        if (registration === "missing") {
          unregisterOpenClawAgentDatabase({ agentId: "ops", env, path: databasePath });
        } else {
          registerOpenClawAgentDatabase({ agentId: "main", env, path: databasePath });
        }

        expect(resolveSqliteTargetFromSessionStorePath(databasePath, { env })).toMatchObject({
          agentId: "ops",
          ownerSource: "database-path",
          path: databasePath,
        });
      });
    },
  );

  it.each([
    { locator: "shared.sqlite", database: "shared.sqlite", ownerSource: "database-registry" },
    { locator: "shared.json", database: "shared.sqlite", ownerSource: "database-registry" },
    { locator: "shared.json", database: "shared.main.sqlite", ownerSource: "registered-suffixed" },
  ])(
    "rejects a mismatched physical owner for $locator in $database",
    async ({ locator, database, ownerSource }) => {
      await withTempHome(async (home) => {
        const env = { ...process.env, OPENCLAW_STATE_DIR: path.join(home, ".openclaw") };
        const storePath = path.join(home, locator);
        const databasePath = path.join(home, database);
        openOpenClawAgentDatabase({ agentId: "ops", env, path: databasePath });
        await closeOpenClawAgentDatabaseByPathAsync(databasePath);
        unregisterOpenClawAgentDatabase({ agentId: "ops", env, path: databasePath });
        registerOpenClawAgentDatabase({ agentId: "main", env, path: databasePath });

        expect(resolveSqliteTargetFromSessionStorePath(storePath, { env })).toMatchObject({
          agentId: "main",
          ownerSource,
          path: databasePath,
        });
        expect(() =>
          loadSessionEntryReadOnly({
            agentId: "main",
            env,
            storePath,
            sessionKey: "agent:main:main",
          }),
        ).toThrow("belongs to agent ops; requested agent main");
      });
    },
  );
});
