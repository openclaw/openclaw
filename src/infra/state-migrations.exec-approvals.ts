// Doctor-only import for the retired exec approvals JSON store.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { root, type Root } from "@openclaw/fs-safe";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { withExistingOpenClawStateDatabaseArtifactPreservingReadOnly } from "../state/openclaw-state-db-readonly.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import {
  openOpenClawStateDatabaseForDoctor,
  runOpenClawStateWriteTransaction,
} from "../state/openclaw-state-db.js";
import { readFileDescriptorBoundedSync } from "./boundary-file-read.js";
import { openClientCredentialCustodyAsync } from "./client-credential-store.js";
import { parsePersistedExecApprovals, resolveExecApprovalsPath } from "./exec-approvals-config.js";
import type { ExecApprovalsFile } from "./exec-approvals-core.js";
import { ExecApprovalsMigrationRequiredError } from "./exec-approvals-migration-gate.js";
import {
  readExecApprovalsConfigRow,
  serializeExecApprovals,
  writeExecApprovalsConfigRow,
} from "./exec-approvals-sqlite.js";
import { pathMayExistSync } from "./path-existence.js";
import { isPostgresSqlConnection, type EngineConnection } from "./sql-connection.js";
import {
  hasLegacySqliteExecApprovals,
  repairLegacySqliteExecApprovals,
} from "./state-migrations.exec-approvals-canonical.js";
import {
  decideLegacyExecApprovals,
  decodeLegacySourceSnapshot,
  emptyLegacyFile,
  type LegacyExecApprovalsFacts,
  type LegacySourceSnapshot,
  type MigrationDecision,
} from "./state-migrations.exec-approvals-decision.js";
import type { LegacyExecApprovalsDetection } from "./state-migrations.exec-approvals.types.js";
import { withLegacyMigrationStateLock } from "./state-migrations.lock.js";
import { recordStartupMigrationWarnings } from "./state-migrations.messages.js";
import { inspectLegacyMigrationLinkedMove } from "./state-migrations.no-replace-move.js";
import {
  markLegacyMigrationSourceRemoved,
  readLegacyMigrationReceiptFromDatabase,
  recordLegacyMigrationReceipt,
  resolveLegacyMigrationSourceKey,
} from "./state-migrations.receipts.js";
import {
  LegacyMigrationSourceClaim,
  legacyMigrationSourceOrClaimMayExist,
  readLegacyMigrationSourceSnapshot,
} from "./state-migrations.source-snapshot.js";
import type { MigrationMessages } from "./state-migrations.types.js";
import { runUpdateSqliteMigrationAsync } from "./update-doctor-migration-context.js";

export const DOCTOR_CLAIM_SUFFIX = ".doctor-importing";
export const MAX_LEGACY_EXEC_APPROVALS_BYTES = 4 * 1024 * 1024;
const MIGRATION_KIND = "legacy-exec-approvals-json";
const TARGET_TABLE = "exec_approvals_config";

type ArchivedEmptyLegacy = { file: ExecApprovalsFile; archivePath: string };

/** Read the selected predecessor once with the caller's admitted shared-state snapshot. */
export function readLegacyExecApprovalsPreparationFacts(
  database: EngineConnection,
  sourcePath: string,
): LegacyExecApprovalsFacts {
  return {
    canonical: tableExists(database, TARGET_TABLE)
      ? readExecApprovalsConfigRow(database)
      : undefined,
    receipt: tableExists(database, "migration_sources")
      ? readLegacyMigrationReceiptFromDatabase(
          database,
          resolveLegacyMigrationSourceKey("exec-approvals-json", sourcePath),
        )
      : null,
  };
}

/** Detect retired approvals only when an explicit Doctor flow opts in. */
export function detectLegacyExecApprovals(params: {
  stateDir: string;
  doctorOnlyStateMigrations?: boolean;
}): LegacyExecApprovalsDetection {
  const env = { ...process.env, OPENCLAW_STATE_DIR: params.stateDir };
  const sourcePath = resolveExecApprovalsPath(env);
  const detection = {
    sourcePath,
    preview: "- Exec approvals: normalize legacy policy into canonical SQLite state",
  };
  if (params.doctorOnlyStateMigrations !== true) {
    return { ...detection, hasLegacy: false };
  }
  if (!legacyMigrationSourceOrClaimMayExist(sourcePath, DOCTOR_CLAIM_SUFFIX)) {
    return { ...detection, hasLegacy: hasLegacySqliteExecApprovals(env) };
  }
  // A retained conflict is this step's recorded outcome, not pending work. A new
  // or changed file, a claim, or a canonical change that alters the decision replans it.
  return isRecordedRetainedConflict(env, sourcePath)
    ? {
        ...detection,
        hasLegacy: false,
        retainedWarning: new ExecApprovalsMigrationRequiredError(
          sourcePath,
          "doctor",
          "Conflicting legacy exec approvals remain",
        ).message,
      }
    : { ...detection, hasLegacy: true };
}

function isRecordedRetainedConflict(env: NodeJS.ProcessEnv, sourcePath: string): boolean {
  if (pathMayExistSync(`${sourcePath}${DOCTOR_CLAIM_SUFFIX}`)) {
    return false;
  }
  const snapshot = readRetainedSourceSnapshotSync(sourcePath);
  let facts: LegacyExecApprovalsFacts | undefined;
  try {
    facts =
      snapshot &&
      withExistingOpenClawStateDatabaseArtifactPreservingReadOnly(
        ({ db }) => readLegacyExecApprovalsPreparationFacts(db, sourcePath),
        { env },
      );
  } catch {
    // An unreadable record is not proof of a settled outcome; the step's owner decides.
    return false;
  }
  if (
    !snapshot ||
    !facts?.canonical ||
    facts.receipt?.sourceSha256 !== snapshot.sha256 ||
    facts.receipt.removedSource ||
    !parsePersistedExecApprovals(facts.canonical.raw_json).ok
  ) {
    return false;
  }
  try {
    const recorded: unknown = JSON.parse(facts.receipt.reportJson);
    if (
      !isRecord(recorded) ||
      recorded.decision !== "canonical-preserved" ||
      recorded.removesSource !== false
    ) {
      return false;
    }
  } catch {
    return false;
  }
  const current = decideLegacyExecApprovals({
    ...facts,
    snapshot,
    emptyStub: emptyLegacyFile(snapshot),
  });
  return current.decision === "canonical-preserved" && !current.removeSource;
}

/** Planning read only: anything the claim reader would refuse is planned for it. */
function readRetainedSourceSnapshotSync(sourcePath: string): LegacySourceSnapshot | undefined {
  let fd: number | undefined;
  try {
    const linkStat = fs.lstatSync(sourcePath);
    if (!linkStat.isFile() || linkStat.nlink !== 1) {
      return undefined;
    }
    // A path swapped for a link or FIFO after lstat is neither followed nor waited on.
    const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
    fd = fs.openSync(sourcePath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const stat = fs.fstatSync(fd, { bigint: true });
    if (
      !stat.isFile() ||
      stat.nlink !== 1n ||
      stat.size > BigInt(MAX_LEGACY_EXEC_APPROVALS_BYTES)
    ) {
      return undefined;
    }
    // Bounded: a writer may grow the file after the size check; overflow plans the step.
    const buffer = readFileDescriptorBoundedSync(fd, MAX_LEGACY_EXEC_APPROVALS_BYTES);
    return decodeLegacySourceSnapshot({
      buffer,
      dev: stat.dev,
      ino: stat.ino,
      mtimeMs: Number(stat.mtimeMs),
      raw: buffer.toString("utf8"),
      sha256: createHash("sha256").update(buffer).digest("hex"),
      size: buffer.byteLength,
      sourcePath,
    });
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

async function readLegacySourceSnapshot(
  stateRoot: Root,
  stateDir: string,
  sourcePath: string,
): Promise<LegacySourceSnapshot> {
  const snapshot = await readLegacyMigrationSourceSnapshot({
    stateRoot,
    stateDir,
    sourcePath,
    maxBytes: MAX_LEGACY_EXEC_APPROVALS_BYTES,
    label: "exec approvals",
  });
  return decodeLegacySourceSnapshot(snapshot);
}

type LegacyExecApprovalsDiagnostic = {
  code:
    | "legacy-exec-approvals-conflict"
    | "legacy-exec-approvals-invalid"
    | "legacy-exec-approvals-unreadable";
  message: string;
};

function retainLegacyExecApprovals(
  sourcePath: string,
  code: LegacyExecApprovalsDiagnostic["code"],
): LegacyExecApprovalsDiagnostic {
  const diagnostic = {
    code,
    message: `${code}: Retained legacy exec approvals at ${sourcePath}; no legacy policy or socket credentials were imported. Canonical SQLite approvals remain authoritative; without canonical policy, exec remains unavailable. An older node host or external writer may still be writing this file. Stop the Gateway and node hosts, then reconcile this file with a verified copy of the intended exec policy; preserve existing SQLite policy. Run \`openclaw doctor --fix\` against the same state directory.`,
  };
  recordStartupMigrationWarnings([diagnostic.message]);
  return diagnostic;
}

/** Inspect both interrupted names; retained legacy input cannot veto canonical startup. */
export async function prepareLegacyExecApprovals(params: {
  stateDir: string;
  env: NodeJS.ProcessEnv;
  facts?: LegacyExecApprovalsFacts;
}): Promise<LegacyExecApprovalsDiagnostic | undefined> {
  const sourcePath = resolveExecApprovalsPath(params.env);
  const claimPath = `${sourcePath}${DOCTOR_CLAIM_SUFFIX}`;
  if (!pathMayExistSync(sourcePath) && !pathMayExistSync(claimPath)) {
    return undefined;
  }
  try {
    const stateRoot = await root(params.stateDir, {
      hardlinks: "reject",
      maxBytes: MAX_LEGACY_EXEC_APPROVALS_BYTES,
      symlinks: "reject",
    });
    const sourceRelative = path.relative(params.stateDir, sourcePath);
    const claimRelative = path.relative(params.stateDir, claimPath);
    const linked = await inspectLegacyMigrationLinkedMove(stateRoot, sourceRelative, claimRelative);
    const snapshots: LegacySourceSnapshot[] = [];
    if (linked) {
      const opened = await stateRoot.read(sourceRelative, {
        hardlinks: "allow",
        maxBytes: MAX_LEGACY_EXEC_APPROVALS_BYTES,
        symlinks: "reject",
      });
      const current = await inspectLegacyMigrationLinkedMove(
        stateRoot,
        sourceRelative,
        claimRelative,
      );
      if (
        !current ||
        current.dev !== linked.dev ||
        current.ino !== linked.ino ||
        opened.exactIdentity.dev !== linked.dev ||
        opened.exactIdentity.ino !== linked.ino
      ) {
        throw new Error("Legacy exec approvals source/claim link pair changed.");
      }
      snapshots.push(
        decodeLegacySourceSnapshot({
          buffer: opened.buffer,
          dev: opened.exactIdentity.dev,
          ino: opened.exactIdentity.ino,
          mtimeMs: opened.stat.mtimeMs,
          raw: opened.buffer.toString("utf8"),
          sha256: createHash("sha256").update(opened.buffer).digest("hex"),
          size: opened.buffer.byteLength,
          sourcePath,
        }),
      );
    } else {
      for (const candidate of [sourcePath, claimPath]) {
        if (await stateRoot.exists(path.relative(params.stateDir, candidate))) {
          snapshots.push(await readLegacySourceSnapshot(stateRoot, params.stateDir, candidate));
        }
      }
    }
    const snapshot = snapshots[0];
    if (!snapshot) {
      return undefined;
    }
    if (snapshots.some((other) => other.sha256 !== snapshot.sha256)) {
      throw new Error("Legacy exec approvals source and interrupted claim disagree.");
    }
    const decision = decideLegacyExecApprovals({
      ...(params.facts ?? { canonical: undefined, receipt: null }),
      snapshot,
      emptyStub: emptyLegacyFile(snapshot),
    });
    if (!decision.removeSource) {
      return retainLegacyExecApprovals(
        sourcePath,
        decision.legacy.ok ? "legacy-exec-approvals-conflict" : "legacy-exec-approvals-invalid",
      );
    }
    return undefined;
  } catch {
    return retainLegacyExecApprovals(sourcePath, "legacy-exec-approvals-unreadable");
  }
}

async function decideAndRecordMigration(params: {
  env: NodeJS.ProcessEnv;
  sourcePath: string;
  snapshot: LegacySourceSnapshot;
  emptyStub?: ArchivedEmptyLegacy;
}): Promise<{
  message: string;
  removeSource: boolean;
  sourceKey: string;
  decision: MigrationDecision;
}> {
  const source = await openOpenClawStateDatabaseForDoctor({ env: params.env });
  const capturedLegacyFile =
    params.emptyStub?.file ?? (params.snapshot.legacy.ok ? params.snapshot.legacy.value : null);
  using credentials =
    capturedLegacyFile?.socket?.path || capturedLegacyFile?.socket?.token
      ? await openClientCredentialCustodyAsync(params.env, { createIfMissing: true })
      : undefined;
  const sourceKey = resolveLegacyMigrationSourceKey("exec-approvals-json", params.sourcePath);
  const runId = `${sourceKey}:${params.snapshot.sha256.slice(0, 16)}`;
  const now = Date.now();
  const write = () =>
    runOpenClawStateWriteTransaction(
      ({ db }) => {
        const canonical = readExecApprovalsConfigRow(db);
        const { legacy, legacyFile, decision, removeSource } = decideLegacyExecApprovals({
          canonical,
          receipt: readLegacyMigrationReceiptFromDatabase(db, sourceKey),
          snapshot: params.snapshot,
          emptyStub: params.emptyStub?.file,
        });
        if (
          legacyFile &&
          (decision === "legacy-imported" || decision === "invalid-canonical-repaired")
        ) {
          // First-writer-wins preserves a socket issued during an interrupted import.
          if (legacyFile.socket?.path || legacyFile.socket?.token) {
            if (!credentials) {
              throw new Error("Local client credential custody is unavailable.");
            }
            credentials.run({
              kind: "socket.ensure",
              fallback: {
                socket_key: "current",
                socket_path: legacyFile.socket.path ?? null,
                socket_token: legacyFile.socket.token ?? null,
                updated_at_ms: now,
              },
            });
          }
          writeExecApprovalsConfigRow({
            db,
            file: legacyFile,
            raw: serializeExecApprovals(legacyFile),
            now,
          });
        }

        const reportJson = JSON.stringify({
          source: MIGRATION_KIND,
          target: TARGET_TABLE,
          decision,
          sourceSha256: params.snapshot.sha256,
          sourceValid: legacyFile !== null,
          ...(params.emptyStub ? { archivePath: params.emptyStub.archivePath } : {}),
          importedRecordCount:
            decision === "legacy-imported" || decision === "invalid-canonical-repaired" ? 1 : 0,
          preservedSqliteRecordCount:
            canonical &&
            decision !== "legacy-imported" &&
            decision !== "invalid-canonical-repaired" &&
            decision !== "malformed-legacy-preserved"
              ? 1
              : 0,
          removesSource: removeSource,
        });
        recordLegacyMigrationReceipt(db, {
          sourceKey,
          migrationKind: MIGRATION_KIND,
          sourcePath: params.sourcePath,
          targetTable: TARGET_TABLE,
          sourceSha256: params.snapshot.sha256,
          sourceSizeBytes: params.snapshot.size,
          sourceRecordCount: legacyFile && decision !== "empty-legacy-retired" ? 1 : 0,
          runId,
          now,
          reportJson,
          upsert: true,
        });
        const message = removeSource
          ? decisionMessages[decision]
          : legacy.ok
            ? "Conflicting legacy exec approvals remain"
            : `Invalid legacy exec approvals (${legacy.error})`;
        return { message, removeSource, sourceKey, decision };
      },
      { env: params.env },
      { operationLabel: "state-migration.exec-approvals" },
    );
  if (isPostgresSqlConnection(source.db)) {
    return credentials
      ? await runUpdateSqliteMigrationAsync(credentials.database, credentials.path, write, {
          retainExclusive: true,
        })
      : write();
  }
  return await runUpdateSqliteMigrationAsync(source.db, source.path, write, {
    companions: credentials ? [credentials] : [],
  });
}

const decisionMessages: Record<MigrationDecision, string> = {
  "empty-legacy-retired": "Archived empty legacy exec approvals without changing SQLite policy.",
  "legacy-imported": "Imported legacy exec approvals policy and local socket credentials.",
  "invalid-canonical-repaired":
    "Replaced an invalid SQLite exec approvals row with validated legacy state.",
  "canonical-preserved": "Preserved byte-identical canonical SQLite exec approvals.",
  "malformed-legacy-preserved": "Preserved malformed legacy exec approvals for operator recovery.",
  "receipt-authoritative": "Completed cleanup for previously imported legacy exec approvals.",
};

async function migrateWithExclusiveStateOwnership(params: {
  detected: LegacyExecApprovalsDetection;
  stateRoot: Root;
  stateDir: string;
  env: NodeJS.ProcessEnv;
}): Promise<MigrationMessages> {
  const sourcePath = params.detected.sourcePath;
  const source = new LegacyMigrationSourceClaim<LegacySourceSnapshot>({
    stateRoot: params.stateRoot,
    stateDir: params.stateDir,
    sourcePath,
    label: "exec approvals",
    includeFilePath: false,
    claimSuffix: DOCTOR_CLAIM_SUFFIX,
    readSnapshot: (snapshotPath) =>
      readLegacySourceSnapshot(params.stateRoot, params.stateDir, snapshotPath),
  });
  try {
    await source.recover("legacy exec approvals source and interrupted claim both exist");
  } catch (error) {
    return {
      changes: [],
      warnings: [`Failed recovering a legacy exec approvals Doctor claim: ${String(error)}`],
    };
  }
  if (!(await source.exists())) {
    return { changes: [], warnings: [] };
  }

  let snapshot: LegacySourceSnapshot;
  try {
    snapshot = await source.read();
  } catch (error) {
    return { changes: [], warnings: [`Failed reading legacy exec approvals: ${String(error)}`] };
  }

  try {
    await source.verify(snapshot, "legacy exec approvals changed after migration loaded them");
    await source.claim({
      snapshot,
      mismatchMessage: "legacy exec approvals changed before migration could claim them",
    });
  } catch (error) {
    const restoreError = await source.restore();
    return {
      changes: [],
      warnings: [
        `Failed claiming legacy exec approvals: ${String(error)}${restoreError ? `; restore failure: ${restoreError}` : ""}`,
      ],
    };
  }

  let result: Awaited<ReturnType<typeof decideAndRecordMigration>>;
  let emptyStub: ArchivedEmptyLegacy | undefined;
  try {
    const file = emptyLegacyFile(snapshot);
    if (file) {
      const archiveSuffix = `.migrated.${snapshot.sha256}.${randomUUID()}`;
      const archivePath = `${sourcePath}${archiveSuffix}`;
      // Keep exact bytes before retirement; a fresh no-clobber backup lets retries
      // recover even when an earlier archive write was interrupted.
      await params.stateRoot.create(
        `${source.sourceRelativePath}${archiveSuffix}`,
        snapshot.buffer,
        { mode: 0o600 },
      );
      const archived = await readLegacySourceSnapshot(
        params.stateRoot,
        params.stateDir,
        archivePath,
      );
      if (archived.sha256 !== snapshot.sha256) {
        throw new Error("legacy exec approvals archive differs from the claimed source");
      }
      emptyStub = {
        archivePath,
        file,
      };
    }
    result = await decideAndRecordMigration({
      env: params.env,
      sourcePath,
      snapshot,
      emptyStub,
    });
  } catch (error) {
    const restoreError = await source.restore();
    return {
      changes: [],
      warnings: [
        `Failed migrating legacy exec approvals: ${String(error)}${restoreError ? `; restore failure: ${restoreError}` : ""}`,
      ],
    };
  }

  if (!result.removeSource) {
    const restoreError = await source.restore();
    return {
      changes: [],
      warnings: [
        `${result.message}${restoreError ? ` Claim restore failed: ${restoreError}` : ""}`,
      ],
      // Canonical SQLite policy stays in force and the source is retained, so
      // this conflict cannot block startup or later independent repairs.
      ...(!restoreError && result.decision === "canonical-preserved"
        ? { warningDisposition: "recoverable" as const }
        : {}),
    };
  }

  try {
    await source.remove({
      sourceReappearedMessage: "legacy exec approvals reappeared during migration cleanup",
      remainingMessage: "legacy exec approvals remain after migration cleanup",
    });
  } catch (error) {
    return {
      changes: [],
      warnings: [`Legacy exec approvals cleanup failed: ${String(error)}`],
    };
  }

  const warnings: string[] = [];
  try {
    markLegacyMigrationSourceRemoved(
      result.sourceKey,
      params.env,
      "state-migration.exec-approvals.receipt",
    );
  } catch (error) {
    warnings.push(
      `Legacy exec approvals were removed, but their receipt could not be finalized: ${String(error)}`,
    );
  }
  return {
    changes: [result.message],
    warnings,
    notices: [
      ...(emptyStub ? [`Archived empty legacy exec approvals at ${emptyStub.archivePath}.`] : []),
      "Removed retired exec approvals JSON after recording its migration decision.",
    ],
  };
}

/** Import or retire the old file under exclusive state ownership. */
export async function migrateLegacyExecApprovals(params: {
  detected?: LegacyExecApprovalsDetection;
  stateDir: string;
  env?: NodeJS.ProcessEnv;
}): Promise<MigrationMessages> {
  const detected = params.detected;
  if (!detected?.hasLegacy) {
    // Doctor still reports a conflict it already retained, without replanning it.
    return detected?.retainedWarning
      ? { changes: [], warnings: [detected.retainedWarning], warningDisposition: "recoverable" }
      : { changes: [], warnings: [] };
  }
  let canonicalRepair: MigrationMessages = { changes: [], warnings: [] };
  const result = await withLegacyMigrationStateLock({
    stateDir: params.stateDir,
    env: params.env,
    label: "legacy exec approvals",
    releaseLabel: "Exec approvals",
    errorLabel: "Failed reading legacy exec approvals",
    retryGuidance: `Stop the Gateway and node hosts holding ${params.stateDir}.`,
    run: async (env) => {
      const stateRoot = await root(params.stateDir, {
        allowDrvfsRenameRecovery: true,
        hardlinks: "reject",
        maxBytes: MAX_LEGACY_EXEC_APPROVALS_BYTES,
        symlinks: "reject",
      });
      const legacyResult = await migrateWithExclusiveStateOwnership({
        ...params,
        detected,
        env,
        stateRoot,
      });
      canonicalRepair = await repairLegacySqliteExecApprovals(env);
      return legacyResult;
    },
  });
  if (result.changes.length > 0) {
    return {
      ...result,
      changes: [...canonicalRepair.changes, ...result.changes],
      notices: [...(canonicalRepair.notices ?? []), ...(result.notices ?? [])],
    };
  }
  const retainedPaths = [
    detected.sourcePath,
    `${detected.sourcePath}${DOCTOR_CLAIM_SUFFIX}`,
  ].filter(pathMayExistSync);
  return {
    ...result,
    changes: canonicalRepair.changes,
    notices: [...(canonicalRepair.notices ?? []), ...(result.notices ?? [])],
    warnings: result.warnings.map(
      (problem) =>
        new ExecApprovalsMigrationRequiredError(
          retainedPaths.join(", ") || detected.sourcePath,
          "doctor",
          problem,
        ).message,
    ),
  };
}
