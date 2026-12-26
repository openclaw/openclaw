import { AsyncLocalStorage } from "node:async_hooks";
import fs, { type BigIntStats } from "node:fs";
import path from "node:path";
import {
  createRetainedOperation,
  mapRetainedOperation,
  type RetainedOperation,
} from "@openclaw/worker-runtime/lifecycle";
import { getChildLogger } from "../logging/logger.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { captureSqlitePrivateSnapshotFamily } from "./sqlite-private-snapshot-fork.js";
import type {
  PreparedSqliteReadOnlyLocation,
  RetainedPreparedSqliteReadOnlyLocation,
  RetainedSqliteSnapshotPreparation,
  SqlitePrivateSnapshotFamily,
} from "./sqlite-readonly-location.types.js";
import { assertDatabaseFileIdentity, type DatabaseFileIdentity } from "./sqlite-worker-identity.js";

const COARSE_CLOCK_QUIESCENT_MS = 2_000;
const FINE_CLOCK_QUIESCENT_MS = 50;

export type SqliteSnapshotSource = { fingerprint: string; main: BigIntStats };
type SqliteSnapshotLease = PreparedSqliteReadOnlyLocation & RetainedPreparedSqliteReadOnlyLocation;
type SqliteSnapshotLeaseBase = Pick<
  PreparedSqliteReadOnlyLocation,
  "location" | "cleanupRoot" | "privateFamily"
>;
type ReusableImage = SqliteSnapshotSource & {
  logicalOnly: boolean;
  location: string;
  cleanupRoot?: string;
  privateFamily?: SqlitePrivateSnapshotFamily;
  leases: number;
  retired: boolean;
  retire: () => unknown;
};

const images = resolveGlobalSingleton(
  Symbol.for("openclaw.sqliteReusableSnapshots"),
  () => new Map<string, ReusableImage>(),
);
const scopes = resolveGlobalSingleton(Symbol.for("openclaw.sqliteReusableSnapshotScopes"), () => ({
  depth: 0,
  retiring: new Set<Promise<unknown>>(),
}));

export type LentSqliteSnapshot = SqliteSnapshotLeaseBase & { path: string; fingerprint: string };
const lentImages = resolveGlobalSingleton(
  Symbol.for("openclaw.sqliteLentSnapshots"),
  () => new AsyncLocalStorage<LentSqliteSnapshot>(),
);

export async function withSqliteSnapshotReuse<T>(operation: () => Promise<T>): Promise<T> {
  scopes.depth += 1;
  try {
    return await operation();
  } finally {
    scopes.depth -= 1;
    if (scopes.depth === 0) {
      for (const [key, image] of images) {
        retire(key, image);
      }
      await Promise.allSettled(scopes.retiring);
    }
  }
}

export function isSqliteSnapshotReuseActive(): boolean {
  return scopes.depth > 0;
}

function completed<T>(value: T): RetainedOperation<T> {
  const retained = createRetainedOperation<T>(() => {});
  retained.resolve(value);
  return retained.operation;
}

function readSource(
  canonicalPath: string,
): (SqliteSnapshotSource & { newestMs: number; quiescentMs: number }) | undefined {
  try {
    const main = fs.statSync(canonicalPath, { bigint: true, throwIfNoEntry: false });
    if (!main?.isFile() || fs.statSync(`${canonicalPath}-journal`, { throwIfNoEntry: false })) {
      return undefined;
    }
    const wal = fs.statSync(`${canonicalPath}-wal`, { bigint: true, throwIfNoEntry: false });
    const frames = wal && wal.size > 0n ? wal : undefined;
    return {
      fingerprint: [
        `${main.dev}:${main.ino}:${main.size}:${main.mtimeNs}:${main.ctimeNs}`,
        frames ? `${frames.dev}:${frames.ino}:${frames.size}:${frames.mtimeNs}` : "none",
      ].join("|"),
      main,
      newestMs: Math.max(Number(main.mtimeMs), Number(frames?.mtimeMs ?? 0)),
      quiescentMs: [main, frames].some((stat) => stat && stat.mtimeNs % 1_000_000_000n === 0n)
        ? COARSE_CLOCK_QUIESCENT_MS
        : FINE_CLOCK_QUIESCENT_MS,
    };
  } catch {
    return undefined;
  }
}

function canonicalKey(pathname: string): string | undefined {
  try {
    return fs.realpathSync.native(pathname);
  } catch {
    return undefined;
  }
}

function retire(key: string, image: ReusableImage): void {
  if (images.get(key) === image) {
    images.delete(key);
  }
  image.retired = true;
  if (image.leases === 0) {
    settleRetirement(image.retire);
  }
}

function settleRetirement(retireImage: () => unknown): void {
  const retiring = new Promise((resolve) => {
    resolve(retireImage());
  })
    .catch(reportRetirementFailure)
    .finally(() => scopes.retiring.delete(retiring));
  scopes.retiring.add(retiring);
}

function reportRetirementFailure(error: unknown): void {
  getChildLogger({ subsystem: "infra/sqlite-snapshot" }).warn(
    { error: String(error) },
    "Retiring a reusable SQLite snapshot failed.",
  );
}

function lend(key: string, image: ReusableImage): SqliteSnapshotLease {
  image.leases += 1;
  let released = false;
  const release = () => {
    if (released) {
      return true;
    }
    released = true;
    image.leases -= 1;
    if (image.leases === 0 && image.retired) {
      retire(key, image);
    }
    return true;
  };
  return {
    location: image.location,
    cleanupRoot: image.cleanupRoot,
    privateFamily: image.privateFamily,
    cleanup: release,
    cleanupAsync: async () => release(),
    startCleanup: () => completed(release()),
  };
}

export function leaseReusableSqliteSnapshot(
  pathname: string,
  expectedIdentity?: DatabaseFileIdentity,
  options: { logicalReader?: true } = {},
): SqliteSnapshotLease | undefined {
  const key = canonicalKey(pathname);
  const image = key ? images.get(key) : undefined;
  if (!key || !image) {
    const lent = lentImages.getStore();
    return key &&
      lent?.path === key &&
      !expectedIdentity &&
      readSource(key)?.fingerprint === lent.fingerprint &&
      fs.existsSync(lent.location)
      ? {
          location: lent.location,
          cleanupRoot: lent.cleanupRoot,
          privateFamily: lent.privateFamily,
          cleanup: () => true,
          cleanupAsync: async () => true,
          startCleanup: () => completed(true),
        }
      : undefined;
  }
  if (readSource(key)?.fingerprint !== image.fingerprint || !fs.existsSync(image.location)) {
    retire(key, image);
    return undefined;
  }
  if (image.logicalOnly && !options.logicalReader) {
    return undefined;
  }
  if (expectedIdentity) {
    try {
      assertDatabaseFileIdentity(image.main, expectedIdentity);
    } catch {
      return undefined;
    }
  }
  return lend(key, image);
}

export function lendReusableSqliteSnapshot(
  pathname: string,
): { image: LentSqliteSnapshot; release: () => boolean } | undefined {
  const lease = leaseReusableSqliteSnapshot(pathname);
  if (!lease) {
    return undefined;
  }
  const key = canonicalKey(pathname);
  const image = key ? images.get(key) : undefined;
  if (!key || !image || image.location !== lease.location) {
    lease.cleanup();
    return undefined;
  }
  const { location, cleanupRoot, privateFamily, fingerprint } = image;
  return {
    image: { path: key, location, cleanupRoot, privateFamily, fingerprint },
    release: lease.cleanup,
  };
}

export function withLentSqliteSnapshot<T>(
  image: LentSqliteSnapshot | undefined,
  operation: () => T,
): T {
  return image ? lentImages.run(image, operation) : operation();
}

export function captureReusableSqliteSource(pathname: string): SqliteSnapshotSource | undefined {
  const key = scopes.depth > 0 ? canonicalKey(pathname) : undefined;
  const source = key ? readSource(key) : undefined;
  return source && Date.now() - source.newestMs >= source.quiescentMs ? source : undefined;
}

export function captureFamily(
  prepared: Pick<PreparedSqliteReadOnlyLocation, "location" | "cleanupRoot">,
) {
  try {
    return captureSqlitePrivateSnapshotFamily(
      prepared.location,
      prepared.cleanupRoot ?? path.dirname(prepared.location),
    );
  } catch {
    return undefined;
  }
}

const capturedSources = resolveGlobalSingleton(
  Symbol.for("openclaw.sqliteReusableSnapshotSources"),
  () => new Map<string, SqliteSnapshotSource>(),
);

export function bindReusableSqliteSource(
  location: string,
  source: SqliteSnapshotSource | undefined,
): void {
  if (source) {
    capturedSources.set(location, source);
  }
}

export function publishBoundReusableSqliteSnapshot<T extends SqliteSnapshotLeaseBase>(
  pathname: string,
  prepared: T,
  retireImage: () => unknown,
): T | SqliteSnapshotLease {
  const key = canonicalKey(pathname) ?? path.resolve(pathname);
  const existing = images.get(key);
  const source =
    capturedSources.get(prepared.location) ??
    (existing?.location === prepared.location ? existing : undefined);
  capturedSources.delete(prepared.location);
  return source ? publishReusableSqliteSnapshot(pathname, source, prepared, retireImage) : prepared;
}

export function publishReusableSqliteSnapshot(
  pathname: string,
  source: SqliteSnapshotSource,
  prepared: SqliteSnapshotLeaseBase,
  retireImage: () => unknown,
  options: { logicalOnly?: true } = {},
): SqliteSnapshotLease {
  const key = canonicalKey(pathname) ?? path.resolve(pathname);
  const existing = images.get(key);
  if (existing?.location === prepared.location && existing.fingerprint === source.fingerprint) {
    settleRetirement(retireImage);
    return lend(key, existing);
  }
  if (existing) {
    retire(key, existing);
  }
  const image: ReusableImage = {
    ...source,
    logicalOnly: options.logicalOnly === true,
    location: prepared.location,
    cleanupRoot: prepared.cleanupRoot,
    privateFamily: prepared.privateFamily ?? captureFamily(prepared),
    leases: 0,
    retired: false,
    retire: retireImage,
  };
  images.set(key, image);
  return lend(key, image);
}

export function createLeasedSqliteSnapshotPreparation(
  lease: SqliteSnapshotLease,
): RetainedSqliteSnapshotPreparation {
  return {
    ...completed<RetainedPreparedSqliteReadOnlyLocation>(lease),
    startClose: () => mapRetainedOperation(lease.startCleanup(), () => undefined),
  };
}
