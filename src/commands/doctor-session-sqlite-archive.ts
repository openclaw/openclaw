import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { retainEntryForPublication } from "@openclaw/fs-safe/advanced";
import { FsSafeError, isNoReplaceUnsupported } from "@openclaw/fs-safe/errors";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  resolveTrajectoryPath,
  resolveTrajectoryPointerPath,
} from "../config/sessions/artifacts.js";
import type { SessionStoreTarget } from "../config/sessions/targets.js";
import { resolveRealpathOrAbsolute as canonicalFilePath } from "../infra/boundary-path.js";
import { DeferredPluginMigrationConflictError } from "../infra/deferred-plugin-migrations.js";
import { requireDirectorySync, syncDirectorySync } from "../infra/directory-durability.js";
import { hasErrnoCode } from "../infra/errno.js";
import { formatErrorMessage } from "../infra/errors.js";
import {
  readMigrationArtifactIdentity,
  sameMigrationArtifact,
  moveMigrationArtifact,
} from "../infra/session-sqlite-migration-artifact.js";
import {
  assertSafeSessionSqliteMigrationMove,
  assertSafeSessionSqliteMigrationDirectory,
  canonicalMigrationFilePath,
  recordPlannedMigrationMoves,
  recordCompletedMigrationMoves,
  updateMigrationManifestTarget,
  type ActiveSessionSqliteMigrationRun,
  type SessionSqliteMigrationMove,
  type SessionSqliteMigrationMoveKind,
} from "../infra/session-sqlite-migration-manifest.js";
import { groupPluginRecords as groupRecords } from "../plugins/record-groups.js";
import type { gatherLegacyArchiveCoverage } from "./doctor-session-sqlite-discovery.js";
import {
  countBlockingSessionSqliteIssues,
  type LegacyArchiveTarget,
} from "./doctor-session-sqlite-types.js";

export function planImportedTranscriptArtifactsToArchive(
  target: SessionStoreTarget,
  sessionKey: string,
  transcriptPath: string,
  reservedArchivePaths: Set<string>,
  capturedSources?: ReadonlySet<string>,
  directoryPlan?: boolean,
): SessionSqliteMigrationMove[] {
  const moves: SessionSqliteMigrationMove[] = [];
  const addMove = (sourcePathRaw: string, kind: SessionSqliteMigrationMoveKind) => {
    if (capturedSources && !capturedSources.has(canonicalMigrationFilePath(sourcePathRaw))) {
      return;
    }
    const move = planSessionJsonlArchiveMove({
      archiveKey: sessionKey,
      directoryPlan,
      kind,
      reservedArchivePaths,
      sessionKey,
      sourcePathRaw,
      target,
    });
    if (!directoryPlan) {
      reservedArchivePaths.add(move.archivePath);
    }
    moves.push(move);
  };
  addMove(transcriptPath, "transcript");
  for (const resolvePath of [resolveTrajectoryPath, resolveTrajectoryPointerPath]) {
    const artifactPath = resolvePath(transcriptPath);
    if (artifactPath && fs.existsSync(artifactPath)) {
      addMove(artifactPath, "trajectory");
    }
  }
  return moves;
}

export function planSessionJsonlArchiveMove(params: {
  archiveKey: string;
  directoryPlan?: boolean;
  kind: SessionSqliteMigrationMoveKind;
  reservedArchivePaths?: ReadonlySet<string>;
  sessionKey?: string;
  sourcePathRaw: string;
  target: SessionStoreTarget;
}): SessionSqliteMigrationMove {
  const sourcePathRaw = path.resolve(params.sourcePathRaw);
  if (!fs.lstatSync(sourcePathRaw).isFile()) {
    throw new Error("source is not a regular file");
  }
  const sourcePath = path.join(
    canonicalFilePath(path.dirname(sourcePathRaw)),
    path.basename(sourcePathRaw),
  );
  const sessionsDir = canonicalFilePath(path.dirname(path.resolve(params.target.storePath)));
  if (path.dirname(sourcePath) !== sessionsDir) {
    throw new Error(`Migration source is outside the target sessions directory: ${sourcePath}`);
  }
  const archiveDir = path.join(path.dirname(sessionsDir), "session-sqlite-import-archive");
  assertSafeSessionSqliteMigrationDirectory(archiveDir);
  if (!params.directoryPlan) {
    fs.mkdirSync(archiveDir, { recursive: true });
    assertSafeSessionSqliteMigrationDirectory(archiveDir);
  }
  return {
    archivePath: params.directoryPlan
      ? path.join(archiveDir, path.basename(sourcePath))
      : resolveSessionJsonlArchivePath({ ...params, sourcePath }),
    kind: params.kind,
    ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
    sourcePath,
  };
}

export function resolveSessionJsonlArchivePath(params: {
  archiveKey: string;
  reservedArchivePaths?: ReadonlySet<string>;
  sourcePath: string;
}): string {
  const { sourcePath } = params;
  const archiveDir = path.join(
    path.dirname(path.dirname(sourcePath)),
    "session-sqlite-import-archive",
  );
  const slug = (value: string, limit: number, fallback: string) =>
    value.replace(/[^A-Za-z0-9_.-]+/g, "_").slice(0, limit) || fallback;
  const baseName = slug(path.basename(sourcePath), 160, "artifact");
  const keySlug = slug(params.archiveKey, 120, "session");
  const prefix = `${keySlug}.${baseName}`;
  const hash = createHash("sha256")
    .update(JSON.stringify([params.archiveKey, path.basename(sourcePath)]))
    .digest("hex")
    .slice(0, 16);
  const importedAt = Date.now();
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const suffix = `.imported-${importedAt}${attempt === 0 ? "" : `.${attempt}`}`;
    const name =
      Buffer.byteLength(prefix + suffix, "utf8") <= 255
        ? prefix + suffix
        : `${prefix.slice(0, 255 - Buffer.byteLength(`.${hash}${suffix}`, "utf8"))}.${hash}${suffix}`;
    const archivePath = path.join(archiveDir, name);
    if (fs.existsSync(archivePath) || params.reservedArchivePaths?.has(archivePath)) {
      continue;
    }
    return archivePath;
  }
  throw new Error(`Could not archive ${baseName} for ${params.archiveKey}`);
}

function readVerifiedIndexArtifact(
  storePath: string,
  entries: readonly LegacyArchiveTarget[],
  transcripts: readonly SessionSqliteMigrationMove[],
  coverage: ReturnType<typeof gatherLegacyArchiveCoverage>,
): NonNullable<SessionSqliteMigrationMove["artifact"]> {
  const expected = coverage.indexIdentities.get(storePath);
  if (!expected || !sameMigrationArtifact(readMigrationArtifactIdentity(storePath), expected)) {
    throw new Error("Session index changed after import; retaining the unverified original");
  }
  const complete =
    entries.every(
      ({ validated, report }) =>
        validated && report.issues.every((issue) => issue.code === "historical_duplicate_settled"),
    ) && transcripts.every((item) => item.artifact?.classification !== "protected");
  return {
    identity: expected,
    classification: complete ? "imported" : "protected",
    reason: complete ? "verified-index-import" : "incomplete-index-import",
    dependencies: [
      ...new Set(
        entries.flatMap(({ records }) =>
          records.flatMap((record) =>
            record.transcriptDependencies.map(canonicalMigrationFilePath),
          ),
        ),
      ),
    ],
    disposal: { state: "retained" },
  };
}

export function tryArchiveImportedSessionDirectory(params: {
  owner: LegacyArchiveTarget;
  artifacts: readonly SessionSqliteMigrationMove[];
  activeRun: ActiveSessionSqliteMigrationRun;
  coverage: ReturnType<typeof gatherLegacyArchiveCoverage>;
  assertCurrent: () => void;
  publishSourceRemoval: (remove: () => void, retainSource: () => void) => void;
}): boolean | SessionSqliteMigrationMove[] {
  const { owner, activeRun, coverage, assertCurrent, publishSourceRemoval } = params;
  const { target, report } = owner;
  const source = path.dirname(target.storePath);
  const parentPath = path.dirname(source);
  const archive = path.join(parentPath, "session-sqlite-import-archive");
  const manifestTarget = activeRun.manifest.targets.find(
    ({ agentId, storePath }) => agentId === target.agentId && storePath === target.storePath,
  );
  const sourceStat = fs.lstatSync(source, { bigint: true, throwIfNoEntry: false });
  if (
    !sourceStat?.isDirectory() ||
    manifestTarget?.validationBeforeArchive !== "passed" ||
    manifestTarget.plannedMoves.length > 0 ||
    fs.lstatSync(archive, { throwIfNoEntry: false })
  ) {
    return false;
  }
  assertSafeSessionSqliteMigrationDirectory(source);
  const parent = { path: parentPath, identity: fs.lstatSync(parentPath, { bigint: true }) };
  if (
    sourceStat.dev !== parent.identity.dev ||
    params.artifacts.some(({ artifact }) => artifact?.identity.dev !== String(sourceStat.dev))
  ) {
    return false;
  }
  const index: SessionSqliteMigrationMove = {
    sourcePath: target.storePath,
    archivePath: path.join(archive, path.basename(target.storePath)),
    kind: "legacy-store",
  };
  const moves = [
    ...params.artifacts.map((move) => ({
      ...move,
      archivePath: path.join(archive, path.basename(move.sourcePath)),
    })),
    index,
  ];
  const byName = new Map(moves.map((move) => [path.basename(move.sourcePath), move]));
  const hasExactCoverage = () => {
    const entries = fs.readdirSync(source, { withFileTypes: true });
    return (
      entries.length === moves.length &&
      entries.every(
        (entry) =>
          entry.isFile() &&
          byName.has(entry.name) &&
          !/\.sqlite(?:-(?:wal|shm|journal))?$/iu.test(entry.name),
      )
    );
  };
  if (!hasExactCoverage()) {
    return false;
  }
  index.artifact = readVerifiedIndexArtifact(
    index.sourcePath,
    [owner],
    params.artifacts.filter(({ kind }) => kind === "transcript"),
    coverage,
  );
  assertCurrent();
  let publication: ReturnType<typeof retainEntryForPublication>;
  try {
    publication = retainEntryForPublication({
      source: {
        parent,
        basename: path.basename(source),
        expected: { ...sourceStat, kind: "directory" },
      },
      destination: { parent, basename: path.basename(archive) },
      assertBeforeMutation: assertCurrent,
    });
  } catch (error) {
    const admission = error instanceof FsSafeError ? error.details?.result : undefined;
    if (
      error instanceof FsSafeError &&
      (error.code === "unsupported-platform" ||
        error.code === "helper-unavailable" ||
        (error.code === "helper-failed" && hasErrnoCode(error.cause, "ENOTSUP"))) &&
      isRecord(admission) &&
      admission.transition === "not-published" &&
      admission.verification === "not-performed" &&
      admission.resources === "closed" &&
      Array.isArray(admission.issues) &&
      admission.issues.length === 1 &&
      isRecord(admission.issues[0]) &&
      admission.issues[0].phase === "admission" &&
      admission.issues[0].cause === error.cause
    ) {
      return false;
    }
    throw error;
  }
  using retained = publication;
  recordPlannedMigrationMoves(activeRun, target, moves);
  requireDirectorySync(syncDirectorySync(source), "Session SQLite migration source directory");
  if (
    !hasExactCoverage() ||
    moves.some(
      (move) =>
        !sameMigrationArtifact(
          readMigrationArtifactIdentity(move.sourcePath),
          move.artifact!.identity,
        ),
    )
  ) {
    throw new Error("Session directory changed after import; retaining the unverified originals");
  }
  let result: ReturnType<typeof retained.publish> | undefined;
  publishSourceRemoval(
    () => {
      result = retained.publish();
    },
    () => {},
  );
  if (
    result?.transition === "not-published" &&
    result.resources === "closed" &&
    result.issues.length === 1 &&
    result.issues[0]?.phase === "native" &&
    isNoReplaceUnsupported(result.issues[0].cause)
  ) {
    assertCurrent();
    assertSafeSessionSqliteMigrationDirectory(archive);
    fs.mkdirSync(archive, { recursive: true });
    assertSafeSessionSqliteMigrationDirectory(archive);
    return moves;
  }
  if (
    result?.transition !== "committed" ||
    result.verification !== "verified" ||
    result.resources !== "closed" ||
    result.issues.length > 0
  ) {
    const causes = result?.issues.map(({ cause }) => cause) ?? [];
    throw new AggregateError(
      causes,
      `Session directory archive ${result?.transition ?? "was not attempted"} for ${source}: ${causes.map(formatErrorMessage).join("; ")}`,
    );
  }
  requireDirectorySync(syncDirectorySync(parentPath), "Session SQLite migration archive parent");
  assertCurrent();
  manifestTarget.completedMoves = [...manifestTarget.plannedMoves];
  report.archivedLegacyStoreFiles!.push(index.archivePath);
  for (const move of moves) {
    if (move.kind !== "legacy-store") {
      (move.kind === "unreferenced-jsonl"
        ? report.archivedUnreferencedJsonlFiles
        : report.archivedTranscriptFiles
      ).push(move.archivePath);
    }
  }
  return true;
}

export async function archiveImportedLegacySessionStores(
  owners: readonly LegacyArchiveTarget[],
  activeRun: ActiveSessionSqliteMigrationRun,
  coverage: ReturnType<typeof gatherLegacyArchiveCoverage>,
  assertCurrent?: () => void,
  publishSourceRemoval?: (remove: () => void, retainSource: () => void) => void,
): Promise<void> {
  const byStore = groupRecords(owners, (owner) => owner.target.storePath);
  for (const [storePath, entries] of byStore) {
    assertCurrent?.();
    if (!coverage.indexIdentities.has(storePath) && !fs.existsSync(storePath)) {
      continue;
    }
    if (
      !coverage.selectedStorePaths.has(storePath) ||
      entries.some(
        ({ report }) =>
          countBlockingSessionSqliteIssues(report) > 0 ||
          report.issues.some((issue) => issue.code === "active_sqlite_transcript_jsonl"),
      )
    ) {
      continue;
    }
    let publicationPlanned = false;
    try {
      const manifestTargets = activeRun.manifest.targets.filter(
        (target) => target.storePath === storePath,
      );
      const transcripts = manifestTargets.flatMap((target) =>
        target.plannedMoves.filter((item) => item.kind === "transcript"),
      );
      const artifact = readVerifiedIndexArtifact(storePath, entries, transcripts, coverage);
      const move =
        manifestTargets
          .flatMap((target) => target.plannedMoves)
          .find((planned) => planned.kind === "legacy-store" && planned.sourcePath === storePath) ??
        planSessionJsonlArchiveMove({
          archiveKey: "legacy-store",
          kind: "legacy-store",
          sourcePathRaw: storePath,
          target: entries[0]!.target,
        });
      move.artifact = artifact;
      for (const { target } of entries) {
        assertCurrent?.();
        recordPlannedMigrationMoves(activeRun, target, [move]);
        assertSafeSessionSqliteMigrationMove(move, target);
      }
      publicationPlanned = true;
      assertCurrent?.();
      await moveMigrationArtifact(
        move.sourcePath,
        move.archivePath,
        artifact.identity,
        assertCurrent
          ? () => {
              assertCurrent();
            }
          : undefined,
        publishSourceRemoval,
      );
      assertCurrent?.();
      for (const { target, report } of entries) {
        recordCompletedMigrationMoves(activeRun, target, [move]);
        report.archivedLegacyStoreFiles!.push(move.archivePath);
      }
    } catch (error) {
      if (error instanceof DeferredPluginMigrationConflictError && error.pending.length > 0) {
        break;
      }
      for (const { report, target } of entries) {
        report.issues.push({
          code: "legacy_store_archive_failed",
          message: `${storePath}: ${formatErrorMessage(error)}`,
        });
        if (!publicationPlanned) {
          assertCurrent?.();
          updateMigrationManifestTarget(activeRun, target, report.issues);
        }
      }
    }
  }
}
