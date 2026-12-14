import { createHash } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as processIdentity from "../shared/pid-alive.js";
import {
  assertLegacyGatewayStoppedForMaintenance,
  hasLinuxGatewayServiceLockIdentity,
  readLegacyGatewayLockIdentity,
} from "./gateway-lock-legacy.js";
import {
  GATEWAY_OWNER_HEARTBEAT_STALE_MS,
  readGatewayLockProcessNamespace,
} from "./gateway-lock-payload.js";
import * as gatewayLockProcess from "./gateway-lock-process.js";
import { resolveGatewayLockPaths } from "./gateway-lock.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());

it.runIf(process.platform === "win32")(
  "correlates an April lock with its serving Windows process, not a recycled PID",
  async () => {
    const root = tempDirs.make("gateway-april-maintenance-");
    vi.spyOn(os, "tmpdir").mockReturnValue(root);
    const env = { OPENCLAW_CONFIG_PATH: path.join(root, "openclaw.json") };
    const lockDir = path.join(root, "openclaw");
    fs.mkdirSync(lockDir);
    const { configPath, configLockPath } = resolveGatewayLockPaths(env, lockDir);
    await using listener = createServer();
    await new Promise<void>((resolve) => {
      listener.listen(0, "127.0.0.1", resolve);
    });
    const address = listener.address();
    if (!address || typeof address === "string") {
      throw new Error("TCP listener missing");
    }
    const service = { pid: process.pid, port: address.port, executable: process.execPath };
    const writeLock = (createdAt: string) =>
      fs.writeFileSync(configLockPath, JSON.stringify({ pid: service.pid, configPath, createdAt }));
    writeLock(new Date().toISOString());
    await expect(readLegacyGatewayLockIdentity(env)).resolves.toMatchObject({ state: "unknown" });
    await expect(readLegacyGatewayLockIdentity(env, service)).resolves.toMatchObject({
      state: "alive",
    });
    writeLock(new Date(0).toISOString());
    await expect(readLegacyGatewayLockIdentity(env, service)).resolves.toMatchObject({
      state: "unknown",
    });
  },
);

it
  .runIf(process.platform === "linux")
  .each([
    "state-owner",
    "historical-clawdbot",
    "historical-clawdbot-temp",
    "historical-temp",
    "reused-pid",
    "different-config",
    "absent",
  ])("corroborates the selected service using its existing %s lock", async (kind) => {
  const root = tempDirs.make("gateway-service-lock-");
  vi.spyOn(os, "tmpdir").mockReturnValue(root);
  vi.spyOn(gatewayLockProcess, "readGatewayLockProcessStartTime").mockReturnValue(123);
  const env = {
    HOME: root,
    OPENCLAW_STATE_DIR: path.join(root, ".clawdbot"),
    OPENCLAW_CONFIG_PATH: path.join(root, ".clawdbot/clawdbot.json"),
  };
  const paths = resolveGatewayLockPaths(env);
  const name = `gateway.${createHash("sha1").update(paths.configPath).digest("hex").slice(0, 8)}.lock`;
  const lockPath =
    kind === "historical-clawdbot"
      ? path.join(paths.stateDir, name)
      : kind === "historical-temp" || kind === "historical-clawdbot-temp"
        ? path.join(
            root,
            (kind === "historical-clawdbot-temp" ? "clawdbot" : "openclaw") +
              (process.getuid?.() === undefined ? "" : `-${process.getuid?.()}`),
            name,
          )
        : paths.ownerLockPath;
  const record = JSON.stringify({
    pid: process.pid,
    startTime: kind === "reused-pid" ? 124 : 123,
    createdAt: "2026-01-24T00:00:00.000Z",
    configPath: kind === "different-config" ? path.join(root, "other.json") : paths.configPath,
    ...(kind === "state-owner"
      ? {
          role: "gateway",
          stateDir: paths.stateDir,
          processNamespace: readGatewayLockProcessNamespace(),
        }
      : {}),
  });
  if (kind !== "absent") {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(lockPath, record);
  }
  await expect(hasLinuxGatewayServiceLockIdentity(env, process.pid)).resolves.toBe(
    ["state-owner", "historical-clawdbot", "historical-clawdbot-temp", "historical-temp"].includes(
      kind,
    ),
  );
  if (kind !== "absent") {
    expect(fs.readFileSync(lockPath, "utf8")).toBe(record);
  }
});

const platforms = [
  { platform: "win32", provable: true },
  { platform: "darwin", provable: true },
  { platform: "linux", provable: false },
] as const;
const owners = [
  { owner: "exited", dead: true, startTime: null, expired: true, stopped: true },
  { owner: "reused", dead: false, startTime: 124, expired: true, stopped: true },
  { owner: "live", dead: false, startTime: 123, expired: true, stopped: false },
  { owner: "unverifiable", dead: false, startTime: null, expired: true, stopped: false },
  { owner: "recently exited", dead: true, startTime: null, expired: false, stopped: false },
];

describe.each(platforms)("legacy $platform maintenance", ({ platform, provable }) => {
  it.each(owners)("admits a $owner owner only when provably stopped", async (test) => {
    const root = tempDirs.make("gateway-legacy-maintenance-");
    vi.spyOn(os, "tmpdir").mockReturnValue(root);
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    vi.spyOn(processIdentity, "isPidDefinitelyDead").mockReturnValue(test.dead);
    vi.spyOn(processIdentity, "getFileLockProcessStartTime").mockReturnValue(test.startTime);
    const env = {
      HOME: root,
      OPENCLAW_STATE_DIR: path.join(root, "state"),
      OPENCLAW_CONFIG_PATH: path.join(root, "openclaw.json"),
    };
    const uid = process.getuid?.();
    const lockDir = path.join(root, uid === undefined ? "openclaw" : `openclaw-${uid}`);
    const { configLockPath } = resolveGatewayLockPaths(env, lockDir);
    fs.mkdirSync(lockDir, { recursive: true });
    const record = JSON.stringify({
      pid: 2_147_483_647,
      startTime: 123,
      createdAt: "2026-06-01T00:00:00.000Z",
      configPath: env.OPENCLAW_CONFIG_PATH,
    });
    fs.writeFileSync(configLockPath, record);
    const stamp = new Date(
      Date.now() - (test.expired ? GATEWAY_OWNER_HEARTBEAT_STALE_MS + 1000 : 0),
    );
    fs.utimesSync(configLockPath, stamp, stamp);

    const admission = assertLegacyGatewayStoppedForMaintenance(env);
    if (provable && test.stopped) {
      await expect(admission).resolves.toBeUndefined();
    } else {
      await expect(admission).rejects.toThrow("live or unverified owner");
      await expect(admission).rejects.toThrow("remove that file as the Gateway service account");
      if (platform === "linux") {
        await expect(admission).rejects.toThrow("run `openclaw gateway recover-lock`");
      }
    }
    expect(fs.readFileSync(configLockPath, "utf8")).toBe(record);
  });
});

it("names recover-lock for an unverifiable record at the state-local lock path", async () => {
  const root = tempDirs.make("gateway-legacy-state-local-");
  const env = {
    HOME: root,
    OPENCLAW_STATE_DIR: path.join(root, "state"),
    OPENCLAW_CONFIG_PATH: path.join(root, "openclaw.json"),
  };
  vi.spyOn(os, "tmpdir").mockReturnValue(path.join(env.OPENCLAW_STATE_DIR, "tmp"));
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  const { configLockPath } = resolveGatewayLockPaths(env);
  fs.mkdirSync(path.dirname(configLockPath), { recursive: true });
  fs.writeFileSync(
    configLockPath,
    JSON.stringify({
      pid: 2_147_483_647,
      startTime: 123,
      createdAt: "2026-06-01T00:00:00.000Z",
      configPath: env.OPENCLAW_CONFIG_PATH,
    }),
  );

  const refusal = await assertLegacyGatewayStoppedForMaintenance(env).catch(String);
  expect(refusal).toContain(`Legacy Gateway lock ${configLockPath}`);
  expect(refusal).toContain("run `openclaw gateway recover-lock`");
  expect(refusal).not.toContain("Stop that process");
});
