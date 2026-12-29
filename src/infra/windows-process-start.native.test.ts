import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ProcSafeError } from "@openclaw/proc-safe/errors";
import { readProcessIdentity } from "@openclaw/proc-safe/identity";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { isPidAlive, isPidDefinitelyDead } from "../shared/pid-alive.js";
import { GATEWAY_OWNER_HEARTBEAT_STALE_MS } from "./gateway-lock-payload.js";
import { getWindowsPowerShellExePath } from "./windows-install-roots.js";

it("keeps the PID identity source closure loadable by native Node without a workspace resolver", () => {
  const source = new URL("../shared/pid-alive.ts", import.meta.url).href;
  const stdout = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const module = await import(${JSON.stringify(source)}); console.log(typeof module.getFileLockProcessStartTime);`,
    ],
    { env: {}, encoding: "utf8", timeout: 5000 },
  );
  expect(stdout.trim()).toBe("function");
});

it.skipIf(process.platform !== "win32")(
  "reads the same kernel creation timestamp without a shell after native source import",
  () => {
    const source = new URL("./windows-process-start.ts", import.meta.url).href;
    const stdout = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
          import childProcess from "node:child_process";
          import { Worker } from "node:worker_threads";
          import { once } from "node:events";
          import { syncBuiltinESMExports } from "node:module";
          const powershell = ${JSON.stringify(getWindowsPowerShellExePath())};
          const expected = Date.parse(childProcess.execFileSync(powershell, [
            "-NoProfile", "-NonInteractive", "-Command",
            "$p = [System.Diagnostics.Process]::GetProcessById(" + process.pid + "); try { [Console]::Out.Write($p.StartTime.ToUniversalTime().ToString('o')) } finally { $p.Dispose() }"
          ], { encoding: "utf8", timeout: 5000, windowsHide: true }));
          childProcess.spawnSync = () => { throw new Error("unexpected shell fallback"); };
          syncBuiltinESMExports();
          const { readWindowsProcessStartTimeSync } = await import(${JSON.stringify(source)});
          const actual = readWindowsProcessStartTimeSync(process.pid);
          if (!Number.isFinite(expected) || actual !== expected) {
            throw new Error("native creation timestamp differs from the kernel shell query");
          }
          const worker = new Worker(new URL('data:text/javascript,' + encodeURIComponent(
            'import { parentPort, workerData } from "node:worker_threads"; ' +
            'import childProcess from "node:child_process"; import { syncBuiltinESMExports } from "node:module"; ' +
            'childProcess.spawnSync = () => { throw new Error("unexpected Worker shell fallback"); }; syncBuiltinESMExports(); ' +
            'import { readWindowsProcessStartTimeSync } from ' + ${JSON.stringify(JSON.stringify(source))} + '; ' +
            'parentPort.postMessage(readWindowsProcessStartTimeSync(workerData));'
          )), { workerData: process.pid });
          try {
            const [workerTime] = await once(worker, "message");
            if (workerTime !== expected) throw new Error("Worker timestamp differs from kernel query");
          } finally { await worker.terminate(); }
          console.log("native identity matches");
        `,
      ],
      { env: {}, encoding: "utf8", timeout: 10000 },
    );
    expect(stdout.trim()).toBe("native identity matches");
  },
);

const temp = useAutoCleanupTempDirTracker(afterEach);
vi.mock("@openclaw/proc-safe/identity", { spy: true });

it.runIf(process.platform === "win32")(
  "requires an expired heartbeat and a missing Windows PID when handle access is denied",
  async ({ onTestFinished }) => {
    const { readActiveGatewayLockIdentity, resolveGatewayLockPaths } =
      await import("./gateway-lock.js");
    const child = spawnSync(process.execPath, ["-e", ""], { timeout: 5000, windowsHide: true });
    expect(child.status).toBe(0);
    const lockDir = temp.make("openclaw-denied-pid-");
    const env = {
      OPENCLAW_STATE_DIR: lockDir,
      OPENCLAW_CONFIG_PATH: path.join(lockDir, "openclaw.json"),
    };
    const { configLockPath, configPath } = resolveGatewayLockPaths(env, lockDir);
    const inspect = () => readActiveGatewayLockIdentity({ env, lockDir, requireInspection: true });
    const stale = new Date(Date.now() - GATEWAY_OWNER_HEARTBEAT_STALE_MS - 1000);
    const deny = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("denied"), { code: "EPERM" });
    });
    const identity = vi.mocked(readProcessIdentity).mockImplementation(() => {
      throw new ProcSafeError("access-denied", "hidden");
    });
    onTestFinished(() => {
      deny.mockRestore();
      identity.mockRestore();
    });
    for (const pid of [process.pid, child.pid]) {
      const record = JSON.stringify({
        pid,
        configPath,
        createdAt: stale.toISOString(),
        port: 18789,
      });
      fs.writeFileSync(configLockPath, record);
      await expect(inspect()).rejects.toThrow("cannot verify Gateway ownership");
      fs.utimesSync(configLockPath, stale, stale);
      const dead = pid === child.pid;
      expect([isPidAlive(pid), isPidDefinitelyDead(pid)]).toEqual([!dead, dead]);
      if (dead) {
        await expect(inspect()).resolves.toBeUndefined();
      } else {
        await expect(inspect()).rejects.toThrow("cannot verify Gateway ownership");
      }
      expect(fs.readFileSync(configLockPath, "utf8")).toBe(record);
    }
  },
);

it.runIf(process.platform === "win32")(
  "recovers the lock of a stopped process after this PC was renamed",
  async () => {
    const { resolveGatewayLockPaths } = await import("./gateway-lock.js");
    const { inspectGatewayLockRecovery, recoverGatewayLock } =
      await import("./gateway-lock-recovery.js");
    const { acquireGatewayStateOwner } = await import("./gateway-state-owner.js");
    const { defaultPayload } = await import("./gateway-state-owner-record.js");
    const stateDir = temp.make("openclaw-renamed-pc-");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(stateDir, "openclaw.json"));
    const child = spawnSync(process.execPath, ["-e", ""], { timeout: 5000, windowsHide: true });
    const databasePath = path.join(stateDir, "state", "openclaw.sqlite");
    const { ownerLockPath } = resolveGatewayLockPaths(process.env);
    fs.mkdirSync(path.dirname(ownerLockPath), { recursive: true });
    fs.writeFileSync(
      ownerLockPath,
      JSON.stringify({
        ...defaultPayload(databasePath),
        pid: child.pid,
        processNamespace: { platform: "win32", host: "name-before-the-rename" },
      }),
    );
    expect(() => acquireGatewayStateOwner({ databasePath })).toThrow(
      "Only after verifying that every listed holder has stopped",
    );
    const inspection = await inspectGatewayLockRecovery();
    expect(inspection.holders.join("\n")).toContain("name-before-the-rename");
    await expect(
      recoverGatewayLock({ confirmation: inspection.confirmation }),
    ).resolves.toMatchObject({ recovered: true, removed: 1 });
    acquireGatewayStateOwner({ databasePath }).release();
  },
);
