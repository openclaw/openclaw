import fs, {
  lstatSync,
  readdirSync,
  realpathSync,
  statSync,
  type BigIntStats,
  type Stats,
} from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { hasErrnoCode } from "./errno.js";
import { normalizeWindowsPathPreservingCase } from "./path-guards.js";

const NON_REGULAR_DATABASE_PATH_MESSAGE =
  "SQLite worker database path must identify a regular file";

function describeEntryKind(entry: Stats | BigIntStats): string {
  if (entry.isDirectory()) {
    return "directory";
  }
  if (entry.isFIFO()) {
    return "FIFO";
  }
  if (entry.isSocket()) {
    return "socket";
  }
  if (entry.isCharacterDevice()) {
    return "character device";
  }
  if (entry.isBlockDevice()) {
    return "block device";
  }
  return entry.isFile() ? "regular file" : "unknown entry";
}

function describeDatabasePathEntrySync(databasePath: string): string {
  try {
    const entry = lstatSync(databasePath);
    if (!entry.isSymbolicLink()) {
      return describeEntryKind(entry);
    }
    try {
      return `symbolic link to ${describeEntryKind(statSync(databasePath))}`;
    } catch {
      return "symbolic link to an unreadable target";
    }
  } catch {
    return "an entry that is no longer readable";
  }
}

function formatNonRegularDatabasePathError(databasePath: string, entry: string): Error {
  return new Error(`${NON_REGULAR_DATABASE_PATH_MESSAGE}: ${databasePath} (found ${entry})`);
}

/** Inspect rejected paths asynchronously, even when following a symbolic link. */
export async function createNonRegularDatabasePathError(databasePath: string): Promise<Error> {
  const entry = await lstat(databasePath).catch(() => undefined);
  if (!entry) {
    return formatNonRegularDatabasePathError(databasePath, "an entry that is no longer readable");
  }
  if (!entry.isSymbolicLink()) {
    return formatNonRegularDatabasePathError(databasePath, describeEntryKind(entry));
  }
  const target = await stat(databasePath).catch(() => undefined);
  return formatNonRegularDatabasePathError(
    databasePath,
    target
      ? `symbolic link to ${describeEntryKind(target)}`
      : "symbolic link to an unreadable target",
  );
}

export type DatabaseFileIdentity = Readonly<{
  key: string;
  birthtime?: string;
}>;
export type DatabasePathIdentity = DatabaseFileIdentity & Readonly<{ canonicalPath: string }>;

// The physical host policy stays fixed across every admission in this process.
const useDatabaseBirthtime = process.platform !== "linux" && process.platform !== "android";

export function databaseFileIdentityKey(file: Pick<BigIntStats, "dev" | "ino">): string {
  return `${file.dev}:${file.ino}`;
}

export function readDatabaseIdentityBirthtime(file: Pick<BigIntStats, "birthtimeNs">): string {
  // Node does not expose STATX_BTIME availability on Linux or Android (Termux) and can
  // substitute ctime. Keep the unknown creation-time value stable across ordinary database writes.
  return useDatabaseBirthtime ? file.birthtimeNs.toString() : "0";
}

export function readSqliteDatabaseAdmissionIdentity(file: BigIntStats): string {
  return `${databaseFileIdentityKey(file)}:${readDatabaseIdentityBirthtime(file)}`;
}

/** Native SQLite namespaces are filesystem locators, not distinct database owners. */
export function normalizeDatabasePath(location: string): string {
  const normalized =
    process.platform === "win32" ? normalizeWindowsPathPreservingCase(location) : location;
  // Preserve other path dialects and device namespaces that do not normalize to a drive or UNC.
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
    throw formatNonRegularDatabasePathError(canonicalPath, describeEntryKind(file));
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

/** In-process owner key only; never rewrite a configured or persisted database locator. */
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

/** Inspect a native-owner path without replacing its diagnostic for a non-file target. */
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

/** Capture identity before yielding; worker admission requires a regular file or absent path. */
export function readDatabasePathIdentitySync(databasePath: string): DatabasePathIdentity {
  const identity = inspectDatabasePathIdentitySync(databasePath);
  if (!identity) {
    const resolvedPath = path.resolve(databasePath);
    throw formatNonRegularDatabasePathError(
      resolvedPath,
      describeDatabasePathEntrySync(resolvedPath),
    );
  }
  return identity;
}

/** Inspect retained aliases only while binding a newly observed database path. */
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
    throw await createNonRegularDatabasePathError(path.resolve(databasePath));
  }
  return identity;
}

/** Async counterpart of native-owner inspection; the eventual opener owns non-file diagnostics. */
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
  // Resolve the existing ancestor before a first open so directory aliases share admission.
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

/** Revalidate the captured file, or keep an observed absence from adopting a replacement. */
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

/** Async admission preserves the same existing-file and observed-absence checks. */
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
  /** Shared across generations, including snapshots sent before a second fd was adopted. */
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

/** The lifecycle owner calls this after joining native users and submitted opens. */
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
  // A failed close may already have freed the fd. Leave the pair claimed on uncertainty.
  for (const fd of descriptors) {
    fs.closeSync(fd);
  }
  Atomics.store(racingDescriptor, 0, CLOSED_DESCRIPTOR);
  return true;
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
