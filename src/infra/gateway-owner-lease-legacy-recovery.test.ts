import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as pidAlive from "../shared/pid-alive.js";
import {
  closeOpenClawStateDatabaseForTest,
  withOpenClawStateStartupMigrationCheckpointDatabase,
} from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { resolveGatewayLockPaths } from "./gateway-lock.js";
import { readGatewayOwnerLease } from "./gateway-owner-lease.js";
import { createGatewayOwnerLeaseFixtures } from "./gateway-owner-lease.test-support.js";
import { requireNodeSqlite } from "./node-sqlite.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

afterEach(() => {
  closeOpenClawStateDatabaseForTest();
  vi.restoreAllMocks();
});

const { fixture, seedOwner, seedClosedOwner, acquireLock } = createGatewayOwnerLeaseFixtures(
  (prefix) => tempDirs.make(prefix),
);

describe("legacy Gateway owner lease recovery", () => {
  it.skipIf(process.platform !== "linux").each(["expired", "missing"] as const)(
    "preserves a namespace-less legacy Gateway lock when its matching lease is %s",
    async (kind) => {
      const env = await seedClosedOwner({}, (stateEnv) => {
        withOpenClawStateStartupMigrationCheckpointDatabase(
          (db) => {
            db.prepare(
              "UPDATE state_leases SET payload_json = json_remove(payload_json, '$.owner.processNamespace') WHERE scope = 'gateway-owner'",
            ).run();
          },
          { env: stateEnv },
        );
      });
      const databasePath = resolveOpenClawStateSqlitePath(env);
      const paths = resolveGatewayLockPaths(env);
      const payload = {
        pid: 2_147_483_647,
        ownerId: "previous-generation",
        role: "gateway",
        createdAt: new Date(Date.now() - 300_001).toISOString(),
        configPath: paths.configPath,
        stateDir: paths.stateDir,
      };
      fs.mkdirSync(path.dirname(paths.ownerLockPath), { recursive: true });
      const writeLocks = (value: object) => {
        for (const file of [paths.ownerLockPath, paths.stateLockPath]) {
          fs.writeFileSync(file, JSON.stringify(value));
        }
      };
      const acquire = () => acquireLock(env, { role: "sqlite-maintenance", timeoutMs: 0 });
      writeLocks(payload);
      const old = new Date(Date.now() - 600_000);
      fs.utimesSync(paths.ownerLockPath, old, old);
      await expect(acquire()).rejects.toThrow("cannot verify Gateway ownership");

      const { DatabaseSync } = requireNodeSqlite();
      const db = new DatabaseSync(databasePath);
      try {
        if (kind === "missing") {
          db.prepare("DELETE FROM state_leases WHERE scope = 'gateway-owner'").run();
        } else {
          db.prepare("UPDATE state_leases SET expires_at = ? WHERE scope = 'gateway-owner'").run(
            Date.now() - 1,
          );
        }
      } finally {
        db.close();
      }
      writeLocks(payload);
      await expect(acquire()).rejects.toThrow("cannot verify Gateway ownership");
      await expect(acquire()).rejects.toThrow("openclaw gateway recover-lock --json");
    },
  );

  it.skipIf(process.platform !== "linux")(
    "refuses a namespace-less legacy Gateway state lock before replacing the projection",
    async () => {
      const env = await seedClosedOwner({}, (stateEnv) => {
        withOpenClawStateStartupMigrationCheckpointDatabase(
          (db) => {
            db.prepare(
              "UPDATE state_leases SET expires_at = ?, payload_json = json_remove(payload_json, '$.owner.processNamespace') WHERE scope = 'gateway-owner'",
            ).run(Date.now() - 1);
          },
          { env: stateEnv },
        );
      });
      const paths = resolveGatewayLockPaths(env);
      fs.mkdirSync(path.dirname(paths.stateLockPath), { recursive: true });
      fs.writeFileSync(
        paths.stateLockPath,
        JSON.stringify({
          pid: 2_147_483_647,
          ownerId: "previous-generation",
          role: "gateway",
          createdAt: new Date(Date.now() - 300_001).toISOString(),
          configPath: paths.configPath,
          stateDir: paths.stateDir,
        }),
      );
      const old = new Date(Date.now() - 600_000);
      fs.utimesSync(paths.stateLockPath, old, old);
      await expect(acquireLock(env, { role: "sqlite-maintenance", timeoutMs: 0 })).rejects.toThrow(
        "cannot verify Gateway ownership",
      );
      const retained = JSON.parse(fs.readFileSync(paths.stateLockPath, "utf8")) as {
        ownerId: string;
      };
      expect(retained.ownerId).toBe("previous-generation");
    },
  );

  it.runIf(process.platform === "linux" || process.platform === "win32").each([
    { kind: "dead local", pid: 2_147_483_647, host: undefined, admit: true },
    { kind: "live local", pid: process.pid, host: undefined, admit: process.platform === "linux" },
    {
      kind: "foreign",
      pid: 2_147_483_647,
      host: "other-host",
      admit: process.platform === "linux",
    },
  ])(
    "handles an expired $kind legacy Gateway lease without lock files",
    async ({ pid, host, admit }) => {
      const env = await seedClosedOwner({ pid, host, expiresAt: Date.now() - 1 }, (stateEnv) => {
        withOpenClawStateStartupMigrationCheckpointDatabase(
          (db) => {
            db.prepare(
              "UPDATE state_leases SET payload_json = json_remove(payload_json, '$.owner.processNamespace') WHERE scope = 'gateway-owner'",
            ).run();
          },
          { env: stateEnv },
        );
      });
      const acquired = acquireLock(env, { role: "sqlite-maintenance", timeoutMs: 0 });
      if (!admit) {
        await expect(acquired).rejects.toThrow("cannot verify Gateway ownership");
        return;
      }
      const owner = await acquired;
      expect(owner).not.toBeNull();
      await owner?.release();
    },
  );

  it.each([false, true])(
    "startup waits at most 95 seconds for an unverifiable lease (renewing=%s)",
    async (renewing) => {
      let env: NodeJS.ProcessEnv;
      let now = Date.now();
      const began = now;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      {
        await using owner = fixture();
        env = owner.env;
        seedOwner(env, { host: "previous-container" });
      }
      const startup = acquireLock(env, {
        now: () => now,
        sleep: async (ms) => {
          expect(ms).toBe(5_000);
          // Resume at the deadline without repeatedly booting physical heartbeat workers.
          now = began + 95_000;
          if (renewing) {
            withOpenClawStateStartupMigrationCheckpointDatabase(
              (db) => {
                db.prepare(
                  "UPDATE state_leases SET heartbeat_at = ? WHERE scope = 'gateway-owner'",
                ).run(now);
              },
              { env },
            );
          }
        },
      });
      await expect(startup).rejects.toThrow("cannot verify Gateway ownership from this process");
      expect(readGatewayOwnerLease({ env })?.owner).toBe("previous-generation");
      expect(now - began).toBe(95_000);
    },
  );

  it("retries a transient own-process identity lookup before publishing", async () => {
    await using owner = fixture();
    const { env } = owner;
    const readStartTime = pidAlive.getFileLockProcessStartTime;
    vi.spyOn(pidAlive, "getFileLockProcessStartTime")
      .mockReturnValueOnce(null)
      .mockImplementation(readStartTime);
    const lease = owner.acquire();
    await lease.ready;
    expect(readGatewayOwnerLease({ env })?.state).toBe("live");
  });
});
