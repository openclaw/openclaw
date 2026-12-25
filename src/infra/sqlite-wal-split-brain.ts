import fs, { type BigIntStats } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { BroadcastChannel, getEnvironmentData, setEnvironmentData } from "node:worker_threads";
import { hasErrnoCode, isErrno } from "./errno.js";

const PROC_SELF_FD_PATH = "/proc/self/fd";
const REPLACED_DATABASE_STOP_CHANNEL = "openclaw.sqlite-replaced-database-stop";
const gatewayListening = shareGatewayListeningFlag();
const SQLITE_WAL_SPLIT_BRAIN_FATAL_MESSAGE =
  "SQLite WAL sidecar identity mismatch; terminating without SQLite cleanup";

export type SqliteWalSplitBrainEvent = {
  event: "sqlite_wal_sidecar_identity_mismatch";
  databasePath: string;
  descriptorDevice: string;
  descriptorInode: string;
  sidecarPath: string;
  targetDevice?: string;
  targetInode?: string;
};

// Only a denial on the descriptor directory itself establishes restricted procfs.
// A descriptor or sidecar can become readable again before the next checkpoint.
export function isSqliteWalProcfsRestricted(error: unknown): boolean {
  return (
    isErrno(error) &&
    error.path === PROC_SELF_FD_PATH &&
    (error.code === "EACCES" || error.code === "EPERM")
  );
}

async function readUnlessMissing<T>(
  read: () => Promise<T>,
  allowClosedDescriptor = false,
): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    if ((allowClosedDescriptor && hasErrnoCode(error, "EBADF")) || hasErrnoCode(error, "ENOENT")) {
      return undefined;
    }
    throw error;
  }
}

function isSqliteWalSidecarSplitBrain(
  descriptor: BigIntStats,
  target: BigIntStats | undefined,
): boolean {
  return descriptor.nlink === 0n || !sameFile(descriptor, target);
}

function walSidecars(databasePath: string): string[] {
  return [`${databasePath}-wal`, `${databasePath}-shm`];
}

function sidecarForLink(paths: string[], link: string | undefined): string | undefined {
  return paths.find((file) => link === file || link === `${file} (deleted)`);
}

export function sameFile(descriptor: BigIntStats, current: BigIntStats | undefined): boolean {
  return current !== undefined && descriptor.dev === current.dev && descriptor.ino === current.ino;
}

function mismatchEvent(
  databasePath: string,
  sidecarPath: string,
  descriptor: BigIntStats,
  target: BigIntStats | undefined,
): SqliteWalSplitBrainEvent {
  return {
    event: "sqlite_wal_sidecar_identity_mismatch",
    databasePath,
    descriptorDevice: descriptor.dev.toString(),
    descriptorInode: descriptor.ino.toString(),
    sidecarPath,
    ...(target
      ? {
          targetDevice: target.dev.toString(),
          targetInode: target.ino.toString(),
        }
      : {}),
  };
}

function readSyncUnlessMissing<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    if (!hasErrnoCode(error, "ENOENT")) {
      throw error;
    }
    return undefined;
  }
}

function identity(pathname: string): BigIntStats | undefined {
  return fs.statSync(pathname, { bigint: true, throwIfNoEntry: false });
}

function unavailableTarget(descriptor: BigIntStats, error: unknown): undefined {
  // A zero link count already proves the unlink. Keep target metadata when
  // readable, but do not lose that evidence if the parent is inaccessible.
  if (descriptor.nlink === 0n || hasErrnoCode(error, "ENOENT")) {
    return undefined;
  }
  throw error;
}

export function detectSqliteWalSplitBrainSync(
  databasePath: string,
): SqliteWalSplitBrainEvent | undefined {
  // Synchronous checkpoints and native close cannot yield. Re-read the live
  // descriptors even when both pathnames have their previously observed inodes.
  const paths = walSidecars(databasePath);
  const descriptors = readSyncUnlessMissing(() => fs.readdirSync(PROC_SELF_FD_PATH));
  // An unrelated unreadable descriptor must not hide a later mismatch. Report
  // the first failure only when no descriptor provided conclusive evidence.
  let failure: { error: unknown } | undefined;
  for (const name of descriptors ?? []) {
    try {
      const fd = path.join(PROC_SELF_FD_PATH, name);
      const readLink = () => readSyncUnlessMissing(() => fs.readlinkSync(fd));
      const link = readLink();
      const sidecar = sidecarForLink(paths, link);
      if (!sidecar) {
        continue;
      }
      const descriptor = identity(fd);
      if (!descriptor || readLink() !== link) {
        continue;
      }
      let target: BigIntStats | undefined;
      try {
        target = identity(sidecar);
      } catch (error) {
        target = unavailableTarget(descriptor, error);
      }
      if (
        isSqliteWalSidecarSplitBrain(descriptor, target) &&
        sameFile(descriptor, identity(fd)) &&
        readLink() === link
      ) {
        return mismatchEvent(databasePath, sidecar, descriptor, target);
      }
    } catch (error) {
      failure ??= { error };
    }
  }
  if (failure) {
    throw failure.error;
  }
  return undefined;
}

export async function detectSqliteWalSplitBrain(
  databasePath: string,
): Promise<SqliteWalSplitBrainEvent | undefined> {
  const descriptors = await fs.promises.readdir(PROC_SELF_FD_PATH);
  const sidecarPaths = walSidecars(databasePath);
  let failure: { error: unknown } | undefined;
  for (const descriptorName of descriptors) {
    try {
      const descriptorPath = path.join(PROC_SELF_FD_PATH, descriptorName);
      const linkedPath = await readUnlessMissing(() => fs.promises.readlink(descriptorPath));
      if (linkedPath === undefined) {
        continue;
      }
      const sidecarPath = sidecarForLink(sidecarPaths, linkedPath);
      if (!sidecarPath) {
        continue;
      }
      const descriptor = await readUnlessMissing(
        () => promisify(fs.fstat)(Number(descriptorName), { bigint: true }),
        true,
      );
      if (
        descriptor === undefined ||
        (await readUnlessMissing(() => fs.promises.readlink(descriptorPath))) !== linkedPath
      ) {
        continue;
      }
      const target = await fs.promises
        .stat(sidecarPath, { bigint: true })
        .catch((error: unknown) => unavailableTarget(descriptor, error));
      if (!isSqliteWalSidecarSplitBrain(descriptor, target)) {
        continue;
      }
      const current = await readUnlessMissing(
        () => promisify(fs.fstat)(Number(descriptorName), { bigint: true }),
        true,
      );
      if (
        !sameFile(descriptor, current) ||
        (await readUnlessMissing(() => fs.promises.readlink(descriptorPath))) !== linkedPath
      ) {
        continue;
      }
      return mismatchEvent(databasePath, sidecarPath, descriptor, target);
    } catch (error) {
      failure ??= { error };
    }
  }
  if (failure) {
    throw failure.error;
  }
  return undefined;
}

export function terminateForSqliteWalSplitBrain(
  splitBrain: SqliteWalSplitBrainEvent,
  databaseLabel: string | undefined,
): never {
  try {
    fs.writeSync(
      2,
      `${JSON.stringify({
        level: "fatal",
        subsystem: "infra/sqlite-wal",
        message: SQLITE_WAL_SPLIT_BRAIN_FATAL_MESSAGE,
        ...splitBrain,
        databaseLabel,
        pid: process.pid,
      })}\n`,
    );
  } catch {}
  try {
    process.kill(process.pid, "SIGKILL");
  } finally {
    process.abort();
  }
}

// Worker threads inherit the buffer, so every thread sees whether a Gateway listens.
function shareGatewayListeningFlag(): Int32Array {
  const inherited: unknown = getEnvironmentData(REPLACED_DATABASE_STOP_CHANNEL);
  if (inherited instanceof SharedArrayBuffer) {
    return new Int32Array(inherited);
  }
  const buffer = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
  setEnvironmentData(REPLACED_DATABASE_STOP_CHANNEL, buffer);
  return new Int32Array(buffer);
}

export function gatewayStopsForReplacedSqliteDatabase(): boolean {
  return Atomics.load(gatewayListening, 0) === 1;
}

// The Gateway takes this request instead of a signal: its SIGTERM handler can
// commit a restart handoff that belongs to an external controller.
export function stopForReplacedSqliteDatabase(): void {
  const channel = new BroadcastChannel(REPLACED_DATABASE_STOP_CHANNEL);
  // oxlint-disable-next-line unicorn/require-post-message-target-origin
  channel.postMessage(undefined);
  channel.close();
}

export function onReplacedSqliteDatabaseStop(listener: () => void): () => void {
  const channel = new BroadcastChannel(REPLACED_DATABASE_STOP_CHANNEL);
  channel.addEventListener("message", listener);
  channel.unref();
  Atomics.store(gatewayListening, 0, 1);
  return () => {
    Atomics.store(gatewayListening, 0, 0);
    channel.close();
  };
}
