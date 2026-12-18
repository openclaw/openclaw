import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { createConfigIO } from "../config/io.factory.js";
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
  publishFileNoClobber,
  requireDirectorySync,
} from "../infra/directory-durability.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { isPathStrictlyInside } from "../infra/path-guards.js";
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

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const captureSchema = z.object({
  run_id: z.string().min(1),
  source_path: z.string().refine((value) => path.isAbsolute(value) && !value.includes("\0")),
  anchor_name: z.string().regex(/^[a-f0-9]{64}\.sqlite$/u),
  source_generation: digest,
  database_identity: digest,
  image_generation: digest,
  anchor_sha256: digest,
  published_anchor_sha256: digest.nullable(),
  retired: z.union([z.literal(0), z.literal(1)]),
  refresh_metadata: z.union([z.literal(0), z.literal(1)]),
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
const publicationSchema = captureSchema.pick({
  run_id: true,
  source_path: true,
  database_identity: true,
  anchor_sha256: true,
});
type Publication = z.infer<typeof publicationSchema>;

function readPublications(releaseRoot: string, runId: string): Publication[] {
  const file = receiptFile(releaseRoot);
  if (!fs.existsSync(file)) {
    return [];
  }
  using db = openNodeSqliteDatabase(file, { readOnly: true });
  if (db.prepare("PRAGMA user_version").get()?.user_version !== 1) {
    throw new Error("Unsupported prepared PostgreSQL recovery receipt");
  }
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

function directory(releaseRoot: string): string {
  return path.join(path.dirname(releaseRoot), ".postgres-recovery");
}

function receiptFile(releaseRoot: string): string {
  return path.join(directory(releaseRoot), "receipts.sqlite");
}

function hash(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function anchorName(sourcePath: string): string {
  return `${hash(Buffer.from(sourcePath))}.sqlite`;
}

function readCaptures(releaseRoot: string, runId: string, sourcePath?: string): Capture[] {
  const file = receiptFile(releaseRoot);
  if (!fs.existsSync(file)) {
    return [];
  }
  using db = openNodeSqliteDatabase(file, { readOnly: true });
  if (db.prepare("PRAGMA user_version").get()?.user_version !== 1) {
    throw new Error("Unsupported prepared PostgreSQL recovery receipt");
  }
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
  if (!fs.existsSync(file)) {
    return [];
  }
  using db = openNodeSqliteDatabase(file, { readOnly: true });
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

export async function preparePostgresRecovery(params: {
  releaseRoot: string;
  runId: string;
  sourcePaths: readonly string[];
  config: OpenClawConfig;
  signal?: AbortSignal;
}): Promise<{ prepared: number; changed: number }> {
  params.signal?.throwIfAborted();
  const sourcePaths = [...new Set(params.sourcePaths.map((source) => path.resolve(source)))];
  if (sourcePaths.length === 0) {
    return { prepared: 0, changed: 0 };
  }
  for (const sourcePath of sourcePaths) {
    if (readBackupEngine(sourcePath).engine !== "postgres") {
      throw new Error("Online update recovery requires PostgreSQL sources");
    }
  }
  const root = directory(params.releaseRoot);
  fs.mkdirSync(root, { mode: 0o700 });
  using db = openNodeSqliteDatabase(receiptFile(params.releaseRoot));
  db.exec(`PRAGMA journal_mode = DELETE;
    PRAGMA synchronous = FULL;
    PRAGMA user_version = 1;
    CREATE TABLE prepared_postgres_recovery (
      run_id TEXT NOT NULL,
      source_path TEXT PRIMARY KEY,
      anchor_name TEXT NOT NULL UNIQUE,
      source_generation TEXT NOT NULL,
      database_identity TEXT NOT NULL,
      image_generation TEXT NOT NULL,
      anchor_sha256 TEXT NOT NULL,
      published_anchor_sha256 TEXT,
      retired INTEGER NOT NULL DEFAULT 0 CHECK (retired IN (0, 1)),
      refresh_metadata INTEGER NOT NULL CHECK (refresh_metadata IN (0, 1))
    ) STRICT;
    CREATE TABLE published_postgres_recovery (
      run_id TEXT NOT NULL,
      source_path TEXT PRIMARY KEY,
      database_identity TEXT NOT NULL,
      anchor_sha256 TEXT NOT NULL
    ) STRICT;
    CREATE TABLE replaced_postgres_recovery (
      run_id TEXT NOT NULL,
      source_path TEXT NOT NULL,
      anchor_name TEXT PRIMARY KEY,
      database_identity TEXT NOT NULL,
      anchor_sha256 TEXT NOT NULL,
      retired INTEGER NOT NULL DEFAULT 0 CHECK (retired IN (0, 1))
    ) STRICT;`);
  const save = db.prepare(`INSERT INTO prepared_postgres_recovery
    (run_id, source_path, anchor_name, source_generation, database_identity, image_generation, anchor_sha256, refresh_metadata)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  let prepared = 0;
  let changed = 0;
  for (const sourcePath of sourcePaths) {
    params.signal?.throwIfAborted();
    const name = anchorName(sourcePath);
    const anchor = path.join(root, name);
    const before = await readOptionalFingerprint(
      () => fingerprintPostgresUpdate(sourcePath, params.config, params.signal),
      params.signal,
    );
    if (!before) {
      changed++;
      continue;
    }
    let needsCleanup = false;
    try {
      try {
        await clonePostgresUpgrade(
          sourcePath,
          anchor,
          params.config,
          params.signal,
          before.databaseIdentity,
        );
      } catch {
        needsCleanup = fs.existsSync(anchor);
        params.signal?.throwIfAborted();
        changed++;
        continue;
      }
      needsCleanup = true;
      params.signal?.throwIfAborted();
      const after = await readOptionalFingerprint(
        () => fingerprintPostgresUpdate(sourcePath, params.config, params.signal),
        params.signal,
      );
      const captured =
        after &&
        (await readOptionalFingerprint(
          () => fingerprintPostgresUpdate(anchor, params.config, params.signal, true),
          params.signal,
        ));
      if (
        !after ||
        !captured ||
        !captured.imageGeneration ||
        before.generation !== after.generation ||
        before.databaseIdentity !== after.databaseIdentity ||
        captured.databaseIdentity !== after.databaseIdentity ||
        before.refreshMetadata !== after.refreshMetadata ||
        captured.refreshMetadata !== after.refreshMetadata ||
        captured.contents !== after.contents
      ) {
        changed++;
        continue;
      }
      params.signal?.throwIfAborted();
      save.run(
        params.runId,
        sourcePath,
        name,
        after.generation,
        after.databaseIdentity,
        captured.imageGeneration,
        sha256FileSync(anchor),
        after.refreshMetadata ? 1 : 0,
      );
      needsCleanup = false;
      prepared++;
    } finally {
      if (needsCleanup) {
        await retirePostgresUpgrade(anchor, params.config, sourcePaths, before.databaseIdentity);
        fs.unlinkSync(anchor);
      }
    }
  }
  params.signal?.throwIfAborted();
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
  if (!capture || capture.retired === 1 || !allPostgres(params.config)) {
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
  let valid: boolean;
  let current: Awaited<ReturnType<typeof fingerprintPostgresUpdate>> | undefined;
  try {
    if (
      sha256FileSync(anchor) === capture.anchor_sha256 &&
      readBackupEngine(params.sourcePath).engine === "postgres"
    ) {
      current = await fingerprintPostgresUpdate(params.sourcePath, params.config, scope.signal);
      valid =
        current.generation === capture.source_generation &&
        current.databaseIdentity === capture.database_identity &&
        current.refreshMetadata === (capture.refresh_metadata === 1) &&
        (current.refreshMetadata ||
          (await fingerprintPostgresBackup(
            anchor,
            params.config,
            undefined,
            scope.signal,
            capture.database_identity,
          )) === capture.image_generation);
    } else {
      valid = false;
    }
  } catch {
    valid = false;
  }
  assertCurrent();
  if (!valid || !current) {
    return false;
  }
  if (current.refreshMetadata) {
    let refreshed = false;
    try {
      const refreshedImage = await refreshPostgresUpdateRecovery(
        params.sourcePath,
        anchor,
        params.config,
        capture.database_identity,
        capture.image_generation,
        scope.signal,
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
        using db = openNodeSqliteDatabase(receiptFile(params.releaseRoot));
        db.exec("PRAGMA synchronous = FULL");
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
}): Promise<boolean> {
  const root = directory(params.releaseRoot);
  const directoryReceipt = await ensureDurableDirectory({ directoryPath: root, mode: 0o700 });
  requireDirectorySync(directoryReceipt.parentSync, "PostgreSQL recovery parent");
  if (!fs.lstatSync(root).isDirectory() || !fs.lstatSync(params.anchorPath).isFile()) {
    throw new Error("Prepared PostgreSQL recovery anchor is invalid; preserve it for inspection");
  }
  const expected = sha256FileSync(params.anchorPath);
  let published: Publication | undefined =
    params.publication &&
    publicationSchema.parse({
      run_id: params.runId,
      source_path: params.publication.sourcePath,
      database_identity: params.publication.databaseIdentity,
      anchor_sha256: expected,
    });
  try {
    const captures = readCaptures(params.releaseRoot, params.runId);
    if (
      captures.some((capture) => {
        const file = path.join(root, capture.anchor_name);
        return (
          capture.retired === 0 &&
          (!published ||
            (capture.source_path === published.source_path &&
              capture.database_identity === published.database_identity)) &&
          capture.anchor_sha256 === expected &&
          fs.lstatSync(file).isFile() &&
          sha256FileSync(file) === expected
        );
      })
    ) {
      return true;
    }
    published ??= readPublications(params.releaseRoot, params.runId).find(
      (publication) => publication.anchor_sha256 === expected,
    );
  } catch {}
  const retained = path.join(root, `retained-${expected}.sqlite`);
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
    try {
      using db = openNodeSqliteDatabase(receiptFile(params.releaseRoot));
      db.exec("PRAGMA synchronous = FULL");
      db.prepare(`INSERT INTO replaced_postgres_recovery
        (run_id, source_path, anchor_name, database_identity, anchor_sha256)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(anchor_name) DO NOTHING`).run(
        params.runId,
        published.source_path,
        path.basename(retained),
        published.database_identity,
        expected,
      );
      const replacement = replacementSchema.parse(
        db
          .prepare("SELECT * FROM replaced_postgres_recovery WHERE anchor_name = ?")
          .get(path.basename(retained)),
      );
      if (
        replacement.run_id !== params.runId ||
        replacement.source_path !== published.source_path ||
        replacement.database_identity !== published.database_identity ||
        replacement.anchor_sha256 !== expected ||
        replacement.retired !== 0
      ) {
        throw new Error("Replaced PostgreSQL recovery receipt changed; preserve it for inspection");
      }
    } catch {
      return true;
    }
  }
  return true;
}

function independentAnchorDigest(root: string, file: string): string | undefined {
  try {
    if (
      fs.lstatSync(file).isFile() &&
      !isPathStrictlyInside(fs.realpathSync(root), fs.realpathSync(file))
    ) {
      return sha256FileSync(file);
    }
  } catch {}
  return undefined;
}

function independentAnchorMatches(root: string, file: string, expected: string): boolean {
  return independentAnchorDigest(root, file) === expected;
}

export function recordPreparedPostgresRecoveryPublication(params: {
  releaseRoot: string;
  runId: string;
  sourcePath: string;
  preimage: string;
  reused: boolean;
  databaseIdentity?: string;
}): void {
  const candidate = readCaptures(params.releaseRoot, params.runId, params.sourcePath)[0];
  const capture = candidate?.retired === 0 ? candidate : undefined;
  if (params.reused && !capture) {
    throw new Error("Reused PostgreSQL recovery capture receipt is missing or retired");
  }
  const published = sha256FileSync(params.preimage);
  if (params.reused && published !== capture?.anchor_sha256) {
    throw new Error("Reused PostgreSQL recovery capture does not match its publication receipt");
  }
  if (!independentAnchorMatches(directory(params.releaseRoot), params.preimage, published)) {
    throw new Error("Published PostgreSQL recovery anchor must be independent");
  }
  if (!fs.existsSync(receiptFile(params.releaseRoot)) && !params.reused) {
    return;
  }
  const databaseIdentity = digest.parse(
    params.reused ? capture?.database_identity : params.databaseIdentity,
  );
  using db = openNodeSqliteDatabase(receiptFile(params.releaseRoot));
  db.exec("PRAGMA synchronous = FULL; BEGIN IMMEDIATE");
  try {
    if (capture) {
      const updated = db
        .prepare(`UPDATE prepared_postgres_recovery SET published_anchor_sha256 = ?
        WHERE run_id = ? AND source_path = ? AND anchor_sha256 = ? AND retired = 0`)
        .run(published, params.runId, params.sourcePath, capture.anchor_sha256);
      if (updated.changes !== 1) {
        throw new Error("Prepared PostgreSQL publication receipt changed");
      }
    }
    db.prepare(`INSERT INTO published_postgres_recovery
      (run_id, source_path, database_identity, anchor_sha256) VALUES (?, ?, ?, ?)
      ON CONFLICT(source_path) DO UPDATE SET
        run_id = excluded.run_id, database_identity = excluded.database_identity,
        anchor_sha256 = excluded.anchor_sha256`).run(
      params.runId,
      params.sourcePath,
      databaseIdentity,
      published,
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export async function discardPreparedPostgresRecovery(params: {
  releaseRoot: string;
  runId: string;
  config: OpenClawConfig;
  activeAnchors?: readonly string[];
  requireRestoreManifest?: boolean;
  signal?: AbortSignal;
  assertCurrent?: () => void;
}): Promise<void> {
  const assertCurrent = () => {
    params.signal?.throwIfAborted();
    params.assertCurrent?.();
  };
  assertCurrent();
  const root = directory(params.releaseRoot);
  if (!fs.existsSync(root)) {
    return;
  }
  const captures = readCaptures(params.releaseRoot, params.runId);
  const publications = readPublications(params.releaseRoot, params.runId);
  const replacements = readReplacements(params.releaseRoot, params.runId);
  const images = [...captures, ...replacements];
  const expected = new Set(["receipts.sqlite", ...images.map((capture) => capture.anchor_name)]);
  const entries = new Set(fs.readdirSync(root));
  if ([...entries].some((name) => !expected.has(name))) {
    throw new Error("Incomplete prepared PostgreSQL recovery is retained for inspection");
  }
  if (images.some((capture) => !entries.has(capture.anchor_name))) {
    throw new Error("Prepared PostgreSQL recovery anchor is missing; preserve it for inspection");
  }
  const manifest = readStateUpgradeRestoreManifest(
    path.join(path.dirname(params.releaseRoot), ".restore"),
  );
  if (
    (manifest && manifest.runId !== params.runId) ||
    ((params.requireRestoreManifest || replacements.length > 0) && !manifest)
  ) {
    throw new Error(
      "Prepared PostgreSQL recovery disposition is unknown; preserve it for inspection",
    );
  }
  const dispositions = new Map(
    captures.map((capture) => [capture.source_path, capture.published_anchor_sha256]),
  );
  for (const publication of publications) {
    dispositions.set(publication.source_path, publication.anchor_sha256);
  }
  const replacementSources = new Set(replacements.map((replacement) => replacement.source_path));
  for (const sourcePath of replacementSources) {
    if (!dispositions.has(sourcePath)) {
      dispositions.set(sourcePath, null);
    }
  }
  const manifestFiles = new Map(manifest?.files.map((file) => [file.live, file]));
  const identities = new Map(
    [...captures, ...publications].map((entry) => [entry.source_path, entry.database_identity]),
  );
  for (const [sourcePath, published] of dispositions) {
    assertCurrent();
    const file = manifestFiles.get(sourcePath);
    if (!published && !file && !replacementSources.has(sourcePath)) {
      continue;
    }
    if (!file) {
      throw new Error(
        "Published PostgreSQL recovery manifest entry is missing; preserve it for inspection",
      );
    }
    const preimage = file.preimage && fs.lstatSync(file.preimage, { throwIfNoEntry: false });
    const survives =
      published &&
      file.preimage &&
      (preimage
        ? independentAnchorMatches(root, file.preimage, published)
        : independentAnchorMatches(root, file.live, published));
    if (!survives) {
      throw new Error(
        "Published PostgreSQL recovery anchor is missing, changed, or not independent; preserve it for inspection",
      );
    }
    const identity = identities.get(sourcePath);
    if (!identity) {
      throw new Error(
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
  }
  const sources = new Set(
    [...captures, ...publications, ...replacements].map((capture) => capture.source_path),
  );
  const protectedAnchors =
    manifest?.files.flatMap((file) =>
      sources.has(file.live)
        ? [file.live, ...(file.preimage ? [file.preimage] : [])].filter((anchor) =>
            fs.existsSync(anchor),
          )
        : [],
    ) ?? [];
  const preservedAnchors = [...new Set([...(params.activeAnchors ?? []), ...protectedAnchors])];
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
  const hasPreservedAnchor = (expectedDigest: string) =>
    anchorsByDigest
      .get(expectedDigest)
      ?.some((file) => independentAnchorMatches(root, file, expectedDigest));
  const active = [...sources, ...preservedAnchors];
  for (const capture of captures) {
    assertCurrent();
    const anchor = path.join(directory(params.releaseRoot), capture.anchor_name);
    if (!fs.lstatSync(anchor).isFile() || sha256FileSync(anchor) !== capture.anchor_sha256) {
      throw new Error("Prepared PostgreSQL recovery anchor changed; preserve it for inspection");
    }
    const preserved = hasPreservedAnchor(capture.anchor_sha256);
    if (!preserved && capture.retired === 0) {
      await retirePostgresUpgrade(anchor, params.config, active, capture.database_identity);
      using db = openNodeSqliteDatabase(receiptFile(params.releaseRoot));
      db.exec("PRAGMA synchronous = FULL");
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
    const anchor = path.join(root, replacement.anchor_name);
    if (!fs.lstatSync(anchor).isFile() || sha256FileSync(anchor) !== replacement.anchor_sha256) {
      throw new Error("Replaced PostgreSQL recovery anchor changed; preserve it for inspection");
    }
    const preserved = hasPreservedAnchor(replacement.anchor_sha256);
    if (!preserved && replacement.retired === 0) {
      await retirePostgresUpgrade(anchor, params.config, active, replacement.database_identity);
      using db = openNodeSqliteDatabase(receiptFile(params.releaseRoot));
      db.exec("PRAGMA synchronous = FULL");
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
  assertCurrent();
  fs.rmSync(root, { recursive: true });
}

async function withRecoveryConfig<T>(
  env: NodeJS.ProcessEnv,
  run: (config: OpenClawConfig) => Promise<T>,
): Promise<T> {
  const snapshot = await createConfigIO({
    env,
    observe: false,
    pluginValidation: "core-only",
  }).readConfigFileSnapshot();
  if (!snapshot.valid) {
    throw new Error("Prepared PostgreSQL recovery requires valid source configuration");
  }
  return run(snapshot.config);
}

export function prepareUpdatePostgresRecovery(params: {
  releaseRoot: string;
  runId: string;
  sourcePaths: readonly string[];
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
}): Promise<{ prepared: number; changed: number }> {
  params.signal.throwIfAborted();
  return withRecoveryConfig(params.env, async (config) => {
    params.signal.throwIfAborted();
    if (!allPostgres(config)) {
      return { prepared: 0, changed: 0 };
    }
    const stateDir = path.resolve(resolveStateDir(params.env));
    for (const sourcePath of params.sourcePaths) {
      if (
        !path.isAbsolute(sourcePath) ||
        !isPathStrictlyInside(stateDir, sourcePath) ||
        !isUpgradeRestorePath(stateDir, sourcePath)
      ) {
        throw new Error(
          "Prepared PostgreSQL recovery source is outside the update restore boundary",
        );
      }
    }
    const selection = await resolveDatabaseEngineSelection(config, params.env);
    return withDatabaseEngineSelection(selection, () =>
      preparePostgresRecovery({ ...params, config }),
    );
  });
}

export async function discardUpdatePostgresRecovery(params: {
  releaseRoot: string;
  runId: string;
  env: NodeJS.ProcessEnv;
  requireRestoreManifest?: boolean;
  signal?: AbortSignal;
  assertCurrent?: () => void;
}): Promise<void> {
  if (!fs.existsSync(directory(params.releaseRoot))) {
    return;
  }
  await withRecoveryConfig(params.env, async (config) => {
    const selection = await resolveDatabaseEngineSelection(config, params.env);
    return withDatabaseEngineSelection(selection, () =>
      discardPreparedPostgresRecovery({ ...params, config }),
    );
  });
}
