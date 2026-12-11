// Tests that an unactionable lock timeout names the lock file the operator must inspect.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as pidAlive from "../shared/pid-alive.js";
import { OPENCLAW_SQLITE_BUSY_TIMEOUT_MS } from "../state/openclaw-state-db-contract.js";
import { createSuiteTempRootTracker } from "../test-helpers/temp-dir.js";
import { readGatewayLockProcessNamespace } from "./gateway-lock-payload.js";
import * as gatewayLockProcess from "./gateway-lock-process.js";
import { acquireGatewayLock, resolveGatewayLockPaths } from "./gateway-lock.js";
import {
  acquireGatewayStateOwner,
  acquireStateDatabaseSchemaLease,
} from "./gateway-state-owner.js";

const fixtureRootTracker = createSuiteTempRootTracker({
  prefix: "openclaw-gateway-lock-unactionable-",
});

/**
 * Deterministic deadline control: `now` and `sleep` are the pair acquireGatewayLock
 * already takes, so the poll loop advances virtual time instead of waiting. It starts
 * from the real clock so staleness checks against real lock files stay meaningful.
 */
function createDeadlineClock() {
  let currentMs = Date.now();
  return {
    now: () => currentMs,
    sleep: async (ms: number) => {
      currentMs += ms;
    },
  };
}

async function pathExists(target: string): Promise<boolean> {
  return fs
    .access(target)
    .then(() => true)
    .catch(() => false);
}

async function makeCase() {
  const stateDir = await fixtureRootTracker.make("case");
  const lockDir = path.join(stateDir, "__locks");
  const configPath = path.join(stateDir, "openclaw.json");
  await fs.writeFile(configPath, "{}", "utf8");
  const env = {
    ...process.env,
    OPENCLAW_CONFIG_PATH: configPath,
    OPENCLAW_STATE_DIR: stateDir,
  };
  return { env, lockDir, ...resolveGatewayLockPaths(env, lockDir) };
}

function attemptLock({
  env,
  lockDir,
}: Pick<Awaited<ReturnType<typeof makeCase>>, "env" | "lockDir">) {
  const clock = createDeadlineClock();
  return acquireGatewayLock({
    allowInTests: true,
    env,
    lockDir,
    role: "sqlite-maintenance",
    timeoutMs: 250,
    pollIntervalMs: 25,
    now: clock.now,
    sleep: clock.sleep,
  });
}

describe("Gateway lock timeout diagnostics", () => {
  beforeAll(async () => {
    await fixtureRootTracker.setup();
  });

  afterAll(async () => {
    await fixtureRootTracker.cleanup();
  });

  it.each([
    {
      kind: "schema",
      useDefaultLockDir: true,
      releaseOnWait: true,
      timeoutMs: 50,
      expectedWaits: 1,
      expectedWaitedMs: 50,
      expectedRole: "agent-embedded/schema",
      expectedLockKind: "compatibility lock",
    },
    {
      kind: "schema",
      useDefaultLockDir: true,
      releaseOnWait: false,
      timeoutMs: undefined,
      expectedWaits: OPENCLAW_SQLITE_BUSY_TIMEOUT_MS / 250,
      expectedWaitedMs: OPENCLAW_SQLITE_BUSY_TIMEOUT_MS,
      expectedRole: "agent-embedded/schema",
      expectedLockKind: "compatibility lock",
    },
    {
      kind: "schema",
      useDefaultLockDir: false,
      releaseOnWait: true,
      timeoutMs: 50,
      expectedWaits: 1,
      expectedWaitedMs: 50,
      expectedRole: "sqlite-maintenance/schema",
      expectedLockKind: "primary lock",
    },
    {
      kind: "schema",
      useDefaultLockDir: false,
      releaseOnWait: false,
      timeoutMs: 50,
      expectedWaits: 2,
      expectedWaitedMs: 50,
      expectedRole: "sqlite-maintenance/schema",
      expectedLockKind: "primary lock",
    },
    {
      kind: "offline-primary",
      useDefaultLockDir: false,
      releaseOnWait: false,
      timeoutMs: 50,
      expectedWaits: 0,
      expectedWaitedMs: 0,
      expectedRole: "sqlite-maintenance",
      expectedLockKind: "primary lock",
    },
    {
      kind: "offline-lock",
      useDefaultLockDir: true,
      releaseOnWait: false,
      timeoutMs: 50,
      expectedWaits: 0,
      expectedWaitedMs: 0,
      expectedRole: "agent-embedded",
      expectedLockKind: "compatibility lock",
    },
    {
      kind: "gateway",
      useDefaultLockDir: true,
      releaseOnWait: false,
      timeoutMs: 50,
      expectedWaits: 0,
      expectedWaitedMs: 0,
      expectedRole: "gateway",
      expectedLockKind: "compatibility lock",
    },
  ] as const)(
    "waits only for verified transient schema custody ($kind, defaultLockDir: $useDefaultLockDir, releases: $releaseOnWait)",
    async ({
      kind,
      useDefaultLockDir,
      releaseOnWait,
      timeoutMs,
      expectedWaits,
      expectedWaitedMs,
      expectedRole,
      expectedLockKind,
    }) => {
      const { env, lockDir, stateDir } = await makeCase();
      const databasePath = path.join(stateDir, "state", "openclaw.sqlite");
      const holder =
        kind === "schema"
          ? acquireStateDatabaseSchemaLease(databasePath)
          : kind === "offline-primary"
            ? acquireGatewayStateOwner({ databasePath })
            : await acquireGatewayLock({
                allowInTests: true,
                env,
                role: kind === "gateway" ? "gateway" : "sqlite-maintenance",
                timeoutMs: 0,
              });
      if (!holder) {
        throw new Error(`Expected ${kind} holder`);
      }
      const clock = createDeadlineClock();
      let waits = 0;
      try {
        const attempt = acquireGatewayLock({
          waitForTransientSchemaOwner: true,
          allowInTests: true,
          env,
          ...(useDefaultLockDir ? {} : { lockDir }),
          role: "sqlite-maintenance",
          ...(timeoutMs === undefined ? {} : { timeoutMs, pollIntervalMs: 25 }),
          now: clock.now,
          sleep: async (ms) => {
            waits += 1;
            if (releaseOnWait) {
              await holder.release();
            }
            await clock.sleep(ms);
          },
        });
        if (releaseOnWait) {
          const lock = await attempt;
          try {
            expect(lock).not.toBeNull();
          } finally {
            await lock?.release();
          }
        } else {
          const failure = await attempt.catch((error: unknown) => error);
          expect(failure).toBeInstanceOf(Error);
          const message = failure instanceof Error ? failure.message : String(failure);
          expect(message).toContain("state database is busy");
          expect(message).toContain(
            `holder ${process.pid} (role ${expectedRole}, ${expectedLockKind})`,
          );
          if (expectedWaits > 0) {
            expect(message).toContain(`; waited ${expectedWaitedMs}ms for Gateway state ownership`);
          } else {
            expect(message).not.toContain("waited ");
          }
        }
        expect(waits).toBe(expectedWaits);
      } finally {
        if (!releaseOnWait || waits === 0) {
          await holder.release();
        }
      }
    },
  );

  it.each([
    {
      label: "unverified agent-embedded/schema on compatibility lock",
      lockKey: "stateLockPath" as const,
      role: "agent-embedded" as const,
      stateOwnerKind: "schema" as const,
      includeStartTime: false,
      waitForTransientSchemaOwner: true,
      expectedRole: "agent-embedded/schema",
      expectedLockKind: "compatibility lock",
    },
    {
      label: "unclassified holder on compatibility lock",
      lockKey: "stateLockPath" as const,
      role: undefined,
      stateOwnerKind: undefined,
      includeStartTime: false,
      waitForTransientSchemaOwner: true,
      expectedRole: "unknown",
      expectedLockKind: "compatibility lock",
    },
    {
      label: "verified agent-embedded/schema on config lock",
      lockKey: "configLockPath" as const,
      role: "agent-embedded" as const,
      stateOwnerKind: "schema" as const,
      includeStartTime: true,
      waitForTransientSchemaOwner: true,
      expectedRole: "agent-embedded/schema",
      expectedLockKind: "config lock",
    },
    {
      label: "verified agent-embedded/schema when transient wait is disabled",
      lockKey: "stateLockPath" as const,
      role: "agent-embedded" as const,
      stateOwnerKind: "schema" as const,
      includeStartTime: true,
      waitForTransientSchemaOwner: false,
      expectedRole: "agent-embedded/schema",
      expectedLockKind: "compatibility lock",
    },
  ])(
    "fails fast for $label and reports holder PID, role, and lock kind",
    async ({
      lockKey,
      role,
      stateOwnerKind,
      includeStartTime,
      waitForTransientSchemaOwner,
      expectedRole,
      expectedLockKind,
    }) => {
      const { env, configPath, stateDir } = await makeCase();
      const paths = resolveGatewayLockPaths(env);
      const lockPath = paths[lockKey];
      await fs.mkdir(path.dirname(lockPath), { recursive: true });
      const startTime = includeStartTime
        ? gatewayLockProcess.readGatewayLockProcessStartTime(process.pid, process.platform, 1000)
        : null;
      if (includeStartTime) {
        expect(startTime).not.toBeNull();
      }
      await fs.writeFile(
        lockPath,
        JSON.stringify({
          pid: process.pid,
          createdAt: new Date().toISOString(),
          configPath,
          stateDir,
          processNamespace: readGatewayLockProcessNamespace(),
          ...(role ? { role } : {}),
          ...(stateOwnerKind ? { stateOwnerKind } : {}),
          ...(startTime !== null ? { startTime } : {}),
        }),
        "utf8",
      );
      const cmdlineSpy = includeStartTime
        ? undefined
        : vi.spyOn(gatewayLockProcess, "readGatewayLockProcessCmdline").mockReturnValue(null);
      const clock = createDeadlineClock();
      let waits = 0;
      try {
        const failure = await acquireGatewayLock({
          allowInTests: true,
          env,
          role: "sqlite-maintenance",
          waitForTransientSchemaOwner,
          timeoutMs: 50,
          pollIntervalMs: 25,
          now: clock.now,
          sleep: async (ms) => {
            waits += 1;
            await clock.sleep(ms);
          },
        }).catch((error: unknown) => error);
        expect(waits).toBe(0);
        expect(failure).toBeInstanceOf(Error);
        const message = failure instanceof Error ? failure.message : String(failure);
        expect(message).toContain(lockPath);
        expect(message).toContain(
          `holder ${process.pid} (role ${expectedRole}, ${expectedLockKind})`,
        );
        expect(message).not.toContain("waited ");
      } finally {
        cmdlineSpy?.mockRestore();
      }
    },
  );

  it("treats a schema compatibility holder that exits mid-inspection as dead rather than unknown", async () => {
    const { env, configPath, stateDir } = await makeCase();
    const { stateLockPath } = resolveGatewayLockPaths(env);
    await fs.mkdir(path.dirname(stateLockPath), { recursive: true });
    await fs.writeFile(
      stateLockPath,
      JSON.stringify({
        pid: process.pid,
        createdAt: new Date().toISOString(),
        configPath,
        stateDir,
        role: "agent-embedded",
        stateOwnerKind: "schema",
        startTime: 123,
        processNamespace: readGatewayLockProcessNamespace(),
      }),
      "utf8",
    );
    const startSpy = vi
      .spyOn(gatewayLockProcess, "readGatewayLockProcessStartTime")
      .mockReturnValue(null);
    const cmdlineSpy = vi
      .spyOn(gatewayLockProcess, "readGatewayLockProcessCmdline")
      .mockReturnValue(null);
    const deadSpy = vi.spyOn(pidAlive, "isPidDefinitelyDead").mockReturnValue(true);
    try {
      const lock = await acquireGatewayLock({
        allowInTests: true,
        env,
        role: "sqlite-maintenance",
        waitForTransientSchemaOwner: true,
        timeoutMs: 0,
      });
      try {
        expect(lock).not.toBeNull();
      } finally {
        await lock?.release();
      }
    } finally {
      startSpy.mockRestore();
      cmdlineSpy.mockRestore();
      deadSpy.mockRestore();
    }
  });

  it("names the process owner sidecar when a held owner cannot be verified", async () => {
    const { env, lockDir, stateDir, ownerLockPath, stateLockPath } = await makeCase();
    // Primary-only holder: the process owner sidecar, without the compatibility
    // projection that a fully acquired Gateway lock publishes beside it. This is
    // the lifecycle that made the diagnostic name a `gateway.state.lock` nothing
    // ever wrote, so the assertion below pins the sidecar that really blocked.
    const holder = acquireGatewayStateOwner({
      databasePath: path.join(stateDir, "state", "openclaw.sqlite"),
    });
    expect(await pathExists(stateLockPath)).toBe(false);

    try {
      // withLegacyMigrationStateLock budgets: 250 ms to win, poll every 25 ms.
      const attempt = attemptLock({ env, lockDir });
      await expect(attempt).rejects.toThrow(ownerLockPath);
    } finally {
      holder.release();
    }
  });

  it.each(["stateLockPath", "configLockPath"] as const)(
    "names %s when its recorded owner cannot be verified",
    async (lockKey) => {
      const fixture = await makeCase();
      const { env, lockDir, configPath, stateDir } = fixture;
      const lockPath = fixture[lockKey];
      await fs.mkdir(lockDir, { recursive: true });
      // Keep the primary sidecar free so it cannot mask either historical lock.
      // A live but unverifiable recorded owner must remain unreclaimed.
      await fs.writeFile(
        lockPath,
        JSON.stringify({
          pid: process.pid,
          createdAt: new Date().toISOString(),
          configPath,
          stateDir,
        }),
        "utf8",
      );
      await expect(attemptLock({ env, lockDir })).rejects.toThrow(lockPath);
    },
  );

  it("names the process owner sidecar when the failure never reached contention", async () => {
    // A failure that is not a GatewayStateOwnerContentionError never gets a lock
    // file attributed to it by the retry loop, so the message used to end at
    // "failed to acquire gateway state ownership" with nothing for the operator
    // to go and look at. Ownership lives in the process owner sidecar, so name it.
    const { env, lockDir, stateDir } = await makeCase();
    // On Windows the primary owner directory lives under os.homedir(); isolate it
    // inside this case so earlier tests in the file do not pre-create it.
    const homedir = vi.spyOn(os, "homedir").mockReturnValue(stateDir);
    try {
      const { ownerLockPath } = resolveGatewayLockPaths(env, lockDir);
      await fs.mkdir(lockDir, { recursive: true });
      // A regular file where the owner lock directory belongs: creating it fails
      // with a filesystem error, which is not a contention error, so the loop
      // cannot name a path itself.
      await fs.mkdir(path.dirname(path.dirname(ownerLockPath)), { recursive: true });
      await fs.writeFile(path.dirname(ownerLockPath), "not a directory", "utf8");

      const attempt = attemptLock({ env, lockDir });
      await expect(attempt).rejects.toThrow(ownerLockPath);
    } finally {
      homedir.mockRestore();
    }
  });

  it("names the state lock file left by a Gateway in another PID namespace", async () => {
    const { env, lockDir, stateLockPath, configPath, stateDir } = await makeCase();
    await fs.mkdir(lockDir, { recursive: true });
    // A containerized Gateway sharing this state dir records its own namespace,
    // so the strict payload check refuses it before any owner contention.
    await fs.writeFile(
      stateLockPath,
      JSON.stringify({
        pid: process.pid,
        createdAt: new Date().toISOString(),
        configPath,
        stateDir,
        role: "gateway",
        processNamespace: { platform: "linux", host: "gateway-container", pidNsInode: "1" },
      }),
      "utf8",
    );

    const attempt = attemptLock({ env, lockDir });
    await expect(attempt).rejects.toThrow(stateLockPath);
  });
});
