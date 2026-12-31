import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSuiteTempRootTracker } from "../test-helpers/temp-dir.js";
import { readGatewayLockProcessNamespace } from "./gateway-lock-payload.js";
import { acquireGatewayLock, resolveGatewayLockPaths } from "./gateway-lock.js";
import {
  acquireGatewayStateOwner,
  acquireStateDatabaseSchemaLease,
} from "./gateway-state-owner.js";

const fixtureRootTracker = createSuiteTempRootTracker({
  prefix: "openclaw-gateway-lock-unactionable-",
});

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

async function makeDefaultLockDirCase() {
  const { env } = await makeCase();
  return { env, ...resolveGatewayLockPaths(env) };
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
    { kind: "schema", defaultLockDir: false, releaseOnWait: true, expectedWaits: 1 },
    { kind: "schema", defaultLockDir: false, releaseOnWait: false, expectedWaits: 2 },
    { kind: "offline", defaultLockDir: false, releaseOnWait: false, expectedWaits: 0 },
    { kind: "schema", defaultLockDir: true, releaseOnWait: true, expectedWaits: 1 },
    { kind: "schema", defaultLockDir: true, releaseOnWait: false, expectedWaits: 2 },
  ])(
    "waits only for transient schema custody ($kind, default lock directory: $defaultLockDir, releases: $releaseOnWait)",
    async ({ kind, defaultLockDir, releaseOnWait, expectedWaits }) => {
      const { env, lockDir: caseLockDir, stateDir } = await makeCase();
      const lockDir = defaultLockDir ? undefined : caseLockDir;
      const databasePath = path.join(stateDir, "state", "openclaw.sqlite");
      const holder =
        kind === "schema"
          ? acquireStateDatabaseSchemaLease(databasePath)
          : acquireGatewayStateOwner({ databasePath });
      const clock = createDeadlineClock();
      let waits = 0;
      try {
        if (defaultLockDir) {
          expect(
            JSON.parse(await fs.readFile(resolveGatewayLockPaths(env).stateLockPath, "utf8")),
          ).toMatchObject({
            pid: process.pid,
            role: "agent-embedded",
            stateOwnerKind: "schema",
          });
        }
        const attempt = acquireGatewayLock({
          waitForTransientSchemaOwner: true,
          allowInTests: true,
          env,
          lockDir,
          role: "sqlite-maintenance",
          timeoutMs: 50,
          pollIntervalMs: 25,
          now: clock.now,
          sleep: async (ms) => {
            waits += 1;
            if (releaseOnWait) {
              holder.release();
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
          await expect(attempt).rejects.toThrow(
            defaultLockDir
              ? `Holder pid ${process.pid}, role agent-embedded, schema lease, compatibility lock.`
              : "state database is busy",
          );
        }
        expect(waits).toBe(expectedWaits);
      } finally {
        if (!releaseOnWait || waits === 0) {
          holder.release();
        }
      }
    },
  );

  it.each([
    { holder: "offline maintenance" as const },
    { holder: "embedded agent" as const },
    { holder: "unverified schema record" as const },
  ])("fails fast on a $holder in the default compatibility lock", async ({ holder }) => {
    const { env, stateDir, stateLockPath, configPath } = await makeDefaultLockDirCase();
    let lock: Awaited<ReturnType<typeof acquireGatewayLock>> = null;
    if (holder === "unverified schema record") {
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
          processNamespace: readGatewayLockProcessNamespace() ?? undefined,
        }),
        "utf8",
      );
    } else {
      lock = await acquireGatewayLock({
        allowInTests: true,
        env,
        role: holder === "offline maintenance" ? "sqlite-maintenance" : "agent-embedded",
      });
    }
    const clock = createDeadlineClock();
    let waits = 0;
    try {
      await expect(
        acquireGatewayLock({
          waitForTransientSchemaOwner: true,
          allowInTests: true,
          env,
          role: "sqlite-maintenance",
          timeoutMs: 50,
          pollIntervalMs: 25,
          now: clock.now,
          sleep: async (ms) => {
            waits += 1;
            await clock.sleep(ms);
          },
        }),
      ).rejects.toThrow("state database is busy");
      expect(waits).toBe(0);
    } finally {
      await lock?.release();
    }
  });

  it.each([
    { holder: "agent-embedded" as const, routeGatewayOwner: true, expectedWaits: 1 },
    { holder: "gateway" as const, routeGatewayOwner: true, expectedWaits: 0 },
    { holder: "gateway" as const, routeGatewayOwner: false, expectedWaits: 1 },
  ])(
    "lets an embedded caller with a budget wait $expectedWaits time(s) on a $holder owner",
    async ({ holder, routeGatewayOwner, expectedWaits }) => {
      const { env } = await makeDefaultLockDirCase();
      const owner = await acquireGatewayLock({
        allowInTests: true,
        env,
        role: holder,
        timeoutMs: 0,
      });
      const clock = createDeadlineClock();
      let waits = 0;
      const attempt = acquireGatewayLock({
        allowInTests: true,
        env,
        role: "agent-embedded",
        routeGatewayOwner,
        timeoutMs: 50,
        pollIntervalMs: 25,
        now: clock.now,
        sleep: async (ms) => {
          waits += 1;
          await owner?.release();
          await clock.sleep(ms);
        },
      });
      try {
        if (expectedWaits) {
          const lock = await attempt;
          expect(lock).not.toBeNull();
          await lock?.release();
        } else {
          await expect(attempt).rejects.toThrow("state database is busy");
        }
        expect(waits).toBe(expectedWaits);
      } finally {
        await owner?.release();
      }
    },
  );

  it("names the process owner sidecar when a held owner cannot be verified", async () => {
    const { env, lockDir, stateDir, ownerLockPath, stateLockPath } = await makeCase();
    const holder = acquireGatewayStateOwner({
      databasePath: path.join(stateDir, "state", "openclaw.sqlite"),
    });
    expect(await pathExists(stateLockPath)).toBe(false);

    try {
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
    const { env, lockDir, ownerLockPath } = await makeCase();
    await fs.mkdir(lockDir, { recursive: true });
    await fs.mkdir(path.dirname(path.dirname(ownerLockPath)), { recursive: true });
    await fs.writeFile(path.dirname(ownerLockPath), "not a directory", "utf8");

    const attempt = attemptLock({ env, lockDir });
    await expect(attempt).rejects.toThrow(ownerLockPath);
  });

  it("names the state lock file left by a Gateway in another PID namespace", async () => {
    const { env, lockDir, stateLockPath, configPath, stateDir } = await makeCase();
    await fs.mkdir(lockDir, { recursive: true });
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
