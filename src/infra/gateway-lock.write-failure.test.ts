import { type BigIntStats, chmodSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { acquireGatewayLock, GatewayLockError } from "./gateway-lock.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("node:fs") & { default: typeof import("node:fs") }
  >();
  const overrides = { chmodSync: vi.fn(actual.chmodSync) };
  return { ...actual, ...overrides, default: { ...actual.default, ...overrides } };
});
vi.mock("./gateway-state-owner.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./gateway-state-owner.js")>();
  return { ...actual, captureStateDatabaseAccess: vi.fn(actual.captureStateDatabaseAccess) };
});
const { default: fsSync, chmodSync: nativeChmodSync } = await vi.importActual<
  typeof import("node:fs") & { default: typeof import("node:fs") }
>("node:fs");

const roots = useAutoCleanupTempDirTracker(afterEach);
const acquire = (options: Parameters<typeof acquireGatewayLock>[0]) =>
  acquireGatewayLock({ allowInTests: true, timeoutMs: 0, ...options });

beforeEach(() => {
  vi.mocked(chmodSync).mockImplementation(nativeChmodSync);
});
afterEach(() => vi.restoreAllMocks());

it("releases maintenance ownership when custody signal lookup fails", async () => {
  const { captureStateDatabaseAccess } = await import("./gateway-state-owner.js");
  const stateDir = roots.make("signal-lookup");
  const options = { env: { OPENCLAW_STATE_DIR: stateDir }, role: "sqlite-maintenance" as const };
  const error = new Error("fixture signal lookup failed");
  vi.mocked(captureStateDatabaseAccess).mockRejectedValueOnce(error);
  await expect(acquire(options)).rejects.toBeDefined();
  const next = await acquire(options);
  try {
    expect(next).not.toBeNull();
    next?.assertCurrent();
  } finally {
    await next?.release();
  }
});

it.skipIf(process.platform === "win32")(
  "acquires a writable database on a filesystem that rejects chmod",
  async () => {
    const stateDir = roots.make("chmod-unsupported");
    const databasePath = path.join(stateDir, "state", "openclaw.sqlite");
    const options = {
      env: { OPENCLAW_STATE_DIR: stateDir },
      listenerMode: "supervised" as const,
      supervisor: { kind: "systemd" as const, name: null },
      port: 12345,
    };
    await (await acquire(options))?.release();
    await fs.chmod(databasePath, 0o666);
    vi.mocked(chmodSync).mockImplementation((pathname, mode) => {
      if (String(pathname).startsWith(path.dirname(databasePath))) {
        throw Object.assign(new Error("filesystem does not support chmod"), { code: "EPERM" });
      }
      nativeChmodSync(pathname, mode);
    });
    const lock = await acquire(options);
    try {
      expect(lock).not.toBeNull();
      expect((await fs.stat(databasePath)).mode & 0o777).toBe(0o666);
    } finally {
      await lock?.release();
    }
  },
);

it("closes handle and preserves an unowned lock file when writeFile fails after open succeeds", async () => {
  const stateDir = roots.make("gateway-write-failure");
  const env = { OPENCLAW_STATE_DIR: stateDir };
  const lockDir = path.join(stateDir, "__locks");
  await fs.mkdir(lockDir, { recursive: true });
  const lockPath = path.join(lockDir, "gateway.state.lock");

  const writeError = Object.assign(new Error("disk full"), { code: "ENOSPC" });
  const open = fsSync.openSync.bind(fsSync);
  const write = fsSync.writeFileSync.bind(fsSync);
  const close = fsSync.closeSync.bind(fsSync);
  const descriptors = { opened: 0, closed: 0 };
  const activeDescriptors = new Map<number, string>();
  let foreignIdentity: BigIntStats | undefined;
  vi.spyOn(fsSync, "openSync").mockImplementation((pathname, flags, mode) => {
    const fd = open(pathname, flags, mode);
    if (
      path.dirname(String(pathname)) === lockDir &&
      typeof flags === "number" &&
      flags & fsSync.constants.O_EXCL
    ) {
      descriptors.opened += 1;
      activeDescriptors.set(fd, String(pathname));
    }
    return fd;
  });
  vi.spyOn(fsSync, "closeSync").mockImplementation((fd) => {
    close(fd);
    if (activeDescriptors.delete(fd)) {
      descriptors.closed += 1;
    }
  });
  vi.spyOn(fsSync, "writeFileSync").mockImplementation((file, data, options) => {
    if (typeof file === "number" && activeDescriptors.has(file)) {
      fsSync.renameSync(activeDescriptors.get(file)!, `${lockPath}.opened`);
      write(lockPath, "partial", "utf8");
      foreignIdentity = fsSync.lstatSync(lockPath, { bigint: true });
      throw writeError;
    }
    write(file, data, options);
  });

  const failure = await acquire({ env, lockDir }).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(GatewayLockError);
  expect(failure).toMatchObject({ cause: writeError, databasePath: undefined });

  expect(descriptors).toEqual({ opened: 1, closed: 1 });
  expect(foreignIdentity).toBeDefined();
  await expect(fs.lstat(lockPath, { bigint: true })).resolves.toMatchObject({
    dev: foreignIdentity?.dev,
    ino: foreignIdentity?.ino,
  });
  await expect(fs.readFile(lockPath, "utf8")).resolves.toBe("partial");
});
