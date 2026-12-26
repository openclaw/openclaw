import { createHash, randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { root, type Root } from "@openclaw/fs-safe";
import { getFsSafeNativeStatus } from "@openclaw/fs-safe/config";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { err, ok } from "@openclaw/normalization-core/result";
import { z } from "zod";
import {
  withExistingOpenClawStateDatabaseArtifactPreservingReadOnly,
  withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync,
} from "../state/openclaw-state-db-readonly.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import {
  openOpenClawStateDatabaseForDoctor,
  runOpenClawStateWriteTransaction,
} from "../state/openclaw-state-db.js";
import { openClientCredentialCustodyAsync } from "./client-credential-store.js";
import { isErrno } from "./errno.js";
import {
  normalizeExecApprovalsInternal,
  parseLegacyExecApprovals,
  parsePersistedExecApprovals,
  tryParsePersistedExecApprovals,
  resolveExecApprovalsPath,
} from "./exec-approvals-config.js";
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
import type { LegacyExecApprovalsDetection } from "./state-migrations.exec-approvals.types.js";
import { withLegacyMigrationStateLock } from "./state-migrations.lock.js";
import { recordStartupMigrationWarnings } from "./state-migrations.messages.js";
import { inspectLegacyMigrationLinkedMove } from "./state-migrations.no-replace-move.js";
import {
  markLegacyMigrationSourceRemoved,
  readLegacyMigrationReceiptFromDatabase,
  recordLegacyMigrationReceipt,
  resolveLegacyMigrationSourceKey,
  type LegacyMigrationReceipt,
} from "./state-migrations.receipts.js";
import {
  LegacyMigrationSourceClaim,
  legacyMigrationSourceOrClaimMayExist,
  readLegacyMigrationSourceSnapshot,
  type LegacyMigrationSourceSnapshot,
} from "./state-migrations.source-snapshot.js";
import type { MigrationMessages } from "./state-migrations.types.js";
import { runUpdateSqliteMigrationAsync } from "./update-doctor-migration-context.js";

export const DOCTOR_CLAIM_SUFFIX = ".doctor-importing";
export const MAX_LEGACY_EXEC_APPROVALS_BYTES = 4 * 1024 * 1024;
const MIGRATION_KIND = "legacy-exec-approvals-json";
const TARGET_TABLE = "exec_approvals_config";
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

type LegacySourceSnapshot = Omit<LegacyMigrationSourceSnapshot, "raw"> & {
  raw: string | null;
  legacy: ReturnType<typeof parseLegacyExecApprovals>;
};

const emptyLegacyExecApprovalsSchema = z.strictObject({
  version: z.literal(1).optional(),
  defaults: z.strictObject({}),
  agents: z.strictObject({}),
  socket: z.strictObject({ path: z.string().optional(), token: z.string().optional() }).optional(),
});

type ArchivedEmptyLegacy = { file: ExecApprovalsFile; archivePath: string };

type MigrationDecision =
  | "empty-legacy-retired"
  | "canonical-preserved"
  | "invalid-canonical-repaired"
  | "legacy-imported"
  | "malformed-legacy-preserved"
  | "receipt-authoritative";

type LegacyExecApprovalsFacts = {
  canonical: ReturnType<typeof readExecApprovalsConfigRow>;
  receipt: LegacyMigrationReceipt | null;
};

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

function normalizeLegacyNullableUsageMetadata(raw: string): string {
  const parsed = safeParseJsonRecord(raw);
  if (!parsed || !isRecord(parsed.agents)) {
    return raw;
  }

  let changed = false;
  for (const agent of Object.values(parsed.agents)) {
    if (!isRecord(agent) || !Array.isArray(agent.allowlist)) {
      continue;
    }
    for (const entry of agent.allowlist) {
      if (!isRecord(entry)) {
        continue;
      }
      for (const key of ["lastUsedAt", "lastUsedCommand"]) {
        if (entry[key] === null) {
          delete entry[key];
          changed = true;
        }
      }
    }
  }
  return changed ? JSON.stringify(parsed) : raw;
}

export function detectLegacyExecApprovals(params: {
  stateDir: string;
  doctorOnlyStateMigrations?: boolean;
}): LegacyExecApprovalsDetection {
  const env = { ...process.env, OPENCLAW_STATE_DIR: params.stateDir };
  const sourcePath = resolveExecApprovalsPath(env);
  const sourcePresent = legacyMigrationSourceOrClaimMayExist(sourcePath, DOCTOR_CLAIM_SUFFIX);
  return {
    sourcePath,
    preview: "- Exec approvals: normalize legacy policy into canonical SQLite state",
    hasLegacy:
      params.doctorOnlyStateMigrations === true &&
      (sourcePresent || hasLegacySqliteExecApprovals(env)),
  };
}

export async function detectStartupLegacyExecApprovals(params: {
  stateDir: string;
  env: NodeJS.ProcessEnv;
}): Promise<LegacyExecApprovalsDetection> {
  const { stateDir, env } = params;
  const detected = detectLegacyExecApprovals({ stateDir, doctorOnlyStateMigrations: true });
  const { sourcePath } = detected;
  if (
    !detected.hasLegacy ||
    !pathMayExistSync(sourcePath) ||
    pathMayExistSync(`${sourcePath}${DOCTOR_CLAIM_SUFFIX}`)
  ) {
    return detected;
  }
  try {
    const facts = await withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync(
      ({ db }) => readLegacyExecApprovalsPreparationFacts(db, sourcePath),
      { env },
    );
    if (
      !facts?.canonical ||
      !parsePersistedExecApprovals(facts.canonical.raw_json).ok ||
      !facts.receipt ||
      facts.receipt.removedSource ||
      safeParseJsonRecord(facts.receipt.reportJson)?.decision !== "canonical-preserved"
    ) {
      return detected;
    }
    const stateRoot = await root(stateDir, {
      maxBytes: MAX_LEGACY_EXEC_APPROVALS_BYTES,
      hardlinks: "reject",
      symlinks: "reject",
    });
    const snapshot = await readLegacyExecApprovalsSourceSnapshot(stateRoot, stateDir, sourcePath);
    if (snapshot.sha256 === facts.receipt.sourceSha256) {
      const decision = decideLegacyExecApprovals({
        ...facts,
        snapshot,
        emptyStub: emptyLegacyFile(snapshot),
      });
      if (decision.decision === "canonical-preserved" && !decision.removeSource) {
        return { ...detected, hasLegacy: false };
      }
    }
  } catch {
    return detected;
  }
  return detected;
}

export async function readLegacyExecApprovalsSourceSnapshot(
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

function decodeLegacySourceSnapshot(snapshot: LegacyMigrationSourceSnapshot): LegacySourceSnapshot {
  let raw: string | null = null;
  try {
    raw = utf8Decoder.decode(snapshot.buffer);
  } catch {}
  const legacy =
    raw === null
      ? err<never, string>("invalid UTF-8 encoding")
      : parseLegacyExecApprovals(normalizeLegacyNullableUsageMetadata(raw));
  return { ...snapshot, raw, legacy };
}

function emptyLegacyFile(snapshot: LegacySourceSnapshot): ExecApprovalsFile | undefined {
  const parsed = emptyLegacyExecApprovalsSchema.safeParse(
    snapshot.raw === null ? null : safeParseJsonRecord(snapshot.raw),
  );
  return parsed.success
    ? normalizeExecApprovalsInternal({ ...parsed.data, version: 1 })
    : undefined;
}

function decideLegacyExecApprovals(
  params: LegacyExecApprovalsFacts & {
    snapshot: LegacySourceSnapshot;
    emptyStub?: ExecApprovalsFile;
  },
) {
  const legacy = params.emptyStub
    ? ok<ExecApprovalsFile, string>(params.emptyStub)
    : params.snapshot.legacy;
  const legacyFile = legacy.ok ? legacy.value : null;
  const canonicalPolicy = params.canonical
    ? parseLegacyExecApprovals(params.canonical.raw_json)
    : null;
  const canonicalFile = canonicalPolicy?.ok ? canonicalPolicy.value : null;
  let receiptImportedSameSource = false;
  if (params.receipt?.sourceSha256 === params.snapshot.sha256) {
    try {
      const report = JSON.parse(params.receipt.reportJson) as { decision?: unknown };
      receiptImportedSameSource =
        report.decision === "legacy-imported" ||
        report.decision === "invalid-canonical-repaired" ||
        report.decision === "receipt-authoritative";
    } catch {}
  }
  let decision: MigrationDecision;
  let removeSource = false;
  if (
    params.emptyStub &&
    (params.canonical || (!legacyFile?.socket?.path && !legacyFile?.socket?.token))
  ) {
    decision = "empty-legacy-retired";
    removeSource = true;
  } else if (!legacyFile || params.snapshot.raw === null) {
    decision = "malformed-legacy-preserved";
  } else if (receiptImportedSameSource && canonicalFile) {
    decision = "receipt-authoritative";
    removeSource = true;
  } else if (!params.canonical || !canonicalFile) {
    decision = params.canonical ? "invalid-canonical-repaired" : "legacy-imported";
    removeSource = true;
  } else {
    decision = "canonical-preserved";
    removeSource = params.canonical.raw_json === params.snapshot.raw;
  }
  return { legacy, legacyFile, decision, removeSource };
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

export async function readRetainedLegacyExecApprovals(params: {
  stateDir: string;
  env: NodeJS.ProcessEnv;
}) {
  const sourcePath = resolveExecApprovalsPath(params.env);
  const claimPath = `${sourcePath}${DOCTOR_CLAIM_SUFFIX}`;
  try {
    await lstat(params.stateDir);
  } catch (error) {
    if (isErrno(error) && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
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
        snapshots.push(
          await readLegacyExecApprovalsSourceSnapshot(stateRoot, params.stateDir, candidate),
        );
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
  return snapshot;
}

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
    const snapshot = await readRetainedLegacyExecApprovals(params);
    if (!snapshot) {
      return undefined;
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
  canonicalArchivePath?: string;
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
    !params.canonicalArchivePath &&
    (capturedLegacyFile?.socket?.path || capturedLegacyFile?.socket?.token)
      ? await openClientCredentialCustodyAsync(params.env, { createIfMissing: true })
      : undefined;
  const sourceKey = resolveLegacyMigrationSourceKey("exec-approvals-json", params.sourcePath);
  const runId = `${sourceKey}:${params.snapshot.sha256.slice(0, 16)}`;
  const now = Date.now();
  const write = () =>
    runOpenClawStateWriteTransaction(
      ({ db }) => {
        const canonical = readExecApprovalsConfigRow(db);
        const facts = decideLegacyExecApprovals({
          canonical,
          receipt: readLegacyMigrationReceiptFromDatabase(db, sourceKey),
          snapshot: params.snapshot,
          emptyStub: params.emptyStub?.file,
        });
        const { legacy, legacyFile } = facts;
        let { decision, removeSource } = facts;
        if (params.canonicalArchivePath) {
          if (!canonical || !tryParsePersistedExecApprovals(canonical.raw_json)) {
            throw new Error(
              "Cannot keep current exec approvals: a valid canonical SQLite policy is required.",
            );
          }
          decision = "canonical-preserved";
          removeSource = true;
        }
        if (
          legacyFile &&
          (decision === "legacy-imported" || decision === "invalid-canonical-repaired")
        ) {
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
          ...(params.canonicalArchivePath || params.emptyStub
            ? { archivePath: params.canonicalArchivePath ?? params.emptyStub?.archivePath }
            : {}),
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
          ? params.canonicalArchivePath
            ? "Preserved current SQLite exec approvals and archived the legacy file."
            : decisionMessages[decision]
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
  keepCanonical?: boolean;
}): Promise<MigrationMessages> {
  if (params.keepCanonical) {
    const canonical = withExistingOpenClawStateDatabaseArtifactPreservingReadOnly(
      ({ db }) => (tableExists(db, TARGET_TABLE) ? readExecApprovalsConfigRow(db) : undefined),
      { env: params.env },
    );
    if (!canonical || !tryParsePersistedExecApprovals(canonical.raw_json)) {
      throw new Error(
        "Cannot keep current exec approvals: a valid canonical SQLite policy is required.",
      );
    }
  }
  const sourcePath = params.detected.sourcePath;
  const source = new LegacyMigrationSourceClaim<LegacySourceSnapshot>({
    stateRoot: params.stateRoot,
    stateDir: params.stateDir,
    sourcePath,
    label: "exec approvals",
    includeFilePath: false,
    claimSuffix: DOCTOR_CLAIM_SUFFIX,
    readSnapshot: (snapshotPath) =>
      readLegacyExecApprovalsSourceSnapshot(params.stateRoot, params.stateDir, snapshotPath),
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
  let canonicalArchivePath: string | undefined;
  let preservedArchivePath: string | undefined;
  try {
    const file = emptyLegacyFile(snapshot);
    if (file || params.keepCanonical) {
      const archiveSuffix = `.migrated.${snapshot.sha256}.${randomUUID()}`;
      const archivePath = `${sourcePath}${archiveSuffix}`;
      try {
        await params.stateRoot.create(
          `${source.sourceRelativePath}${archiveSuffix}`,
          snapshot.buffer,
          { mode: 0o600, private: true },
        );
      } catch (error) {
        if (
          process.platform === "darwin" &&
          error instanceof FsSafeError &&
          error.code === "helper-unavailable"
        ) {
          const status = await getFsSafeNativeStatus();
          throw new Error(
            `Private legacy approvals archives require native macOS ACL inspection. ${error.message} ${status.guidance ?? ""} Start a fresh process and retry the same Doctor or approvals reconciliation command; preserve the retained source.`,
            { cause: error },
          );
        }
        throw error;
      }
      preservedArchivePath = archivePath;
      const archived = await readLegacyExecApprovalsSourceSnapshot(
        params.stateRoot,
        params.stateDir,
        archivePath,
      );
      if (archived.sha256 !== snapshot.sha256) {
        throw new Error("legacy exec approvals archive differs from the claimed source");
      }
      if (params.keepCanonical) {
        canonicalArchivePath = archivePath;
      } else if (file) {
        emptyStub = { archivePath, file };
      }
    }
    result = await decideAndRecordMigration({
      env: params.env,
      sourcePath,
      snapshot,
      emptyStub,
      canonicalArchivePath,
    });
  } catch (error) {
    const restoreError = await source.restore();
    return {
      changes: [],
      warnings: [
        `Failed migrating legacy exec approvals: ${String(error)}${restoreError ? `; restore failure: ${restoreError}` : ""}${preservedArchivePath ? `; recovery archive preserved at ${preservedArchivePath}` : ""}`,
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
      ...(canonicalArchivePath
        ? [`Archived legacy exec approvals at ${canonicalArchivePath}.`]
        : []),
      ...(emptyStub ? [`Archived empty legacy exec approvals at ${emptyStub.archivePath}.`] : []),
      "Removed retired exec approvals JSON after recording its migration decision.",
    ],
  };
}

export async function migrateLegacyExecApprovals(params: {
  detected?: LegacyExecApprovalsDetection;
  stateDir: string;
  env?: NodeJS.ProcessEnv;
  keepCanonical?: boolean;
}): Promise<MigrationMessages> {
  const detected = params.detected;
  if (!detected?.hasLegacy) {
    return { changes: [], warnings: [] };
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
      if (!params.keepCanonical) {
        canonicalRepair = await repairLegacySqliteExecApprovals(env);
      }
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
