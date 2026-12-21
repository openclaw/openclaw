import fs, { readdirSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { hasErrnoCode } from "./errno.js";
import { normalizeWindowsPathPreservingCase } from "./path-guards.js";

export type DatabaseFileIdentity = Readonly<{
  key: string;
  birthtime?: string;
}>;
export type DatabasePathIdentity = DatabaseFileIdentity & Readonly<{ canonicalPath: string }>;

const useDatabaseBirthtime = process.platform !== "linux" && process.platform !== "android";

export function databaseFileIdentityKey(file: Pick<BigIntStats, "dev" | "ino">): string {
  return `${file.dev}:${file.ino}`;
}

export function readDatabaseIdentityBirthtime(file: Pick<BigIntStats, "birthtimeNs">): string {
  return useDatabaseBirthtime ? file.birthtimeNs.toString() : "0";
}

export function readSqliteDatabaseAdmissionIdentity(file: BigIntStats): string {
  return `${databaseFileIdentityKey(file)}:${readDatabaseIdentityBirthtime(file)}`;
}

export function normalizeDatabasePath(location: string): string {
  const normalized =
    process.platform === "win32" ? normalizeWindowsPathPreservingCase(location) : location;
  return process.platform === "win32" && !/^(?:[a-z]:[\\/]|[\\/]{2})/iu.test(normalized)
    ? location
    : normalized;
}

export function readDatabaseFileIdentity(value: unknown): DatabaseFileIdentity {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !("key" in value) ||
    typeof value.key !== "string" ||
    !/^file:(?:0|[1-9]\d{0,19}):(?:0|[1-9]\d{0,19})$/.test(value.key) ||
    ("birthtime" in value &&
      value.birthtime !== undefined &&
      (typeof value.birthtime !== "string" || !/^-?(?:0|[1-9]\d{0,29})$/.test(value.birthtime)))
  ) {
    throw new Error("SQLite snapshot requires a captured physical file identity");
  }
  return {
    key: value.key,
    ...("birthtime" in value && typeof value.birthtime === "string"
      ? { birthtime: value.birthtime }
      : {}),
  };
}

export function assertDatabaseFileIdentity(
  file: BigIntStats,
  expected: DatabaseFileIdentity,
): void {
  if (
    !file.isFile() ||
    `file:${databaseFileIdentityKey(file)}` !== expected.key ||
    (expected.birthtime !== undefined && readDatabaseIdentityBirthtime(file) !== expected.birthtime)
  ) {
    throw new Error("SQLite database file identity changed before existing-only open");
  }
}

function existingIdentity(
  file: BigIntStats,
  canonicalFile: BigIntStats,
  canonicalPath: string,
): DatabasePathIdentity {
  if (!file.isFile()) {
    throw new Error("SQLite worker database path must identify a regular file");
  }
  if (
    file.dev !== canonicalFile.dev ||
    file.ino !== canonicalFile.ino ||
    readDatabaseIdentityBirthtime(file) !== readDatabaseIdentityBirthtime(canonicalFile)
  ) {
    throw new Error("SQLite database pathname changed during admission");
  }
  return {
    key: `file:${databaseFileIdentityKey(file)}`,
    canonicalPath: normalizeDatabasePath(canonicalPath),
    birthtime: readDatabaseIdentityBirthtime(file),
  };
}

function missingAncestorParent(ancestor: string, missing: string[], error: unknown): string {
  if (!hasErrnoCode(error, "ENOENT")) {
    throw error;
  }
  missing.unshift(path.basename(ancestor));
  const parent = path.dirname(ancestor);
  if (parent === ancestor) {
    throw error;
  }
  return parent;
}

export function resolveDatabasePathKey(databasePath: string): string {
  let ancestor = path.resolve(databasePath);
  const missing: string[] = [];
  while (true) {
    try {
      return normalizeDatabasePath(path.join(realpathSync.native(ancestor), ...missing));
    } catch (error) {
      ancestor = missingAncestorParent(ancestor, missing, error);
    }
  }
}

export function inspectDatabasePathIdentitySync(
  databasePath: string,
): DatabasePathIdentity | undefined {
  const resolvedPath = path.resolve(databasePath);
  let file: BigIntStats | undefined;
  try {
    file = statSync(resolvedPath, { bigint: true });
  } catch (error) {
    if (!hasErrnoCode(error, "ENOENT")) {
      throw error;
    }
  }
  if (file) {
    if (!file.isFile()) {
      return undefined;
    }
    const canonicalPath = resolveDatabasePathKey(resolvedPath);
    return existingIdentity(file, statSync(canonicalPath, { bigint: true }), canonicalPath);
  }
  const canonicalPath = resolveDatabasePathKey(resolvedPath);
  return { key: `path:${canonicalPath}`, canonicalPath };
}

export function readDatabasePathIdentitySync(databasePath: string): DatabasePathIdentity {
  const identity = inspectDatabasePathIdentitySync(databasePath);
  if (!identity) {
    throw new Error("SQLite worker database path must identify a regular file");
  }
  return identity;
}

export function findChangedDatabasePaths(
  paths: Iterable<string>,
  observed: DatabasePathIdentity,
): string[] {
  return [...paths].filter(
    (pathname) => inspectDatabasePathIdentitySync(pathname)?.key !== observed.key,
  );
}

export async function readDatabasePathIdentity(
  databasePath: string,
): Promise<DatabasePathIdentity> {
  const identity = await inspectDatabasePathIdentity(databasePath);
  if (!identity) {
    throw new Error("SQLite worker database path must identify a regular file");
  }
  return identity;
}

export async function inspectDatabasePathIdentity(
  databasePath: string,
): Promise<DatabasePathIdentity | undefined> {
  const file = await stat(databasePath, { bigint: true }).catch((error: unknown) => {
    if (hasErrnoCode(error, "ENOENT")) {
      return undefined;
    }
    throw error;
  });
  if (file) {
    if (!file.isFile()) {
      return undefined;
    }
    try {
      const canonicalPath = await realpath(databasePath);
      const canonicalFile = await stat(canonicalPath, { bigint: true });
      return existingIdentity(file, canonicalFile, canonicalPath);
    } catch (error) {
      if (hasErrnoCode(error, "ENOENT")) {
        throw new Error("SQLite database pathname changed during admission", { cause: error });
      }
      throw error;
    }
  }
  const canonicalPath = await resolveDatabasePathKeyAsync(databasePath);
  return { key: `path:${canonicalPath}`, canonicalPath };
}

export async function resolveDatabasePathKeyAsync(databasePath: string): Promise<string> {
  const missing: string[] = [];
  let ancestor = path.resolve(databasePath);
  while (true) {
    try {
      return normalizeDatabasePath(path.join(await realpath(ancestor), ...missing));
    } catch (error) {
      ancestor = missingAncestorParent(ancestor, missing, error);
    }
  }
}

export function assertDatabasePathIdentity(
  databasePath: string,
  expected: DatabasePathIdentity,
): void {
  if (expected.key.startsWith("file:")) {
    assertExistingDatabaseIdentity(databasePath, expected.key, expected.birthtime);
  } else if (readDatabasePathIdentitySync(databasePath).key !== expected.key) {
    throw new Error(`SQLite database path identity changed: ${databasePath}`);
  }
}

export async function assertDatabasePathIdentityAsync(
  databasePath: string,
  expected: DatabasePathIdentity,
): Promise<void> {
  if (expected.key.startsWith("file:")) {
    assertDatabaseFileIdentity(await stat(databasePath, { bigint: true }), expected);
  } else if ((await readDatabasePathIdentity(databasePath)).key !== expected.key) {
    throw new Error(`SQLite database path identity changed: ${databasePath}`);
  }
}

export function assertExistingDatabaseIdentity(
  databasePath: string,
  expected: string,
  expectedBirthtime?: string,
): void {
  assertDatabaseFileIdentity(statSync(databasePath, { bigint: true }), {
    key: expected,
    birthtime: expectedBirthtime,
  });
}

export const EMPTY_DESCRIPTOR = -1;
const CLOSING_DESCRIPTOR = -2;
export const CLOSED_DESCRIPTOR = -3;

export type SqliteAdmissionDescriptors = {
  descriptor: number;
  racingDescriptor: Int32Array<SharedArrayBuffer>;
};

export function createSqliteAdmissionDescriptors(descriptor: number): SqliteAdmissionDescriptors {
  const racingDescriptor = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  racingDescriptor[0] = EMPTY_DESCRIPTOR;
  return { descriptor, racingDescriptor };
}

export function readRacingDescriptor(owner: SqliteAdmissionDescriptors): number {
  const fd = Atomics.load(owner.racingDescriptor, 0);
  if (fd === CLOSING_DESCRIPTOR) {
    throw new Error("SQLite descriptor retirement is pending or uncertain");
  }
  return fd;
}

export function closeSqliteAdmissionDescriptors(
  owner: SqliteAdmissionDescriptors,
  identity: string,
  options: { requireSoleDescriptor?: boolean },
): boolean {
  const { descriptor, racingDescriptor } = owner;
  let racing: number;
  do {
    racing = readRacingDescriptor(owner);
    if (racing === CLOSED_DESCRIPTOR) {
      return true;
    }
  } while (Atomics.compareExchange(racingDescriptor, 0, racing, CLOSING_DESCRIPTOR) !== racing);

  const descriptors = racing === EMPTY_DESCRIPTOR ? [descriptor] : [descriptor, racing];
  const file = fs.fstatSync(descriptor, { bigint: true });
  for (const fd of descriptors) {
    const opened = fd === descriptor ? file : fs.fstatSync(fd, { bigint: true });
    const observed = readSqliteDatabaseAdmissionIdentity(opened);
    if (observed !== identity) {
      throw new Error(`SQLite descriptor ${fd} belongs to file ${observed}, expected ${identity}`);
    }
  }
  if (
    file.nlink > 1n ||
    (options.requireSoleDescriptor && !ownsAllDatabaseFileDescriptors(descriptors, file))
  ) {
    Atomics.store(racingDescriptor, 0, racing);
    return false;
  }
  for (const fd of descriptors) {
    fs.closeSync(fd);
  }
  Atomics.store(racingDescriptor, 0, CLOSED_DESCRIPTOR);
  return true;
}

// Closing any descriptor of a file drops every POSIX lock this process holds on it,
// including SQLite's, so a linked file another descriptor still has open must keep its anchor.
export function isSqliteAdmissionFileSharedInProcess(owner: SqliteAdmissionDescriptors): boolean {
  if (process.platform !== "linux") {
    return false;
  }
  const racing = Atomics.load(owner.racingDescriptor, 0);
  if (racing === CLOSED_DESCRIPTOR || racing === CLOSING_DESCRIPTOR) {
    return false;
  }
  let file: BigIntStats;
  try {
    file = fs.fstatSync(owner.descriptor, { bigint: true });
  } catch {
    return false;
  }
  if (file.nlink === 0n) {
    return false;
  }
  const descriptors = racing === EMPTY_DESCRIPTOR ? [owner.descriptor] : [owner.descriptor, racing];
  return !ownsAllDatabaseFileDescriptors(descriptors, file);
}

function ownsAllDatabaseFileDescriptors(
  ownedDescriptors: readonly number[],
  file: BigIntStats,
): boolean {
  if (process.platform !== "linux") {
    return false;
  }
  try {
    for (const name of readdirSync("/proc/self/fd")) {
      if (!/^\d+$/u.test(name) || ownedDescriptors.includes(Number(name))) {
        continue;
      }
      try {
        const other = fs.fstatSync(Number(name), { bigint: true });
        if (other.dev === file.dev && other.ino === file.ino) {
          return false;
        }
      } catch (error) {
        if (!hasErrnoCode(error, "EBADF")) {
          return false;
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}
