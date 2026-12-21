import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sameFileIdentity } from "@openclaw/fs-safe/advanced";
import { z } from "zod";
import { createConfigIO } from "../config/io.factory.js";
import { createConfigReadError, isConfigReadFailure } from "../config/io.invalid-config.js";
import { resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { sha256FileSync } from "../infra/crypto-digest.js";
import { resolveDatabaseEngineSelection } from "../infra/database-engine/config.js";
import { withDatabaseEngineSelection } from "../infra/database-engine/context.js";
import { readBackupEngine } from "../infra/database-engine/physical-store.js";
import {
  listDatabaseEngineStores,
  selectDatabaseEngine,
} from "../infra/database-engine/registry.js";
import {
  ensureDurableDirectory,
  publishFileExclusive,
  publishFileNoClobber,
  requireDirectorySync,
  syncDirectorySync,
} from "../infra/directory-durability.js";
import { isMissingPathError } from "../infra/errno.js";
import { readActiveGatewayLockIdentity } from "../infra/gateway-lock.js";
import type { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { isPathStrictlyInside } from "../infra/path-guards.js";
import { createPrivateSqliteTempDirectorySync } from "../infra/sqlite-private-directory.js";
import {
  captureGatewayOwnerSchema,
  gatewayReleaseProofSchema,
  isForwardGatewayLeaseRenewal,
} from "../infra/update-postgres-gateway-release.js";
import { PostgresRecoveryDatabaseMismatchError } from "../snapshot/database-backup-errors.js";
import {
  clonePostgresUpgrade,
  fingerprintPostgresBackup,
  fingerprintPostgresUpdate,
  refreshPostgresUpdateRecovery,
  readPostgresBackupFamily,
  retirePostgresUpgrade,
} from "../snapshot/database-backup.js";
import { getOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import { maintenanceOwnerHasSourceCustody } from "../state/openclaw-state-maintenance-context.js";
import { isUpgradeRestorePath } from "../state/state-upgrade-databases.js";
import { readStateUpgradeRestoreManifest } from "../state/state-upgrade-restore-manifest.js";
import {
  anchorName,
  directory,
  openCloneReceipt,
  openExistingCloneReceipt,
  readCreatingClones,
  receiptFile,
} from "./postgres-clone-receipt.js";

export class PreparedPostgresRecoveryRetainedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PreparedPostgresRecoveryRetainedError";
  }
}

export class PreparedPostgresRecoveryUnavailableError extends Error {
  constructor(cause: unknown) {
    super(
      cause instanceof Error ? cause.message : "Required PostgreSQL recovery image is unavailable",
      { cause },
    );
    this.name = "PreparedPostgresRecoveryUnavailableError";
  }
}

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const captureSchema = z.object({
  run_id: z.string().min(1),
  source_path: z.string().refine((value) => path.isAbsolute(value) && !value.includes("\0")),
  anchor_name: z.string().regex(/^[a-f0-9]{64}\.sqlite$/u),
  source_generation: digest.nullable(),
  database_identity: digest,
  image_generation: digest.nullable(),
  anchor_sha256: digest,
  published_anchor_sha256: digest.nullable(),
  retired: z.union([z.literal(0), z.literal(1)]),
  owner_release: z.string().nullish(),
  refresh_metadata: z.union([z.literal(0), z.literal(1)]).nullable(),
});
type Capture = z.infer<typeof captureSchema>;

const replacementSchema = captureSchema
  .pick({
    run_id: true,
    source_path: true,
    database_identity: true,
    anchor_sha256: true,
    retired: true,
  })
  .extend({ anchor_name: z.string().regex(/^retained-[a-f0-9]{64}\.sqlite$/u) });
type Replacement = z.infer<typeof replacementSchema>;
const publicationIdentitySchema = captureSchema.pick({
  run_id: true,
  source_path: true,
  database_identity: true,
  anchor_sha256: true,
});
const publicationSchema = publicationIdentitySchema.extend({
  anchor_path: z.string().refine((value) => path.isAbsolute(value) && !value.includes("\0")),
  source_anchor_sha256: digest,
});
type Publication = z.infer<typeof publicationSchema>;

function readPublications(releaseRoot: string, runId: string): Publication[] {
  const file = receiptFile(releaseRoot);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) {
    return [];
  }
  using db = openExistingCloneReceipt({ releaseRoot, runId });
  return db
    .prepare("SELECT * FROM published_postgres_recovery")
    .all()
    .map((row) => {
      const publication = publicationSchema.parse(row);
      if (publication.run_id !== runId) {
        throw new Error("Published PostgreSQL recovery receipt does not match this update");
      }
      return publication;
    });
}

function allPostgres(config: OpenClawConfig): boolean {
  return listDatabaseEngineStores()
    .filter((store) => store.postgres)
    .every((store) => selectDatabaseEngine(store, config) === "postgres");
}

function readCaptures(releaseRoot: string, runId: string, sourcePath?: string): Capture[] {
  const file = receiptFile(releaseRoot);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) {
    return [];
  }
  using db = openExistingCloneReceipt({ releaseRoot, runId });
  const rows =
    sourcePath === undefined
      ? db.prepare("SELECT * FROM prepared_postgres_recovery").all()
      : db
          .prepare("SELECT * FROM prepared_postgres_recovery WHERE source_path = ?")
          .all(sourcePath);
  return rows.map((row) => {
    const capture = captureSchema.parse(row);
    if (
      capture.run_id !== runId ||
      capture.anchor_name !== anchorName(capture.source_path) ||
      (sourcePath !== undefined && capture.source_path !== sourcePath)
    ) {
      throw new Error("Prepared PostgreSQL recovery receipt does not match this update");
    }
    return capture;
  });
}

function readReplacements(releaseRoot: string, runId: string): Replacement[] {
  const file = receiptFile(releaseRoot);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) {
    return [];
  }
  using db = openExistingCloneReceipt({ releaseRoot, runId });
  const rows = db.prepare("SELECT * FROM replaced_postgres_recovery").all();
  return rows.map((row) => {
    const replacement = replacementSchema.parse(row);
    if (
      replacement.anchor_name !== `retained-${replacement.anchor_sha256}.sqlite` ||
      replacement.run_id !== runId
    ) {
      throw new Error("Replaced PostgreSQL recovery receipt does not match this update");
    }
    return replacement;
  });
}

async function readOptionalFingerprint<T>(
  read: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T | undefined> {
  try {
    const result = await read();
    signal?.throwIfAborted();
    return result;
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}

function isEmptyPreparedRecoveryReceipt(
  releaseRoot: string,
  db: ReturnType<typeof openExistingCloneReceipt>,
): boolean {
  const entries = fs.readdirSync(directory(releaseRoot));
  return (
    entries.length === 1 &&
    entries[0] === "receipts.sqlite" &&
    [
      "creating_postgres_recovery",
      "prepared_postgres_recovery",
      "published_postgres_recovery",
      "replaced_postgres_recovery",
    ].every((table) => db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get() === undefined)
  );
}

export async function ensurePreparedPostgresRecoveryReceipt(params: {
  releaseRoot: string;
  runId: string;
}): Promise<void> {
  using db = await openCloneReceipt({ ...params, kind: "prepared" });
  if (!isEmptyPreparedRecoveryReceipt(params.releaseRoot, db)) {
    throw new Error("Prepared PostgreSQL recovery directory already exists");
  }
}

async function readCaptureOwner(
  sourcePath: string,
  env: NodeJS.ProcessEnv | undefined,
  signal?: AbortSignal,
) {
  if (!env || path.basename(sourcePath) !== "openclaw.sqlite") {
    return undefined;
  }
  try {
    const stateDir = await fs.promises.realpath(resolveStateDir(env));
    if (
      sourcePath !== path.join(stateDir, "state", "openclaw.sqlite") ||
      (await fs.promises.realpath(sourcePath)) !== sourcePath
    ) {
      return undefined;
    }
    const lock = await readActiveGatewayLockIdentity({
      env,
      signal,
      timeoutMs: 5000,
      requireInspection: true,
      includeEmbedded: true,
    });
    if (lock?.role === "gateway" && lock.stateDir === stateDir) {
      return captureGatewayOwnerSchema.safeParse(lock).data;
    }
  } catch {
    signal?.throwIfAborted();
  }
  return undefined;
}

export async function preparePostgresRecovery(params: {
  env?: NodeJS.ProcessEnv;
  releaseRoot: string;
  runId: string;
  sourcePaths: readonly string[];
  config: OpenClawConfig;
  signal?: AbortSignal;
  assertCurrent?: () => void;
}): Promise<{ prepared: number; changed: number }> {
  const assertCurrent = () => {
    params.signal?.throwIfAborted();
    params.assertCurrent?.();
  };
  assertCurrent();
  const sourcePaths = [...new Set(params.sourcePaths.map((source) => path.resolve(source)))];
  const root = directory(params.releaseRoot);
  await ensurePreparedPostgresRecoveryReceipt(params);
  using db = openExistingCloneReceipt(params);
  assertCurrent();
  if (!allPostgres(params.config) || sourcePaths.length === 0) {
    return { prepared: 0, changed: 0 };
  }
  for (const sourcePath of sourcePaths) {
    if (readBackupEngine(sourcePath).engine !== "postgres") {
      return { prepared: 0, changed: 0 };
    }
  }
  const saveClone = db.prepare(`INSERT INTO prepared_postgres_recovery
    (run_id, source_path, anchor_name, database_identity, anchor_sha256)
    VALUES (?, ?, ?, ?, ?)`);
  const supportsRelease = Boolean(
    db
      .prepare(
        "SELECT 1 FROM pragma_table_info('prepared_postgres_recovery') WHERE name='owner_release'",
      )
      .get(),
  );
  const sealClone = db.prepare(`UPDATE prepared_postgres_recovery
    SET source_generation = ?, image_generation = ?, refresh_metadata = ?${supportsRelease ? ", owner_release = ?" : ""}
    WHERE run_id = ? AND source_path = ? AND database_identity = ? AND anchor_sha256 = ? AND retired = 0 AND source_generation IS NULL AND image_generation IS NULL`);
  let prepared = 0;
  let changed = 0;
  for (const sourcePath of sourcePaths) {
    assertCurrent();
    const name = anchorName(sourcePath);
    const anchor = path.join(root, name);
    const owner = supportsRelease
      ? await readCaptureOwner(sourcePath, params.env, params.signal)
      : undefined;
    assertCurrent();
    const fingerprintSource = () =>
      owner
        ? fingerprintPostgresUpdate(sourcePath, params.config, params.signal, false, owner)
        : fingerprintPostgresUpdate(sourcePath, params.config, params.signal);
    const before = await readOptionalFingerprint(fingerprintSource, params.signal);
    assertCurrent();
    if (!before) {
      changed++;
      continue;
    }
    let needsCleanup = false;
    let creatingIdentity = before.databaseIdentity;
    let recorded = false;
    let recordedNamespace: string | undefined;
    let recordedAnchorDigest: string | undefined;
    const recordClone = (result: { namespace: string; databaseIdentity: string }) => {
      if (!recorded) {
        creatingIdentity = digest.parse(result.databaseIdentity);
        recordedAnchorDigest = sha256FileSync(anchor);
        db.exec("BEGIN IMMEDIATE");
        try {
          const confirmed = db
            .prepare(`DELETE FROM creating_postgres_recovery
            WHERE run_id = ? AND kind = 'prepared' AND namespace = ? AND source_path = ?
              AND anchor_name = ? AND database_identity = ? AND anchor_sha256 = ? AND retired = 0`)
            .run(
              params.runId,
              result.namespace,
              sourcePath,
              name,
              creatingIdentity,
              recordedAnchorDigest,
            );
          if (confirmed.changes !== 1) {
            throw new Error("Completed PostgreSQL clone does not match its creating receipt");
          }
          saveClone.run(params.runId, sourcePath, name, creatingIdentity, recordedAnchorDigest);
          db.exec("COMMIT");
          recorded = true;
          recordedNamespace = result.namespace;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      }
    };
    const retireUnverifiedClone = async () => {
      assertCurrent();
      if (
        !recorded ||
        !recordedAnchorDigest ||
        !fs.lstatSync(anchor).isFile() ||
        sha256FileSync(anchor) !== recordedAnchorDigest
      ) {
        throw new Error(
          "Prepared PostgreSQL clone anchor changed or is unrecorded; preserve it for inspection",
        );
      }
      assertCurrent();
      await retirePostgresUpgrade(
        anchor,
        params.config,
        sourcePaths,
        creatingIdentity,
        params.signal,
        { run_id: params.runId, anchor_sha256: recordedAnchorDigest },
      );
      db.prepare(`UPDATE prepared_postgres_recovery SET retired = 1
        WHERE run_id = ? AND source_path = ?`).run(params.runId, sourcePath);
      fs.unlinkSync(anchor);
      db.prepare("DELETE FROM prepared_postgres_recovery WHERE run_id = ? AND source_path = ?").run(
        params.runId,
        sourcePath,
      );
      assertCurrent();
    };
    try {
      try {
        const clone = await clonePostgresUpgrade(
          sourcePath,
          anchor,
          params.config,
          params.signal,
          before.databaseIdentity,
          recordClone,
          { releaseRoot: params.releaseRoot, runId: params.runId, kind: "prepared" },
        );
        recordClone(clone);
      } catch (error) {
        needsCleanup =
          recorded ||
          (fs.existsSync(anchor) &&
            !readCreatingClones(params.releaseRoot, params.runId).some(
              (intent) => intent.kind === "prepared" && intent.source_path === sourcePath,
            ));
        assertCurrent();
        throw error;
      }
      needsCleanup = true;
      assertCurrent();
      const after = await readOptionalFingerprint(fingerprintSource, params.signal);
      let captured =
        after &&
        (await readOptionalFingerprint(
          () => fingerprintPostgresUpdate(anchor, params.config, params.signal, true),
          params.signal,
        ));
      if (
        !after ||
        !captured ||
        !captured.imageGeneration ||
        before.databaseIdentity !== after.databaseIdentity ||
        captured.databaseIdentity !== after.databaseIdentity ||
        before.refreshMetadata !== after.refreshMetadata ||
        captured.refreshMetadata !== after.refreshMetadata
      ) {
        changed++;
        continue;
      }
      assertCurrent();
      const release =
        after.ownerRelease &&
        owner &&
        isDeepStrictEqual(owner, after.ownerRelease.owner) &&
        isDeepStrictEqual(owner, await readCaptureOwner(sourcePath, params.env, params.signal))
          ? after.ownerRelease
          : undefined;
      const sealedRelease =
        release?.agentRelease &&
        !isDeepStrictEqual(before.ownerRelease?.agentRelease, release.agentRelease)
          ? { owner: release.owner, afterReleaseGeneration: release.afterReleaseGeneration }
          : release;
      assertCurrent();
      if (
        before.generation !== after.generation &&
        !(
          release &&
          isDeepStrictEqual(before.ownerRelease, release) &&
          isForwardGatewayLeaseRenewal(before.renewal, after.renewal)
        )
      ) {
        changed++;
        continue;
      }
      if (captured.contents !== after.contents) {
        if (
          !owner ||
          !release ||
          !before.renewal ||
          !after.renewal ||
          !recordedAnchorDigest ||
          !recordedNamespace ||
          before.contents !== captured.contents ||
          !isDeepStrictEqual(before.ownerRelease, release) ||
          !isForwardGatewayLeaseRenewal(before.renewal, after.renewal)
        ) {
          changed++;
          continue;
        }
        assertCurrent();
        const imageGeneration = captured.imageGeneration;
        const onlineRequest = {
          sourceGeneration: after.generation,
          release,
          onlineRenewal: {
            before: before.renewal,
            after: after.renewal,
            beforeContents: before.contents,
            afterContents: after.contents,
            runId: params.runId,
            releaseRoot: params.releaseRoot,
            anchorSha256: recordedAnchorDigest,
            namespace: recordedNamespace,
          },
        };
        const refreshed = await readOptionalFingerprint(
          () =>
            refreshPostgresUpdateRecovery(
              sourcePath,
              anchor,
              params.config,
              after.databaseIdentity,
              imageGeneration,
              params.signal,
              onlineRequest,
            ),
          params.signal,
        );
        assertCurrent();
        if (!refreshed) {
          changed++;
          continue;
        }
        captured = await readOptionalFingerprint(
          () => fingerprintPostgresUpdate(anchor, params.config, params.signal, true),
          params.signal,
        );
        const latest = await readOptionalFingerprint(fingerprintSource, params.signal);
        if (
          !captured ||
          captured.imageGeneration !== refreshed ||
          captured.contents !== after.contents ||
          captured.databaseIdentity !== after.databaseIdentity ||
          captured.refreshMetadata !== after.refreshMetadata ||
          !isDeepStrictEqual(latest, after) ||
          !isDeepStrictEqual(owner, await readCaptureOwner(sourcePath, params.env, params.signal))
        ) {
          changed++;
          continue;
        }
        assertCurrent();
      }
      const sealed = sealClone.run(
        after.generation,
        captured.imageGeneration,
        after.refreshMetadata ? 1 : 0,
        ...(supportsRelease ? [sealedRelease ? JSON.stringify(sealedRelease) : null] : []),
        params.runId,
        sourcePath,
        after.databaseIdentity,
        sha256FileSync(anchor),
      );
      if (sealed.changes !== 1) {
        throw new Error("Prepared PostgreSQL clone receipt changed before verification");
      }
      needsCleanup = false;
      prepared++;
    } finally {
      if (needsCleanup) {
        await retireUnverifiedClone();
      }
    }
  }
  assertCurrent();
  return { prepared, changed };
}

export async function reusePreparedPostgresRecovery(params: {
  releaseRoot: string;
  runId: string;
  sourcePath: string;
  targetPath: string;
  config: OpenClawConfig;
}): Promise<boolean> {
  let capture: Capture | undefined;
  try {
    capture = readCaptures(params.releaseRoot, params.runId, params.sourcePath)[0];
  } catch {
    return false;
  }
  if (
    !capture ||
    capture.retired === 1 ||
    !capture.source_generation ||
    !capture.image_generation ||
    capture.refresh_metadata === null ||
    !allPostgres(params.config)
  ) {
    return false;
  }
  const scope = getOpenClawDatabaseMaintenanceScope();
  if (!scope?.ownsSchemaMaintenance) {
    throw new Error("Prepared PostgreSQL recovery requires exclusive maintenance ownership");
  }
  const assertCurrent = () => {
    scope.assertOwnerCurrent();
    scope.assertDatabaseAccess(params.sourcePath);
    if (!maintenanceOwnerHasSourceCustody(scope, params.sourcePath)) {
      throw new Error("Prepared PostgreSQL recovery requires drained source custody");
    }
  };
  assertCurrent();
  const anchor = path.join(directory(params.releaseRoot), capture.anchor_name);
  let reconcile;
  let refresh = false;
  try {
    if (
      sha256FileSync(anchor) !== capture.anchor_sha256 ||
      readBackupEngine(params.sourcePath).engine !== "postgres"
    ) {
      return false;
    }
    if (capture.refresh_metadata && capture.owner_release) {
      const proof = gatewayReleaseProofSchema.safeParse(JSON.parse(capture.owner_release)).data;
      if (
        !proof ||
        path.join(proof.owner.stateDir, "state", "openclaw.sqlite") !== params.sourcePath
      ) {
        return false;
      }
      reconcile = { sourceGeneration: capture.source_generation, release: proof };
      refresh = true;
    } else {
      const current = await fingerprintPostgresUpdate(
        params.sourcePath,
        params.config,
        scope.signal,
      );
      if (
        current.generation !== capture.source_generation ||
        current.databaseIdentity !== capture.database_identity ||
        current.refreshMetadata !== (capture.refresh_metadata === 1) ||
        (!current.refreshMetadata &&
          (await fingerprintPostgresBackup(
            anchor,
            params.config,
            undefined,
            scope.signal,
            capture.database_identity,
          )) !== capture.image_generation)
      ) {
        return false;
      }
      refresh = current.refreshMetadata;
    }
  } catch {
    return false;
  } finally {
    assertCurrent();
  }
  if (refresh) {
    let refreshed = false;
    try {
      const refreshedImage = await refreshPostgresUpdateRecovery(
        params.sourcePath,
        anchor,
        params.config,
        capture.database_identity,
        capture.image_generation,
        scope.signal,
        ...(reconcile ? ([reconcile] as const) : []),
      );
      if (refreshedImage !== false) {
        assertCurrent();
        const image = await fingerprintPostgresBackup(
          anchor,
          params.config,
          undefined,
          scope.signal,
          capture.database_identity,
        );
        assertCurrent();
        if (image !== refreshedImage) {
          return false;
        }
        using db = openExistingCloneReceipt(params);
        const updated = db
          .prepare(
            `UPDATE prepared_postgres_recovery SET image_generation = ?
             WHERE run_id = ? AND source_path = ? AND image_generation = ?`,
          )
          .run(image, params.runId, params.sourcePath, capture.image_generation);
        refreshed = updated.changes === 1;
      }
    } catch {}
    assertCurrent();
    if (!refreshed) {
      return false;
    }
  }
  await publishFileNoClobber(anchor, params.targetPath, {
    strategy: "link-or-copy",
    durability: "fail-closed",
  });
  assertCurrent();
  if (sha256FileSync(params.targetPath) !== capture.anchor_sha256) {
    throw new Error("Prepared PostgreSQL recovery anchor changed during publication");
  }
  return true;
}

export async function retainPreparedPostgresRecoveryImage(params: {
  releaseRoot: string;
  runId: string;
  anchorPath: string;
  publication?: { sourcePath: string; databaseIdentity: string };
  sourcePath?: string;
  config?: OpenClawConfig;
  signal?: AbortSignal;
}): Promise<boolean> {
  params.signal?.throwIfAborted();
  const root = directory(params.releaseRoot);
  const directoryReceipt = await ensureDurableDirectory({ directoryPath: root, mode: 0o700 });
  requireDirectorySync(directoryReceipt.parentSync, "PostgreSQL recovery parent");
  if (!fs.lstatSync(root).isDirectory() || !fs.lstatSync(params.anchorPath).isFile()) {
    throw new Error("Prepared PostgreSQL recovery anchor is invalid; preserve it for inspection");
  }
  const expected = sha256FileSync(params.anchorPath);
  let published: z.infer<typeof publicationIdentitySchema> | undefined =
    params.publication &&
    publicationIdentitySchema.parse({
      run_id: params.runId,
      source_path: params.publication.sourcePath,
      database_identity: params.publication.databaseIdentity,
      anchor_sha256: expected,
    });
  if (!published && params.sourcePath && params.config) {
    const prior = readPublications(params.releaseRoot, params.runId).find(
      (publication) =>
        publication.source_path === params.sourcePath &&
        publication.anchor_path === path.resolve(params.anchorPath) &&
        publication.anchor_sha256 === expected,
    );
    if (prior) {
      try {
        await readPostgresBackupFamily(
          params.anchorPath,
          params.config,
          prior.database_identity,
          params.signal,
        );
      } catch (error) {
        params.signal?.throwIfAborted();
        throw error;
      }
      params.signal?.throwIfAborted();
      published = prior;
    }
  }
  if (!published && params.sourcePath) {
    const known = readCreatingClones(params.releaseRoot, params.runId).find(
      (intent) =>
        intent.kind === "startup" &&
        intent.stage === "ready" &&
        intent.retired === 0 &&
        intent.source_path === params.sourcePath &&
        intent.anchor_sha256 === expected,
    );
    if (known) {
      const privateAnchor = path.join(root, known.anchor_name);
      if (!fs.lstatSync(privateAnchor).isFile() || sha256FileSync(privateAnchor) !== expected) {
        throw new Error("Startup PostgreSQL clone anchor changed; preserve it for inspection");
      }
      return true;
    }
  }
  const captures = readCaptures(params.releaseRoot, params.runId);
  if (
    published &&
    captures.some((capture) => {
      const file = path.join(root, capture.anchor_name);
      return (
        capture.retired === 0 &&
        capture.source_path === published.source_path &&
        capture.database_identity === published.database_identity &&
        capture.anchor_sha256 === expected &&
        fs.lstatSync(file).isFile() &&
        sha256FileSync(file) === expected
      );
    })
  ) {
    return true;
  }
  const retained = path.join(root, `${published ? "retained" : "unidentified"}-${expected}.sqlite`);
  if (!fs.existsSync(retained)) {
    await publishFileNoClobber(params.anchorPath, retained, {
      strategy: "link-or-copy",
      durability: "fail-closed",
    });
  }
  if (!fs.lstatSync(retained).isFile() || sha256FileSync(retained) !== expected) {
    throw new Error("Retained PostgreSQL recovery anchor changed; preserve it for inspection");
  }
  if (published) {
    using db = await openCloneReceipt({ ...params, kind: "startup" });
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(`INSERT INTO replaced_postgres_recovery
        (run_id, source_path, anchor_name, database_identity, anchor_sha256)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(anchor_name) DO NOTHING`).run(
        params.runId,
        published.source_path,
        path.basename(retained),
        published.database_identity,
        expected,
      );
      const recordedReplacement = db
        .prepare("SELECT * FROM replaced_postgres_recovery WHERE anchor_name = ?")
        .get(path.basename(retained));
      const saved = replacementSchema.parse(recordedReplacement);
      if (
        saved.run_id !== params.runId ||
        saved.source_path !== published.source_path ||
        saved.database_identity !== published.database_identity ||
        saved.anchor_sha256 !== expected ||
        saved.retired !== 0
      ) {
        throw new Error("Replaced PostgreSQL recovery receipt changed; preserve it for inspection");
      }
      transferStartupIntent(db, saved);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  return true;
}

function transferStartupIntent(db: ReturnType<typeof openNodeSqliteDatabase>, image: Replacement) {
  const intent = db
    .prepare("SELECT * FROM creating_postgres_recovery WHERE anchor_name = ?")
    .get(image.anchor_name);
  if (!intent) {
    return;
  }
  const matched = db
    .prepare(`DELETE FROM creating_postgres_recovery WHERE kind = 'startup'
    AND run_id = ? AND source_path = ? AND anchor_name = ? AND anchor_sha256 = ?
    AND database_identity = ? AND stage = 'ready' AND retired = 0`)
    .run(
      image.run_id,
      image.source_path,
      image.anchor_name,
      image.anchor_sha256,
      image.database_identity,
    );
  if (matched.changes !== 1) {
    throw new Error("Completed PostgreSQL clone does not match its creating receipt");
  }
}

function independentAnchorDigest(root: string, file: string): string | undefined {
  try {
    if (
      fs.lstatSync(file).isFile() &&
      !isPathStrictlyInside(fs.realpathSync(root), fs.realpathSync(file))
    ) {
      return sha256FileSync(file);
    }
  } catch (error) {
    if (!isMissingPathError(error)) {
      throw error;
    }
  }
  return undefined;
}

function independentAnchorMatches(root: string, file: string, expected: string): boolean {
  return independentAnchorDigest(root, file) === expected;
}

export async function recordPreparedPostgresRecoveryPublication(params: {
  releaseRoot: string;
  runId: string;
  sourcePath: string;
  preimage: string;
  reused: boolean;
  databaseIdentity?: string;
}): Promise<void> {
  const candidate = readCaptures(params.releaseRoot, params.runId, params.sourcePath)[0];
  const capture =
    candidate?.retired === 0 &&
    candidate.source_generation &&
    candidate.image_generation &&
    candidate.refresh_metadata !== null
      ? candidate
      : undefined;
  if (params.reused && !capture) {
    throw new Error("Reused PostgreSQL recovery capture receipt is missing or retired");
  }
  const root = directory(params.releaseRoot);
  const rootEntry = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!rootEntry) {
    fs.mkdirSync(root, { mode: 0o700 });
    requireDirectorySync(syncDirectorySync(path.dirname(root)), "PostgreSQL recovery parent");
  } else if (!rootEntry.isDirectory()) {
    throw new Error(
      "Prepared PostgreSQL recovery directory is invalid; preserve it for inspection",
    );
  }
  const published = sha256FileSync(params.preimage);
  if (params.reused && published !== capture?.anchor_sha256) {
    throw new Error("Reused PostgreSQL recovery capture does not match its publication receipt");
  }
  if (!independentAnchorMatches(directory(params.releaseRoot), params.preimage, published)) {
    throw new Error("Published PostgreSQL recovery anchor must be independent");
  }
  const databaseIdentity = digest.parse(
    params.reused ? capture?.database_identity : params.databaseIdentity,
  );
  using db = await openCloneReceipt({ ...params, kind: "startup" });
  db.exec("BEGIN IMMEDIATE");
  try {
    if (params.reused && capture) {
      const updated = db
        .prepare(`UPDATE prepared_postgres_recovery SET published_anchor_sha256 = ?
        WHERE run_id = ? AND source_path = ? AND anchor_sha256 = ? AND retired = 0`)
        .run(published, params.runId, params.sourcePath, capture.anchor_sha256);
      if (updated.changes !== 1) {
        throw new Error("Prepared PostgreSQL publication receipt changed");
      }
    }
    db.prepare(`INSERT INTO published_postgres_recovery
      (run_id, source_path, database_identity, anchor_sha256, anchor_path, source_anchor_sha256)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_path) DO UPDATE SET
        run_id = excluded.run_id, database_identity = excluded.database_identity,
        anchor_sha256 = excluded.anchor_sha256, anchor_path = excluded.anchor_path,
        source_anchor_sha256 = excluded.source_anchor_sha256`).run(
      params.runId,
      params.sourcePath,
      databaseIdentity,
      published,
      path.resolve(params.preimage),
      sha256FileSync(params.sourcePath),
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

type RecoveryCleanup = {
  releaseRoot: string;
  runId: string;
  requireRestoreManifest?: boolean;
  preserveReceipt?: boolean;
  signal?: AbortSignal;
  assertCurrent?: () => void;
};

function assertCleanupCurrent(params: RecoveryCleanup): void {
  params.signal?.throwIfAborted();
  params.assertCurrent?.();
}

function readCleanupManifest(params: RecoveryCleanup, imageRequiresManifest = false) {
  const manifest = readStateUpgradeRestoreManifest(
    path.join(path.dirname(params.releaseRoot), ".restore"),
  );
  if (
    (manifest && manifest.runId !== params.runId) ||
    ((params.requireRestoreManifest || imageRequiresManifest) && !manifest)
  ) {
    throw new PreparedPostgresRecoveryRetainedError(
      "Prepared PostgreSQL recovery disposition is unknown; preserve it for inspection",
    );
  }
  return manifest;
}

export async function discardPreparedPostgresRecovery(
  params: RecoveryCleanup & { config: OpenClawConfig; activeAnchors?: readonly string[] },
): Promise<void> {
  const assertCurrent = () => assertCleanupCurrent(params);
  const rethrowCleanupError = (error: unknown): never => {
    assertCurrent();
    if (error instanceof PostgresRecoveryDatabaseMismatchError) {
      throw new PreparedPostgresRecoveryRetainedError(error.message);
    }
    throw error;
  };
  const retire = (...args: Parameters<typeof retirePostgresUpgrade>) =>
    retirePostgresUpgrade(...args).catch(rethrowCleanupError);
  assertCurrent();
  const root = directory(params.releaseRoot);
  const rootEntry = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!rootEntry) {
    if (params.preserveReceipt) {
      throw new PreparedPostgresRecoveryRetainedError(
        "Prepared PostgreSQL recovery receipt is missing",
      );
    }
    return;
  }
  if (
    !rootEntry.isDirectory() ||
    !fs.lstatSync(receiptFile(params.releaseRoot), { throwIfNoEntry: false })?.isFile()
  ) {
    throw new PreparedPostgresRecoveryRetainedError(
      "Prepared PostgreSQL recovery receipt is missing or invalid",
    );
  }
  const captures = readCaptures(params.releaseRoot, params.runId);
  const publications = readPublications(params.releaseRoot, params.runId);
  const replacements = readReplacements(params.releaseRoot, params.runId);
  const creating = readCreatingClones(params.releaseRoot, params.runId);
  const images = [...captures, ...replacements, ...creating];
  if (new Set(images.map((image) => image.anchor_name)).size !== images.length) {
    throw new PreparedPostgresRecoveryRetainedError(
      "Duplicate PostgreSQL clone retirement evidence",
    );
  }
  const manifest = readCleanupManifest(
    params,
    replacements.length > 0 ||
      creating.some((intent) => intent.kind === "startup" && intent.stage === "ready"),
  );
  const verifiedManifestAnchors = new Set<string>();
  const dispositions = new Map(
    captures.map((capture) => [capture.source_path, capture.published_anchor_sha256]),
  );
  for (const publication of publications) {
    dispositions.set(publication.source_path, publication.anchor_sha256);
  }
  const replacementSources = new Set(replacements.map((replacement) => replacement.source_path));
  for (const sourcePath of [
    ...replacementSources,
    ...creating.map((intent) => intent.source_path),
  ]) {
    if (!dispositions.has(sourcePath)) {
      dispositions.set(sourcePath, null);
    }
  }
  const manifestFiles = new Map(manifest?.files.map((file) => [file.live, file]));
  const publicationsBySource = new Map(
    publications.map((publication) => [publication.source_path, publication]),
  );
  const identities = new Map(
    [...captures, ...publications].map((entry) => [entry.source_path, entry.database_identity]),
  );
  try {
    for (const [sourcePath, published] of dispositions) {
      assertCurrent();
      const file = manifestFiles.get(sourcePath);
      if (!published && !file && !replacementSources.has(sourcePath)) {
        continue;
      }
      if (!file) {
        throw new PreparedPostgresRecoveryRetainedError(
          "Published PostgreSQL recovery manifest entry is missing; preserve it for inspection",
        );
      }
      const publication = publicationsBySource.get(sourcePath);
      const preimage = file.preimage && fs.lstatSync(file.preimage, { throwIfNoEntry: false });
      const survives =
        published &&
        file.preimage &&
        (!publication || publication.anchor_path === file.preimage) &&
        (preimage
          ? independentAnchorMatches(root, file.preimage, published)
          : publication?.source_anchor_sha256 !== undefined &&
            publication.source_anchor_sha256 !== published &&
            independentAnchorMatches(root, file.live, published));
      if (!survives) {
        throw new PreparedPostgresRecoveryRetainedError(
          "Published PostgreSQL recovery anchor is missing, changed, or not independent; preserve it for inspection",
        );
      }
      const identity = identities.get(sourcePath);
      if (!identity) {
        throw new PreparedPostgresRecoveryRetainedError(
          "Published PostgreSQL recovery identity is missing; preserve it for inspection",
        );
      }
      await readPostgresBackupFamily(
        preimage ? file.preimage! : file.live,
        params.config,
        identity,
        params.signal,
      );
      assertCurrent();
      verifiedManifestAnchors.add(preimage ? file.preimage! : file.live);
    }
  } catch (error) {
    assertCurrent();
    throw new PreparedPostgresRecoveryUnavailableError(error);
  }
  const expected = new Set(["receipts.sqlite", ...images.map((capture) => capture.anchor_name)]);
  const verifyPrivateInventory = () => {
    assertCurrent();
    if (fs.readdirSync(root).some((name) => !expected.has(name))) {
      throw new PreparedPostgresRecoveryRetainedError(
        "Incomplete prepared PostgreSQL recovery is retained for inspection",
      );
    }
    for (const image of images) {
      assertCurrent();
      const file = path.join(root, image.anchor_name);
      const entry = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!entry && image.retired === 1) {
        continue;
      }
      if (!entry) {
        throw new PreparedPostgresRecoveryRetainedError(
          "Prepared PostgreSQL recovery anchor is missing; preserve it for inspection",
        );
      }
      if (!entry.isFile() || sha256FileSync(file) !== image.anchor_sha256) {
        throw new PreparedPostgresRecoveryRetainedError(
          "Prepared PostgreSQL recovery anchor changed; preserve it for inspection",
        );
      }
    }
  };
  verifyPrivateInventory();
  const sources = new Set([...images, ...publications].map((capture) => capture.source_path));
  const preservedAnchors = [
    ...new Set([...(params.activeAnchors ?? []), ...verifiedManifestAnchors]),
  ];
  const anchorsByDigest = new Map<string, string[]>();
  for (const file of preservedAnchors) {
    assertCurrent();
    const anchorDigest = independentAnchorDigest(root, file);
    if (anchorDigest) {
      const matches = anchorsByDigest.get(anchorDigest) ?? [];
      matches.push(file);
      anchorsByDigest.set(anchorDigest, matches);
    }
  }
  const hasPreservedAnchor = async (expectedDigest: string, databaseIdentity: string) => {
    for (const file of anchorsByDigest.get(expectedDigest) ?? []) {
      assertCurrent();
      if (independentAnchorMatches(root, file, expectedDigest)) {
        await readPostgresBackupFamily(file, params.config, databaseIdentity, params.signal).catch(
          rethrowCleanupError,
        );
        assertCurrent();
        if (independentAnchorMatches(root, file, expectedDigest)) {
          return true;
        }
      }
    }
    return false;
  };
  const active = [...sources, ...preservedAnchors];
  for (const capture of captures) {
    assertCurrent();
    if (capture.retired === 1) {
      continue;
    }
    const anchor = path.join(directory(params.releaseRoot), capture.anchor_name);
    if (!fs.lstatSync(anchor).isFile() || sha256FileSync(anchor) !== capture.anchor_sha256) {
      throw new Error("Prepared PostgreSQL recovery anchor changed; preserve it for inspection");
    }
    const preserved = await hasPreservedAnchor(capture.anchor_sha256, capture.database_identity);
    if (!preserved && capture.retired === 0) {
      assertCurrent();
      await retire(anchor, params.config, active, capture.database_identity, params.signal, {
        run_id: capture.run_id,
        anchor_sha256: capture.anchor_sha256,
      });
      using db = openExistingCloneReceipt(params);
      const updated = db
        .prepare(`UPDATE prepared_postgres_recovery SET retired = 1
        WHERE run_id = ? AND source_path = ? AND retired = 0`)
        .run(params.runId, capture.source_path);
      if (updated.changes !== 1) {
        throw new Error(
          "Prepared PostgreSQL retirement receipt changed; preserve it for inspection",
        );
      }
    }
  }
  for (const replacement of replacements) {
    assertCurrent();
    if (replacement.retired === 1) {
      continue;
    }
    const anchor = path.join(root, replacement.anchor_name);
    if (!fs.lstatSync(anchor).isFile() || sha256FileSync(anchor) !== replacement.anchor_sha256) {
      throw new Error("Replaced PostgreSQL recovery anchor changed; preserve it for inspection");
    }
    const preserved = await hasPreservedAnchor(
      replacement.anchor_sha256,
      replacement.database_identity,
    );
    if (!preserved && replacement.retired === 0) {
      assertCurrent();
      await retire(anchor, params.config, active, replacement.database_identity, params.signal, {
        run_id: replacement.run_id,
        anchor_sha256: replacement.anchor_sha256,
      });
      using db = openExistingCloneReceipt(params);
      const updated = db
        .prepare(`UPDATE replaced_postgres_recovery SET retired = 1
        WHERE run_id = ? AND anchor_name = ? AND anchor_sha256 = ? AND retired = 0`)
        .run(params.runId, replacement.anchor_name, replacement.anchor_sha256);
      if (updated.changes !== 1) {
        throw new Error(
          "Replaced PostgreSQL retirement receipt changed; preserve it for inspection",
        );
      }
    }
  }
  for (const intent of creating) {
    assertCurrent();
    if (
      intent.retired === 1 ||
      (await hasPreservedAnchor(intent.anchor_sha256, intent.database_identity))
    ) {
      continue;
    }
    assertCurrent();
    const anchor = path.join(root, intent.anchor_name);
    await retire(anchor, params.config, active, intent.database_identity, params.signal, intent);
    using db = openExistingCloneReceipt(params);
    const updated = db
      .prepare(`UPDATE creating_postgres_recovery SET retired = 1
      WHERE run_id = ? AND namespace = ? AND store_id = ? AND database_identity = ? AND anchor_sha256 = ? AND retired = 0`)
      .run(
        params.runId,
        intent.namespace,
        intent.store_id,
        intent.database_identity,
        intent.anchor_sha256,
      );
    if (updated.changes !== 1) {
      throw new Error("PostgreSQL clone intent changed during retirement");
    }
  }
  verifyPrivateInventory();
  assertCurrent();
  if (!params.preserveReceipt) {
    fs.rmSync(root, { recursive: true });
  }
}

const invalidSourceConfig = "Prepared PostgreSQL recovery requires valid source configuration";

async function withRecoveryConfig<T>(
  env: NodeJS.ProcessEnv,
  run: (config: OpenClawConfig) => Promise<T>,
  onUnsupportedSourceConfig?: () => Promise<T>,
): Promise<T> {
  const snapshot = await createConfigIO({
    env,
    observe: false,
    pluginValidation: "core-only",
  }).readConfigFileSnapshot();
  if (!snapshot.valid) {
    if (isConfigReadFailure(snapshot)) {
      throw createConfigReadError(snapshot);
    }
    if (snapshot.authoredConfig && onUnsupportedSourceConfig) {
      return onUnsupportedSourceConfig();
    }
    throw new Error(invalidSourceConfig);
  }
  return run(snapshot.config);
}

export async function prepareUpdatePostgresRecovery(params: {
  releaseRoot: string;
  runId: string;
  sourcePaths: readonly string[];
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  assertCurrent?: () => void;
}): Promise<{ prepared: number; changed: number }> {
  params.signal.throwIfAborted();
  params.assertCurrent?.();
  const stateDir = path.resolve(resolveStateDir(params.env));
  for (const sourcePath of params.sourcePaths) {
    if (
      !path.isAbsolute(sourcePath) ||
      !isPathStrictlyInside(stateDir, sourcePath) ||
      !isUpgradeRestorePath(stateDir, sourcePath)
    ) {
      throw new Error("Prepared PostgreSQL recovery source is outside the update restore boundary");
    }
  }
  return withRecoveryConfig(
    params.env,
    async (config) => {
      params.signal.throwIfAborted();
      params.assertCurrent?.();
      const selection = await resolveDatabaseEngineSelection(config, params.env);
      return withDatabaseEngineSelection(selection, () =>
        preparePostgresRecovery({ ...params, config }),
      );
    },
    async () => {
      params.signal.throwIfAborted();
      params.assertCurrent?.();
      await ensurePreparedPostgresRecoveryReceipt(params);
      params.signal.throwIfAborted();
      params.assertCurrent?.();
      return { prepared: 0, changed: 0 };
    },
  );
}

async function discardEmptyRecovery(params: RecoveryCleanup) {
  assertCleanupCurrent(params);
  const root = directory(params.releaseRoot);
  const file = receiptFile(params.releaseRoot);
  const parent = {
    path: root,
    realPath: fs.realpathSync(root),
    identity: fs.lstatSync(root, { bigint: true }),
  };
  const receiptIdentity = fs.lstatSync(file, { bigint: true });
  {
    using db = openExistingCloneReceipt(params);
    if (!isEmptyPreparedRecoveryReceipt(params.releaseRoot, db)) {
      throw new Error(invalidSourceConfig);
    }
  }
  readCleanupManifest(params);
  assertCleanupCurrent(params);
  if (params.preserveReceipt) {
    return;
  }
  const temporary = createPrivateSqliteTempDirectorySync(path.dirname(root), ".postgres-receipt-");
  const staged = path.join(temporary, "receipts.sqlite");
  let stagedReceipt = false;
  try {
    if (
      !sameFileIdentity(parent.identity, fs.lstatSync(root, { bigint: true })) ||
      !sameFileIdentity(receiptIdentity, fs.lstatSync(file, { bigint: true }))
    ) {
      throw new Error("Prepared PostgreSQL recovery receipt changed before removal");
    }
    fs.renameSync(file, staged);
    stagedReceipt = true;
    try {
      if (
        !sameFileIdentity(parent.identity, fs.lstatSync(root, { bigint: true })) ||
        !sameFileIdentity(receiptIdentity, fs.lstatSync(staged, { bigint: true }))
      ) {
        throw new Error("Prepared PostgreSQL recovery receipt changed during removal");
      }
      fs.rmdirSync(root);
    } catch (error) {
      try {
        const restored = await publishFileExclusive({
          sourcePath: staged,
          targetPath: file,
          expectedSourceIdentity: receiptIdentity,
          parentReceipt: parent,
          strategy: "rename-noreplace",
        });
        stagedReceipt = false;
        requireDirectorySync(restored.directorySync, "Restored PostgreSQL recovery receipt");
      } catch (restoreError) {
        throw new AggregateError(
          [error, restoreError],
          `Could not safely restore the recovery receipt from ${staged}`,
          { cause: restoreError },
        );
      }
      throw error;
    }
    fs.unlinkSync(staged);
    stagedReceipt = false;
  } finally {
    if (!stagedReceipt) {
      fs.rmdirSync(temporary);
    }
  }
}

export async function discardUpdatePostgresRecovery(
  params: RecoveryCleanup & { env: NodeJS.ProcessEnv },
): Promise<void> {
  assertCleanupCurrent(params);
  if (!fs.lstatSync(directory(params.releaseRoot), { throwIfNoEntry: false })) {
    if (params.preserveReceipt) {
      throw new PreparedPostgresRecoveryRetainedError(
        "Prepared PostgreSQL recovery receipt is missing",
      );
    }
    return;
  }
  await withRecoveryConfig(
    params.env,
    async (config) => {
      const selection = await resolveDatabaseEngineSelection(config, params.env);
      return withDatabaseEngineSelection(selection, () =>
        discardPreparedPostgresRecovery({ ...params, config }),
      );
    },
    () => discardEmptyRecovery(params),
  );
}
