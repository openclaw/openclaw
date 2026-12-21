import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertNoSymlinkParentsSync } from "@openclaw/fs-safe/advanced";
import * as replaceFile from "@openclaw/fs-safe/atomic";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { z } from "zod";
import { classifyDoctorMigrationBackupPath } from "../commands/doctor-migration-backup-names.js";
import { resolveStateDir } from "../config/paths.js";
import { VERSION } from "../version.js";
import { requireDirectorySync, syncDirectorySync } from "./directory-durability.js";
import { MigrationArtifactSchema } from "./session-sqlite-migration-artifact.js";
import {
  isSessionSqliteMigrationWarning,
  type DoctorSessionSqliteIssue,
} from "./session-sqlite-migration-issues.js";
import {
  encodeSessionSqliteMigrationJson,
  readSessionSqliteMigrationJson,
} from "./session-sqlite-migration-json.js";
import { UPDATE_RUN_ID_PATTERN } from "./update-displaced-database-receipt.js";

export type SessionSqliteMigrationMove = z.infer<typeof MigrationMoveSchema>;
export type SessionSqliteMigrationMoveKind = SessionSqliteMigrationMove["kind"];

export type SessionSqliteMigrationTargetInput = {
  agentId: string;
  sqlitePath: string;
  storePath: string;
};

export type SessionSqliteMigrationTargetManifest = z.infer<typeof MigrationTargetSchema>;
export type SessionSqliteMigrationTargetStatus = Pick<
  SessionSqliteMigrationTargetManifest,
  "agentId" | "storePath" | "sqlitePath" | "issues" | "validationBeforeArchive"
>;
export type SessionSqliteMigrationGithubIssue = z.infer<typeof MigrationGithubIssueSchema>;
export type SessionSqliteMigrationManifest = z.infer<typeof MigrationManifestSchema>;

export type ActiveSessionSqliteMigrationRun = {
  manifest: SessionSqliteMigrationManifest;
  manifestPath: string;
};

export const HISTORICAL_IMPORT_REASON = "indexed-historical-primary";

const SESSION_SQLITE_MIGRATION_RUNS_DIR = "session-sqlite-migration-runs";
const COMPLETED_MIGRATION_RUN_RETENTION = 50;
const AbsolutePathSchema = z
  .string()
  .min(1)
  .refine((value) => !value.includes("\0") && path.isAbsolute(value))
  .transform((value) => path.resolve(value));
const MigrationMoveSchema = z
  .object({
    archivePath: AbsolutePathSchema,
    artifact: MigrationArtifactSchema.optional(),
    kind: z.enum([
      "legacy-store",
      "transcript",
      "trajectory",
      "unreferenced-jsonl",
      "database-backup",
    ]),
    sessionKey: z.string().optional(),
    sourcePath: AbsolutePathSchema,
  })
  .superRefine((move, context) => {
    const disposal = move.artifact?.disposal;
    if (
      disposal?.state === "pending-disposal" &&
      (path.dirname(disposal.claimPath) !== path.dirname(move.archivePath) ||
        !/^\.cleanup-[a-f0-9-]{36}$/.test(path.basename(disposal.claimPath)))
    ) {
      context.addIssue({
        code: "custom",
        message: "disposal claim is outside its archive boundary",
      });
    }
  });
const MigrationIssueSchema = z.object({
  code: z.string().min(1),
  message: z.string(),
  sessionKey: z.string().optional(),
});
const RestoreConflictSchema = z.object({
  archivePath: AbsolutePathSchema,
  reason: z.string(),
  sourcePath: AbsolutePathSchema,
});
const GithubIssueMarkerSchema = z.string().regex(/^openclaw-report:[a-f0-9]{64}$/u);
const MigrationGithubIssueSchema = z.object({
  marker: GithubIssueMarkerSchema,
  status: z.literal("attempted"),
  title: z.string().min(1).max(512),
});
const MigrationTargetSchema = z
  .object({
    agentId: z.string().min(1),
    databaseIdentity: z
      .object({
        dev: z.string(),
        ino: z.string(),
        sha256: z
          .string()
          .regex(/^[a-f0-9]{64}$/u)
          .optional(),
      })
      .optional(),
    completedMoves: z.array(MigrationMoveSchema),
    issues: z.array(MigrationIssueSchema),
    plannedMoves: z.array(MigrationMoveSchema),
    sqlitePath: AbsolutePathSchema,
    storePath: AbsolutePathSchema,
    validationBeforeArchive: z.enum(["not_run", "passed", "failed"]),
  })
  .superRefine((target, context) => {
    if (
      (target.databaseIdentity && target.storePath !== target.sqlitePath) ||
      [...target.plannedMoves, ...target.completedMoves].some(
        (move) => (move.kind === "database-backup") !== Boolean(target.databaseIdentity),
      )
    ) {
      context.addIssue({ code: "custom", message: "invalid database backup target" });
    }
    const plannedMoveKeys = new Set<string>();
    for (const move of target.plannedMoves) {
      if (!isRestoreMoveWithinTarget(move, target)) {
        context.addIssue({ code: "custom", message: "restore move is outside target paths" });
      }
      if (
        move.artifact?.dependencies.some(
          (source) => path.dirname(source) !== path.dirname(target.storePath),
        )
      ) {
        context.addIssue({
          code: "custom",
          message: "artifact dependency is outside its source boundary",
        });
      }
      const moveKey = migrationMoveKey(move);
      if (plannedMoveKeys.has(moveKey)) {
        context.addIssue({ code: "custom", message: "duplicate planned restore move" });
      }
      plannedMoveKeys.add(moveKey);
    }
    const completedMoveKeys = new Set<string>();
    for (const move of target.completedMoves) {
      const moveKey = migrationMoveKey(move);
      if (
        !isRestoreMoveWithinTarget(move, target) ||
        !plannedMoveKeys.has(moveKey) ||
        completedMoveKeys.has(moveKey)
      ) {
        context.addIssue({ code: "custom", message: "invalid completed restore move" });
      }
      completedMoveKeys.add(moveKey);
    }
  });
const MigrationManifestSchema = z
  .object({
    completedAt: z.string().optional(),
    failedAt: z.string().optional(),
    failureReports: z
      .object({
        githubIssue: MigrationGithubIssueSchema.optional(),
        jsonPath: AbsolutePathSchema,
        markdownPath: AbsolutePathSchema,
      })
      .optional(),
    manifestVersion: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
    openClawVersion: z.string().min(1),
    restore: z
      .object({
        attemptedAt: z.string().min(1),
        consumedArchives: z.array(AbsolutePathSchema).optional(),
        conflicts: z.array(RestoreConflictSchema),
        restoredFiles: z.array(AbsolutePathSchema),
        skippedFiles: z.array(AbsolutePathSchema),
        status: z.enum(["restored", "partial", "conflicts", "failed", "noop"]),
      })
      .optional(),
    runId: z.string().min(1),
    startedAt: z.string().min(1),
    targets: z.array(MigrationTargetSchema),
    updateRunId: z.string().regex(UPDATE_RUN_ID_PATTERN).optional(),
  })
  .superRefine((manifest, context) => {
    if (manifest.failureReports?.githubIssue && manifest.manifestVersion !== 4) {
      context.addIssue({
        code: "custom",
        message: "GitHub issue receipt requires manifest version 4",
        path: ["failureReports", "githubIssue"],
      });
    }
    const targetKeys = new Set<string>();
    for (const target of manifest.targets) {
      const targetKey = sessionSqliteMigrationTargetKey(target);
      if (targetKeys.has(targetKey)) {
        context.addIssue({ code: "custom", message: "duplicate migration target" });
      }
      targetKeys.add(targetKey);
    }
  });

export function createSessionSqliteMigrationRun(
  env: NodeJS.ProcessEnv,
  targets: readonly SessionSqliteMigrationTargetInput[],
): ActiveSessionSqliteMigrationRun {
  for (const target of targets) {
    assertSafeMigrationTargetTopology(target);
  }
  const runId = `session-sqlite-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const manifestPath = path.join(resolveSessionSqliteMigrationRunsDir(env), `${runId}.json`);
  const manifest: SessionSqliteMigrationManifest = {
    manifestVersion: 3,
    openClawVersion: VERSION,
    runId,
    startedAt: new Date().toISOString(),
    targets: targets.map((target) => ({
      ...normalizeMigrationTarget(target),
      completedMoves: [],
      issues: [],
      plannedMoves: [],
      validationBeforeArchive: "not_run",
    })),
  };
  const activeRun = { manifest, manifestPath };
  writeSessionSqliteMigrationManifest(activeRun);
  pruneCompletedSessionSqliteMigrationRuns(env);
  return activeRun;
}

export function resolveSessionSqliteMigrationRunsDir(env: NodeJS.ProcessEnv): string {
  return canonicalMigrationFilePath(
    path.join(resolveStateDir(env), SESSION_SQLITE_MIGRATION_RUNS_DIR),
  );
}

export function writeSessionSqliteMigrationManifest(
  activeRun: ActiveSessionSqliteMigrationRun,
): void {
  fs.mkdirSync(path.dirname(activeRun.manifestPath), { recursive: true, mode: 0o700 });
  replaceFile.replaceFileAtomicSync({
    allowDrvfsRenameRecovery: true,
    filePath: activeRun.manifestPath,
    content: encodeSessionSqliteMigrationJson(activeRun.manifest),
    dirMode: 0o700,
    mode: 0o600,
    tempPrefix: path.basename(activeRun.manifestPath),
    copyFallbackOnPermissionError: false,
    syncTempFile: true,
  });
  requireDirectorySync(
    syncDirectorySync(path.dirname(activeRun.manifestPath)),
    "Session SQLite migration manifest",
  );
}

export function updateMigrationManifestTarget(
  activeRun: ActiveSessionSqliteMigrationRun | undefined,
  target: SessionSqliteMigrationTargetInput,
  issues: readonly DoctorSessionSqliteIssue[],
  updates: {
    validationBeforeArchive?: SessionSqliteMigrationTargetManifest["validationBeforeArchive"];
  } = {},
): void {
  const manifestTarget = findMigrationManifestTarget(activeRun, target);
  if (!activeRun || !manifestTarget) {
    return;
  }
  if (
    (!updates.validationBeforeArchive ||
      updates.validationBeforeArchive === manifestTarget.validationBeforeArchive) &&
    issues.length === manifestTarget.issues.length &&
    issues.every((issue, index) => {
      const previous = manifestTarget.issues[index]!;
      return (
        issue.code === previous.code &&
        issue.message === previous.message &&
        issue.sessionKey === previous.sessionKey
      );
    })
  ) {
    return;
  }
  manifestTarget.issues = issues.map((issue) => ({ ...issue }));
  if (updates.validationBeforeArchive) {
    manifestTarget.validationBeforeArchive = updates.validationBeforeArchive;
  }
  writeSessionSqliteMigrationManifest(activeRun);
}

export function recordPlannedMigrationMoves(
  activeRun: ActiveSessionSqliteMigrationRun | undefined,
  target: SessionSqliteMigrationTargetInput,
  moves: readonly SessionSqliteMigrationMove[],
): void {
  recordMigrationMoves(activeRun, target, "plannedMoves", moves);
}

export function recordCompletedMigrationMoves(
  activeRun: ActiveSessionSqliteMigrationRun | undefined,
  target: SessionSqliteMigrationTargetInput,
  moves: readonly SessionSqliteMigrationMove[],
): void {
  recordMigrationMoves(activeRun, target, "completedMoves", moves);
}

function recordMigrationMoves(
  activeRun: ActiveSessionSqliteMigrationRun | undefined,
  target: SessionSqliteMigrationTargetInput,
  listKey: "completedMoves" | "plannedMoves",
  moves: readonly SessionSqliteMigrationMove[],
): void {
  const manifestTarget = findMigrationManifestTarget(activeRun, target);
  if (!activeRun || !manifestTarget || moves.length === 0) {
    return;
  }
  const targetMoves = manifestTarget[listKey];
  const knownMoves = new Set(targetMoves.map(migrationMoveKey));
  let changed = false;
  for (const move of moves) {
    const normalizedMove = normalizeMigrationMove(move);
    const key = migrationMoveKey(normalizedMove);
    if (knownMoves.has(key)) {
      continue;
    }
    knownMoves.add(key);
    targetMoves.push(normalizedMove);
    changed = true;
  }
  if (changed) {
    writeSessionSqliteMigrationManifest(activeRun);
  }
}

export function migrationMoveKey(move: SessionSqliteMigrationMove): string {
  return `${move.sourcePath}\u0000${move.archivePath}`;
}

export function findLatestFailedSessionSqliteMigrationManifest(
  env: NodeJS.ProcessEnv,
  trustedTargets: readonly SessionSqliteMigrationTargetInput[],
):
  | {
      manifest: SessionSqliteMigrationManifest;
      manifestPath: string;
      targets: SessionSqliteMigrationTargetManifest[];
    }
  | undefined {
  return listSessionSqliteMigrationManifestPaths(env)
    .flatMap((manifestPath) => {
      const manifest = readSessionSqliteMigrationManifest(manifestPath);
      if (!manifest) {
        return [];
      }
      const targets = filterRestoreManifestTargets(manifest, trustedTargets);
      return isFailedSessionSqliteMigrationManifest(manifest) && targets.length > 0
        ? [{ manifest, manifestPath, targets }]
        : [];
    })
    .toSorted(
      (left, right) => manifestSortTime(right.manifest) - manifestSortTime(left.manifest),
    )[0];
}

export function sessionSqliteMigrationTargetKey(target: {
  agentId: string;
  storePath: string;
}): string {
  return `${target.agentId}\u0000${canonicalMigrationFilePath(target.storePath)}`;
}

function findMigrationManifestTarget(
  activeRun: ActiveSessionSqliteMigrationRun | undefined,
  target: SessionSqliteMigrationTargetInput,
): SessionSqliteMigrationTargetManifest | undefined {
  if (!activeRun) {
    return undefined;
  }
  return activeRun.manifest.targets.find(
    (item) => sessionSqliteMigrationTargetKey(item) === sessionSqliteMigrationTargetKey(target),
  );
}

export function assertSafeSessionSqliteMigrationMove(
  move: SessionSqliteMigrationMove,
  target: SessionSqliteMigrationTargetInput,
): void {
  if (!isRestoreMoveWithinTarget(move, target)) {
    throw new Error(
      `Migration source is outside the target sessions directory: ${move.sourcePath}`,
    );
  }
  if (!isRegularFileWithoutFollowingSymlinks(move.sourcePath)) {
    throw new Error(`Migration source is not a regular file: ${move.sourcePath}`);
  }
  assertSafeSessionSqliteMigrationDirectory(path.dirname(move.sourcePath));
  assertSafeSessionSqliteMigrationDirectory(path.dirname(move.archivePath));
}

export function assertSafeSessionSqliteMigrationDirectory(directoryPath: string): void {
  if (hasSymbolicLinkInDirectoryPath(directoryPath)) {
    throw new Error(`Refusing session SQLite migration through symbolic link: ${directoryPath}`);
  }
}

export function isRegularFileWithoutFollowingSymlinks(filePath: string): boolean {
  try {
    return fs.lstatSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function hasSymbolicLinkInDirectoryPath(
  directoryPath: string,
  allowRootChildSymlink = false,
): boolean {
  const resolvedPath = path.resolve(directoryPath);
  const root = path.parse(resolvedPath).root;
  const rootDir = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  try {
    assertNoSymlinkParentsSync({
      rootDir,
      targetPath: resolvedPath === root ? rootDir : resolvedPath,
      allowRootChildSymlink,
    });
    return false;
  } catch {
    return true;
  }
}

export function filterRestoreManifestTargets(
  manifest: SessionSqliteMigrationManifest,
  trustedTargets: readonly SessionSqliteMigrationTargetInput[],
): SessionSqliteMigrationTargetManifest[] {
  if (trustedTargets.length === 0) {
    return [];
  }
  const trustedSqlitePaths = new Map(
    trustedTargets.map((target) => [
      sessionSqliteMigrationTargetKey(target),
      canonicalMigrationFilePath(target.sqlitePath),
    ]),
  );
  return manifest.targets.filter(
    (target) =>
      !target.databaseIdentity &&
      trustedSqlitePaths.get(sessionSqliteMigrationTargetKey(target)) ===
        canonicalMigrationFilePath(target.sqlitePath),
  );
}

export function listSessionSqliteMigrationManifestPaths(env: NodeJS.ProcessEnv): string[] {
  const runsDir = resolveSessionSqliteMigrationRunsDir(env);
  let entries: string[];
  try {
    entries = fs.readdirSync(runsDir);
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") {
      return [];
    }
    throw error;
  }
  return entries
    .filter((entry) => entry.endsWith(".json"))
    .filter((entry) => !entry.endsWith(".failure.json"))
    .map((entry) => path.join(runsDir, entry))
    .toSorted((left, right) => right.localeCompare(left));
}

export function readSessionSqliteMigrationManifest(
  manifestPath: string,
): SessionSqliteMigrationManifest | undefined {
  try {
    const parsed = readSessionSqliteMigrationJson(manifestPath);
    return parseSessionSqliteMigrationManifest(parsed);
  } catch {
    return undefined;
  }
}

function parseSessionSqliteMigrationManifest(
  parsed: unknown,
): SessionSqliteMigrationManifest | undefined {
  const result = MigrationManifestSchema.safeParse(parsed);
  if (!result.success) {
    return undefined;
  }
  if (result.data.manifestVersion === 1) {
    if (hasUnsupportedV1DirectorySymlink(result.data)) {
      return undefined;
    }
    const normalized = {
      ...result.data,
      targets: result.data.targets.map(normalizeMigrationTargetManifest),
    };
    const normalizedResult = MigrationManifestSchema.safeParse(normalized);
    return normalizedResult.success ? normalizedResult.data : undefined;
  }
  return result.data;
}

export function readSessionSqliteMigrationManifestStatus(manifestPath: string):
  | (Pick<SessionSqliteMigrationManifest, "completedAt" | "failedAt"> & {
      targets: SessionSqliteMigrationTargetStatus[];
    })
  | undefined {
  try {
    let manifestVersion: unknown;
    let projectedMoves = false;
    const parsed = readSessionSqliteMigrationJson(manifestPath, (valuePath, value) => {
      if (valuePath.length === 1 && valuePath[0] === "manifestVersion") {
        manifestVersion = value;
      }
      if (manifestVersion === 1) {
        return value;
      }
      if (
        valuePath.length === 4 &&
        valuePath[0] === "targets" &&
        typeof valuePath[1] === "number" &&
        typeof valuePath[3] === "number" &&
        (valuePath[2] === "plannedMoves" || valuePath[2] === "completedMoves")
      ) {
        const move = MigrationMoveSchema.safeParse(value);
        if (
          !move.success ||
          (valuePath[2] === "plannedMoves" &&
            move.data.artifact?.dependencies.some(
              (source) => path.dirname(source) !== path.dirname(move.data.sourcePath),
            ))
        ) {
          return undefined;
        }
        projectedMoves = true;
        return {
          archivePath: move.data.archivePath,
          kind: move.data.kind,
          sourcePath: move.data.sourcePath,
        };
      }
      if (
        valuePath.length === 2 &&
        valuePath[0] === "targets" &&
        typeof valuePath[1] === "number"
      ) {
        const target = MigrationTargetSchema.safeParse(value);
        return target.success
          ? { ...target.data, completedMoves: [], plannedMoves: [] }
          : undefined;
      }
      return value;
    });
    const manifest =
      manifestVersion === 1 && projectedMoves
        ? readSessionSqliteMigrationManifest(manifestPath)
        : parseSessionSqliteMigrationManifest(parsed);
    if (!manifest) {
      return undefined;
    }
    return {
      completedAt: manifest.completedAt,
      failedAt: manifest.failedAt,
      targets: manifest.targets.map(
        ({ agentId, storePath, sqlitePath, issues, validationBeforeArchive }) => ({
          agentId,
          storePath,
          sqlitePath,
          issues,
          validationBeforeArchive,
        }),
      ),
    };
  } catch {
    return undefined;
  }
}

function isRestoreMoveWithinTarget(
  move: SessionSqliteMigrationMove,
  target: Pick<SessionSqliteMigrationTargetInput, "storePath">,
): boolean {
  const sourcePath = path.resolve(move.sourcePath);
  const archivePath = path.resolve(move.archivePath);
  if (sourcePath === archivePath) {
    return false;
  }
  const storePath = path.resolve(target.storePath);
  if (move.kind === "database-backup") {
    const format = classifyDoctorMigrationBackupPath(sourcePath, archivePath);
    return sourcePath === storePath && (format === "full" || format === "scoped");
  }
  const sessionsDir = path.dirname(storePath);
  const archiveDir = path.join(path.dirname(sessionsDir), "session-sqlite-import-archive");
  if (path.dirname(archivePath) !== archiveDir) {
    return false;
  }
  return move.kind === "legacy-store"
    ? sourcePath === storePath
    : path.dirname(sourcePath) === sessionsDir;
}

function normalizeMigrationTarget(
  target: SessionSqliteMigrationTargetInput,
): SessionSqliteMigrationTargetInput {
  return {
    agentId: target.agentId,
    sqlitePath: canonicalMigrationFilePath(target.sqlitePath),
    storePath: canonicalMigrationFilePath(target.storePath),
  };
}

function normalizeMigrationTargetManifest(
  target: SessionSqliteMigrationTargetManifest,
): SessionSqliteMigrationTargetManifest {
  return {
    ...target,
    ...normalizeMigrationTarget(target),
    completedMoves: target.completedMoves.map(normalizeMigrationMove),
    plannedMoves: target.plannedMoves.map(normalizeMigrationMove),
  };
}

function normalizeMigrationMove(move: SessionSqliteMigrationMove): SessionSqliteMigrationMove {
  return {
    archivePath: canonicalMigrationFilePath(move.archivePath),
    ...(move.artifact ? { artifact: move.artifact } : {}),
    kind: move.kind,
    ...(move.sessionKey ? { sessionKey: move.sessionKey } : {}),
    sourcePath: canonicalMigrationFilePath(move.sourcePath),
  };
}

function hasUnsupportedV1DirectorySymlink(manifest: SessionSqliteMigrationManifest): boolean {
  const directoryPaths = manifest.targets.flatMap((target) => [
    path.dirname(target.sqlitePath),
    path.dirname(target.storePath),
    ...[...target.plannedMoves, ...target.completedMoves].flatMap((move) => [
      path.dirname(move.archivePath),
      path.dirname(move.sourcePath),
    ]),
  ]);
  return directoryPaths.some((directoryPath) =>
    hasSymbolicLinkInDirectoryPath(directoryPath, true),
  );
}

export function canonicalMigrationFilePath(filePath: string): string {
  const resolvedPath = path.resolve(filePath);
  const fileName = path.basename(resolvedPath);
  const directoryPath = path.dirname(resolvedPath);
  const suffix: string[] = [];
  let currentPath = directoryPath;
  while (true) {
    try {
      return path.join(fs.realpathSync.native(currentPath), ...suffix, fileName);
    } catch (error) {
      const code = isRecord(error) ? error.code : undefined;
      const parentPath = path.dirname(currentPath);
      if ((code !== "ENOENT" && code !== "ENOTDIR") || parentPath === currentPath) {
        return resolvedPath;
      }
      suffix.unshift(path.basename(currentPath));
      currentPath = parentPath;
    }
  }
}

function assertSafeMigrationTargetTopology(target: SessionSqliteMigrationTargetInput): void {
  for (const filePath of [target.storePath, target.sqlitePath]) {
    if (isSymbolicLinkPath(filePath) || isSymbolicLinkPath(path.dirname(filePath))) {
      throw new Error(`Refusing session SQLite migration through symbolic link: ${filePath}`);
    }
  }
  const sessionsDir = path.dirname(canonicalMigrationFilePath(target.storePath));
  assertSafeSessionSqliteMigrationDirectory(
    path.join(path.dirname(sessionsDir), "session-sqlite-import-archive"),
  );
}

function isSymbolicLinkPath(filePath: string): boolean {
  try {
    return fs.lstatSync(filePath).isSymbolicLink();
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

function isFailedSessionSqliteMigrationManifest(manifest: SessionSqliteMigrationManifest): boolean {
  return (
    manifest.completedAt === undefined ||
    manifest.failedAt !== undefined ||
    manifest.failureReports !== undefined ||
    manifest.targets.some((target) =>
      target.issues.some((issue) => !isSessionSqliteMigrationWarning(issue)),
    )
  );
}

function manifestSortTime(manifest: SessionSqliteMigrationManifest): number {
  const timestamp = manifest.failedAt ?? manifest.completedAt ?? manifest.startedAt;
  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) ? parsed : 0;
}

function pruneCompletedSessionSqliteMigrationRuns(env: NodeJS.ProcessEnv): void {
  const all = listSessionSqliteMigrationManifestPaths(env).map((manifestPath) => ({
    manifest: readSessionSqliteMigrationManifest(manifestPath),
    manifestPath,
  }));
  const dependencies = new Set(
    all.flatMap(
      ({ manifest }) =>
        manifest?.targets.flatMap((target) =>
          uniqueRestoreMoves(target)
            .filter((move) => move.artifact?.disposal.state !== "disposed")
            .flatMap((move) => [move.sourcePath].concat(move.artifact?.dependencies ?? [])),
        ) ?? [],
    ),
  );
  const completed = all
    .filter(
      (item): item is { manifest: SessionSqliteMigrationManifest; manifestPath: string } =>
        item.manifest !== undefined &&
        item.manifest.completedAt !== undefined &&
        !isFailedSessionSqliteMigrationManifest(item.manifest) &&
        item.manifest.targets.every((target) =>
          uniqueRestoreMoves(target).every(
            (move) =>
              move.artifact?.disposal.state === "disposed" && !dependencies.has(move.sourcePath),
          ),
        ),
    )
    .toSorted((left, right) => manifestSortTime(right.manifest) - manifestSortTime(left.manifest));
  for (const item of completed.slice(COMPLETED_MIGRATION_RUN_RETENTION)) {
    try {
      fs.rmSync(item.manifestPath, { force: true });
    } catch {}
  }
}

export function uniqueRestoreMoves(
  target: SessionSqliteMigrationTargetManifest,
): SessionSqliteMigrationMove[] {
  const moves = new Map<string, SessionSqliteMigrationMove>();
  for (const move of [...target.completedMoves, ...target.plannedMoves]) {
    moves.set(migrationMoveKey(move), move);
  }
  return [...moves.values()];
}

export function collectRecordedConsumedArchives(
  manifest: SessionSqliteMigrationManifest,
): Set<string> {
  const consumed = new Set(manifest.restore?.consumedArchives ?? []);
  const restoredSources = new Set(manifest.restore?.restoredFiles ?? []);
  if (restoredSources.size === 0) {
    return consumed;
  }
  const movesBySource = new Map<string, SessionSqliteMigrationMove[]>();
  for (const target of manifest.targets) {
    for (const move of uniqueRestoreMoves(target)) {
      const moves = movesBySource.get(move.sourcePath) ?? [];
      moves.push(move);
      movesBySource.set(move.sourcePath, moves);
    }
  }
  for (const sourcePath of restoredSources) {
    const moves = movesBySource.get(sourcePath);
    const move = moves?.length === 1 ? moves[0] : undefined;
    if (move) {
      consumed.add(move.archivePath);
    }
  }
  return consumed;
}
