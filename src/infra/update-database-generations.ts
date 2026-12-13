import fs from "node:fs";
import path from "node:path";
import { sha256Hex } from "./crypto-digest.js";
import { ignoreMissingPath } from "./errno.js";
import { hashFileDescriptorSync } from "./file-descriptor.js";
import { openNodeSqliteDatabase, resolveImmutableSqliteFileUri } from "./node-sqlite.js";
import {
  createSqliteFileGenerationReader,
  readStableSqliteFileGeneration,
  parseSqliteFileGeneration,
  sameSqliteFileGeneration,
  serializeSqliteFileGeneration,
  type SqliteFileGeneration,
} from "./sqlite-file-generation.js";
import { runWithSqliteCleanup, SqliteSnapshotCleanupError } from "./sqlite-lifecycle-errors.js";
import { captureSqlitePrivateSnapshotFamily } from "./sqlite-private-snapshot-fork.js";
import { prepareSqliteReadOnlyLocationSyncInProcess } from "./sqlite-readonly-location.js";
import type {
  PreparedSqliteReadOnlyLocation,
  PreparedSqliteSnapshotSource,
  SqlitePrivateSnapshotFamily,
} from "./sqlite-readonly-location.types.js";
import { readSqliteSchemaObjects } from "./sqlite-schema-admission.js";
import {
  assertPublishedFileIdentitySync,
  sameFileStatFingerprint,
} from "./sqlite-snapshot-file.js";
import { truncateSqliteWal } from "./sqlite-wal-checkpoint.js";
import {
  databaseFileIdentityKey,
  readDatabaseIdentityBirthtime,
} from "./sqlite-worker-identity.js";

export type UpdateDatabaseGenerations = Record<string, string | null>;
export type UpdateDatabaseGenerationPair = {
  committed: UpdateDatabaseGenerations;
  physical: UpdateDatabaseGenerations;
  emptyReaderAlternates: Record<string, string>;
  rebuiltIndexAlternates: Record<string, string>;
};
export type UpdateDatabaseWriteReceipt = {
  unchanged: boolean;
  fromGenerations?: UpdateDatabaseGenerations;
  generations: UpdateDatabaseGenerations;
  historicalScans?: import("./update-doctor-scan-receipts.js").UpdateDoctorHistoricalScans;
};

function readCommittedContent(
  pathname: string,
  prepared: PreparedSqliteReadOnlyLocation,
  inspectImage?: (imagePath: string, sourcePath: string) => void,
  retain?: () => boolean,
) {
  const database = openNodeSqliteDatabase(prepared.location);
  runWithSqliteCleanup({ release: () => database.close() }, "Database generation checkpoint", () =>
    truncateSqliteWal(database, prepared.location),
  );
  inspectImage?.(prepared.location, pathname);
  const keep = retain?.();
  const family = keep
    ? captureSqlitePrivateSnapshotFamily(
        prepared.location,
        prepared.cleanupRoot ?? path.dirname(prepared.location),
      )
    : undefined;
  if (keep && !family) {
    throw new Error("Database generation private image cannot be retained");
  }
  const content = prepared.journalFreeContent;
  if (content) {
    assertPublishedFileIdentitySync(prepared.location, content.identity, content);
    return { sha256: content.sha256, family };
  }
  const descriptor = fs.openSync(prepared.location, "r");
  const sha256 = runWithSqliteCleanup(
    { release: () => fs.closeSync(descriptor) },
    "Database generation digest",
    () => hashFileDescriptorSync(descriptor).sha256,
  );
  return { sha256, family };
}

function inspectDrainedSource(
  pathname: string,
  inspectImage: ((imagePath: string, sourcePath: string) => void) | undefined,
) {
  const location = resolveImmutableSqliteFileUri(pathname);
  if (inspectImage) {
    inspectImage(location, pathname);
    return;
  }
  const database = openNodeSqliteDatabase(location, { readOnly: true });
  runWithSqliteCleanup({ release: () => database.close() }, "Database generation admission", () =>
    readSqliteSchemaObjects(database),
  );
}

function readWalIndexHeader(pathname: string): Buffer | null {
  const file = `${pathname}-shm`;
  let descriptor: number;
  try {
    descriptor = fs.openSync(file, "r");
  } catch (error) {
    return ignoreMissingPath(error) ?? null;
  }
  try {
    const before = fs.fstatSync(descriptor, { bigint: true });
    const header = Buffer.alloc(96);
    const first = fs.readSync(descriptor, header, 0, 48, 0);
    const second = fs.readSync(descriptor, header, 48, 48, 48);
    const after = fs.fstatSync(descriptor, { bigint: true });
    const current = fs.lstatSync(file, { bigint: true });
    if (
      !before.isFile() ||
      !current.isFile() ||
      [after, current].some((stat) => before.dev !== stat.dev || before.ino !== stat.ino) ||
      first !== 48 ||
      second !== 48 ||
      !header.subarray(0, 48).equals(header.subarray(48, 96))
    ) {
      throw new Error(`SQLite WAL commit header is unavailable or changing: ${pathname}`);
    }
    return header;
  } finally {
    fs.closeSync(descriptor);
  }
}

function isRebuiltWalIndex(before: Buffer, after: Buffer) {
  return (
    after.readUInt32LE(8) === 0 &&
    after.subarray(0, 8).equals(before.subarray(0, 8)) &&
    after.subarray(12, 40).equals(before.subarray(12, 40))
  );
}

function sameWalCommitPublication(
  before: Buffer | null,
  after: Buffer | null,
  generation: SqliteFileGeneration,
) {
  if (
    before === null
      ? after === null
      : after !== null && (after.equals(before) || isRebuiltWalIndex(before, after))
  ) {
    return true;
  }
  if (generation.journal || (generation.wal?.size ?? 0n) !== 0n) {
    return false;
  }
  return (
    after === null ||
    (before === null && after.readUInt32LE(8) === 0 && after.readBigUInt64LE(24) === 0n)
  );
}

type DatabaseGenerationObservation = {
  generation: string | null;
  physical: string | null;
  emptyReaderAlternate?: string;
  rebuiltIndexAlternate?: string;
  preparedSource?: PreparedSqliteSnapshotSource;
};

export type SqliteDatabaseGenerationReceipt = Readonly<{
  sourcePath: string;
  generation: string;
  physical: string;
}>;

function readGenerationFamily(pathname: string) {
  const entries = ["", "-journal", "-wal"].map((suffix) =>
    fs.lstatSync(`${pathname}${suffix}`, { bigint: true, throwIfNoEntry: false }),
  );
  if (!entries[0] && entries.slice(1).some(Boolean)) {
    throw new Error(`Database is absent but retained journal data exists: ${pathname}`);
  }
  if (entries.some((entry) => entry && !entry.isFile())) {
    throw new Error(`Database generation requires a regular file: ${pathname}`);
  }
  return entries;
}

function verifyGenerationFamily(
  pathname: string,
  before: ReturnType<typeof readGenerationFamily>,
  generation: SqliteFileGeneration,
) {
  const after = readGenerationFamily(pathname);
  const files = [
    generation.database,
    generation.journal,
    generation.wal?.size === 0n ? undefined : generation.wal,
  ];
  if (
    files.some((file, index) =>
      [before[index], after[index]].some((entry) => {
        if (index === 2 && entry?.size === 0n) {
          return file !== undefined;
        }
        return file === undefined
          ? entry !== undefined
          : !entry || !sameFileStatFingerprint(entry, file);
      }),
    )
  ) {
    throw new Error(`SQLite file generation changed while reading: ${pathname}`);
  }
  return after;
}

function serializePhysicalGeneration(generation: SqliteFileGeneration, header: Buffer | null) {
  return sha256Hex(
    JSON.stringify([
      serializeSqliteFileGeneration(
        generation.wal?.size === 0n ? { ...generation, wal: undefined } : generation,
      ),
      header?.toString("hex") ?? null,
    ]),
  );
}

export function readUnchangedUpdateDatabaseGeneration(
  pathname: string,
  receipt: SqliteDatabaseGenerationReceipt,
): string | undefined {
  if (receipt.sourcePath !== pathname) {
    return undefined;
  }
  const entries = readGenerationFamily(pathname);
  if (!entries[0]) {
    return undefined;
  }
  const before = readWalIndexHeader(pathname);
  const current = readStableSqliteFileGeneration(pathname);
  const after = readWalIndexHeader(pathname);
  verifyGenerationFamily(pathname, entries, current);
  if (
    !sameWalCommitPublication(before, after, current) ||
    (current.wal && current.wal.size > 0n && after?.[12] !== 1)
  ) {
    throw new Error(`SQLite WAL commit publication could not be verified: ${pathname}`);
  }
  if (serializePhysicalGeneration(current, after) === receipt.physical) {
    return receipt.generation;
  }
  const openedWithoutCommit =
    after !== null &&
    !current.journal &&
    (current.wal?.size ?? 0n) === 0n &&
    after.readUInt32LE(8) === 0 &&
    after.readBigUInt64LE(24) === 0n;
  return openedWithoutCommit && serializePhysicalGeneration(current, null) === receipt.physical
    ? receipt.generation
    : undefined;
}

export function readUpdateDatabaseGeneration(
  pathname: string,
  inspectImage?: (imagePath: string, sourcePath: string) => void,
  retain?: { stagingRoot: string; accept: () => boolean },
  digests?: Record<string, string>,
): DatabaseGenerationObservation {
  const prior = digests?.[pathname];
  if (digests) {
    delete digests[pathname];
  }
  const entries = readGenerationFamily(pathname);
  const entry = entries[0];
  if (!entry) {
    return { generation: null, physical: null };
  }
  const before = readWalIndexHeader(pathname);
  const bare = !entries[1] && !entries[2] && !retain;
  const seed = bare && prior ? parseSqliteFileGeneration(prior).database : undefined;
  const readGeneration = createSqliteFileGenerationReader(undefined, seed);
  const generation = readGeneration(pathname);
  const observe = (
    content: { sha256: string; family?: SqlitePrivateSnapshotFamily },
    prepared?: PreparedSqliteReadOnlyLocation,
  ): { observation: DatabaseGenerationObservation; retained: boolean } => {
    const final = new Map<string, SqliteFileGeneration["database"]>();
    let bareThroughout = bare && !generation.journal && !generation.wal;
    const verifyFinal = (read = createSqliteFileGenerationReader()) => {
      const current = readStableSqliteFileGeneration(pathname, (file) => {
        const next = read(file);
        bareThroughout &&= !next.journal && !next.wal;
        return next;
      });
      const after = readWalIndexHeader(pathname);
      const family = verifyGenerationFamily(pathname, entries, current);
      bareThroughout &&= !family[1] && !family[2];
      return { current, after };
    };
    let verified = verifyFinal(
      prepared
        ? readGeneration
        : createSqliteFileGenerationReader(final, bareThroughout ? seed : undefined),
    );
    if (!bareThroughout && verified.current.database === seed) {
      verified = verifyFinal();
    }
    const { current, after } = verified;
    if (
      !sameSqliteFileGeneration(generation, current) ||
      !sameWalCommitPublication(before, after, current) ||
      (generation.wal && generation.wal.size > 0n && after?.[12] !== 1)
    ) {
      throw new Error(`SQLite WAL commit publication could not be verified: ${pathname}`);
    }
    const identity = [
      generation.database.dev.toString(),
      generation.database.ino.toString(),
      readDatabaseIdentityBirthtime(entry),
      content.sha256,
    ];
    const change = after?.subarray(8, 12).toString("hex") ?? null;
    const checksum = after?.subarray(24, 32).toString("hex") ?? null;
    const fingerprint = (writeChange: string | null, writeChecksum: string | null) =>
      sha256Hex(JSON.stringify([...identity, writeChange, writeChecksum]));
    const emptyReader =
      !generation.journal &&
      (generation.wal?.size ?? 0n) === 0n &&
      (after === null || (change === "00000000" && checksum === "0000000000000000"));
    let preparedSource: PreparedSqliteSnapshotSource | undefined;
    if (content.family && prepared) {
      const family = captureSqlitePrivateSnapshotFamily(
        prepared.location,
        prepared.cleanupRoot ?? path.dirname(prepared.location),
      );
      if (family?.main !== content.family.main || family?.wal !== content.family.wal) {
        throw new Error("Database generation private image changed before retention");
      }
      preparedSource = { sourcePath: pathname, prepared, family: content.family };
    }
    if (
      digests &&
      bareThroughout &&
      !prepared &&
      (current.database === seed || current.database === final.get(pathname))
    ) {
      digests[pathname] = serializeSqliteFileGeneration({ database: current.database });
    }
    return {
      retained: preparedSource !== undefined,
      observation: {
        generation: fingerprint(change, checksum),
        physical: serializePhysicalGeneration(current, after),
        ...(after !== null && !generation.journal && change !== "00000000"
          ? {
              rebuiltIndexAlternate: fingerprint(
                "00000000",
                (generation.wal?.size ?? 0n) === 0n ? "0000000000000000" : checksum,
              ),
            }
          : {}),
        ...(emptyReader
          ? {
              emptyReaderAlternate:
                after === null
                  ? fingerprint("00000000", "0000000000000000")
                  : fingerprint(null, null),
            }
          : {}),
        ...(preparedSource ? { preparedSource } : {}),
      },
    };
  };
  const drained = !generation.journal && (generation.wal?.size ?? 0n) === 0n;
  if (drained && !retain) {
    try {
      inspectDrainedSource(pathname, inspectImage);
      return observe({ sha256: generation.database.sha256 }).observation;
    } catch {}
  }
  const prepared = prepareSqliteReadOnlyLocationSyncInProcess(
    pathname,
    retain?.stagingRoot,
    { key: `file:${databaseFileIdentityKey(generation.database)}` },
    drained
      ? { sha256: generation.database.sha256, sizeBytes: Number(generation.database.size) }
      : undefined,
  );
  let retained = false;
  return runWithSqliteCleanup(
    {
      release: () => {
        if (retained) {
          return;
        }
        if (!retain) {
          prepared.cleanup();
          return;
        }
        try {
          if (!prepared.cleanup()) {
            throw new Error("Database generation snapshot cleanup did not settle");
          }
        } catch (cause) {
          throw new SqliteSnapshotCleanupError("Database generation snapshot cleanup failed", {
            cause,
          });
        }
      },
    },
    "Database generation snapshot",
    () => {
      const content = readCommittedContent(pathname, prepared, inspectImage, retain?.accept);
      const result = observe(content, prepared);
      retained = result.retained;
      return result.observation;
    },
  );
}

export function readUpdateDatabaseGenerations(
  paths: readonly string[],
  inspectImage?: (imagePath: string, sourcePath: string) => void,
): UpdateDatabaseGenerations {
  return readUpdateDatabaseGenerationPair(paths, inspectImage).committed;
}

export function readUpdateDatabaseGenerationPair(
  paths: readonly string[],
  inspectImage?: (imagePath: string, sourcePath: string) => void,
  digests?: Record<string, string>,
): UpdateDatabaseGenerationPair {
  const committed: UpdateDatabaseGenerations = {};
  const physical: UpdateDatabaseGenerations = {};
  const emptyReaderAlternates: Record<string, string> = {};
  const rebuiltIndexAlternates: Record<string, string> = {};
  for (const pathname of paths) {
    const observation = readUpdateDatabaseGeneration(pathname, inspectImage, undefined, digests);
    committed[pathname] = observation.generation;
    physical[pathname] = observation.physical;
    if (observation.emptyReaderAlternate) {
      emptyReaderAlternates[pathname] = observation.emptyReaderAlternate;
    }
    if (observation.rebuiltIndexAlternate) {
      rebuiltIndexAlternates[pathname] = observation.rebuiltIndexAlternate;
    }
  }
  return { committed, physical, emptyReaderAlternates, rebuiltIndexAlternates };
}

export function readMatchingUpdateDatabaseGeneration(
  pathname: string,
  accepted: readonly string[],
): string | undefined {
  const { generation, emptyReaderAlternate } = readUpdateDatabaseGeneration(pathname);
  return (generation !== null && accepted.includes(generation)) ||
    (emptyReaderAlternate !== undefined && accepted.includes(emptyReaderAlternate))
    ? (generation ?? undefined)
    : undefined;
}
