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
import { publishFileNoClobber } from "../infra/directory-durability.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { isPathStrictlyInside } from "../infra/path-guards.js";
import {
  clonePostgresUpgrade,
  fingerprintPostgresBackup,
  fingerprintPostgresUpdate,
  refreshPostgresUpdateRecovery,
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
  image_generation: digest,
  anchor_sha256: digest,
  refresh_metadata: z.union([z.literal(0), z.literal(1)]),
});
type Capture = z.infer<typeof captureSchema>;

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

function readCaptures(releaseRoot: string, runId: string): Capture[] {
  const file = receiptFile(releaseRoot);
  if (!fs.existsSync(file)) {
    return [];
  }
  using db = openNodeSqliteDatabase(file, { readOnly: true });
  if (db.prepare("PRAGMA user_version").get()?.user_version !== 1) {
    throw new Error("Unsupported prepared PostgreSQL recovery receipt");
  }
  const rows = db.prepare("SELECT * FROM prepared_postgres_recovery").all();
  return rows.map((row) => {
    const capture = captureSchema.parse(row);
    if (capture.run_id !== runId || capture.anchor_name !== anchorName(capture.source_path)) {
      throw new Error("Prepared PostgreSQL recovery receipt does not match this update");
    }
    return capture;
  });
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
      image_generation TEXT NOT NULL,
      anchor_sha256 TEXT NOT NULL,
      refresh_metadata INTEGER NOT NULL CHECK (refresh_metadata IN (0, 1))
    ) STRICT;`);
  const save = db.prepare("INSERT INTO prepared_postgres_recovery VALUES (?, ?, ?, ?, ?, ?, ?)");
  let prepared = 0;
  let changed = 0;
  for (const sourcePath of sourcePaths) {
    params.signal?.throwIfAborted();
    const name = anchorName(sourcePath);
    const anchor = path.join(root, name);
    const before = await fingerprintPostgresUpdate(sourcePath, params.config, params.signal);
    let copied = false;
    try {
      await clonePostgresUpgrade(sourcePath, anchor, params.config, params.signal);
      copied = true;
      params.signal?.throwIfAborted();
      const after = await fingerprintPostgresUpdate(sourcePath, params.config, params.signal);
      const captured = await fingerprintPostgresUpdate(anchor, params.config, params.signal);
      if (
        before.generation !== after.generation ||
        before.refreshMetadata !== after.refreshMetadata ||
        captured.refreshMetadata !== after.refreshMetadata ||
        captured.contents !== after.contents
      ) {
        changed++;
        await retirePostgresUpgrade(anchor, params.config, sourcePaths);
        copied = false;
        fs.unlinkSync(anchor);
        continue;
      }
      const image = await fingerprintPostgresBackup(
        anchor,
        params.config,
        undefined,
        params.signal,
      );
      params.signal?.throwIfAborted();
      save.run(
        params.runId,
        sourcePath,
        name,
        after.generation,
        image,
        sha256FileSync(anchor),
        after.refreshMetadata ? 1 : 0,
      );
      prepared++;
    } catch (error) {
      if (copied) {
        await retirePostgresUpgrade(anchor, params.config, sourcePaths);
        fs.unlinkSync(anchor);
      }
      throw error;
    }
  }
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
    capture = readCaptures(params.releaseRoot, params.runId).find(
      (entry) => entry.source_path === params.sourcePath,
    );
  } catch {
    return false;
  }
  if (!capture || !allPostgres(params.config)) {
    return false;
  }
  const scope = getOpenClawDatabaseMaintenanceScope();
  if (!scope?.ownsSchemaMaintenance) {
    throw new Error("Prepared PostgreSQL recovery requires exclusive maintenance ownership");
  }
  const assertCurrent = () => {
    scope.assertOwnerCurrent();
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
      current = await fingerprintPostgresUpdate(params.sourcePath, params.config);
      valid =
        current.generation === capture.source_generation &&
        current.refreshMetadata === (capture.refresh_metadata === 1) &&
        (await fingerprintPostgresBackup(anchor, params.config)) === capture.image_generation;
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
      refreshed = await refreshPostgresUpdateRecovery(params.sourcePath, anchor, params.config);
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

export async function discardPreparedPostgresRecovery(params: {
  releaseRoot: string;
  runId: string;
  config: OpenClawConfig;
  activeAnchors?: readonly string[];
}): Promise<void> {
  const root = directory(params.releaseRoot);
  if (!fs.existsSync(root)) {
    return;
  }
  const captures = readCaptures(params.releaseRoot, params.runId);
  const expected = new Set(["receipts.sqlite", ...captures.map((capture) => capture.anchor_name)]);
  if (fs.readdirSync(root).some((name) => !expected.has(name))) {
    throw new Error("Incomplete prepared PostgreSQL recovery is retained for inspection");
  }
  const active = [...captures.map((entry) => entry.source_path), ...(params.activeAnchors ?? [])];
  for (const capture of captures) {
    const anchor = path.join(directory(params.releaseRoot), capture.anchor_name);
    if (!fs.existsSync(anchor)) {
      continue;
    }
    if (sha256FileSync(anchor) !== capture.anchor_sha256) {
      throw new Error("Prepared PostgreSQL recovery anchor changed; preserve it for inspection");
    }
    const preserved = params.activeAnchors?.some(
      (file) =>
        !isPathStrictlyInside(root, file) &&
        fs.existsSync(file) &&
        sha256FileSync(file) === capture.anchor_sha256,
    );
    if (!preserved) {
      await retirePostgresUpgrade(anchor, params.config, active);
    }
    fs.unlinkSync(anchor);
  }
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
}): Promise<void> {
  if (!fs.existsSync(directory(params.releaseRoot))) {
    return;
  }
  const manifest = readStateUpgradeRestoreManifest(
    path.join(path.dirname(params.releaseRoot), ".restore"),
  );
  if (
    (manifest && manifest.runId !== params.runId) ||
    (params.requireRestoreManifest && !manifest)
  ) {
    throw new Error(
      "Prepared PostgreSQL recovery disposition is unknown; preserve it for inspection",
    );
  }
  const captures = readCaptures(params.releaseRoot, params.runId);
  const sources = new Set(captures.map((capture) => capture.source_path));
  const activeAnchors = manifest?.files.flatMap((file) =>
    sources.has(file.live)
      ? [file.live, ...(file.preimage ? [file.preimage] : [])].filter((anchor) =>
          fs.existsSync(anchor),
        )
      : [],
  );
  await withRecoveryConfig(params.env, async (config) => {
    const selection = await resolveDatabaseEngineSelection(config, params.env);
    return withDatabaseEngineSelection(selection, () =>
      discardPreparedPostgresRecovery({ ...params, config, activeAnchors }),
    );
  });
}
