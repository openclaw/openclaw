import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { readBackupEngineImage } from "../infra/database-engine/physical-store-inspection.js";
import { hasErrnoCode } from "../infra/errno.js";
import { formatErrorMessage } from "../infra/errors.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { parseOpenClawReleaseVersion } from "../infra/semver.js";
import { retireSqliteDatabaseAdmissionForPath } from "../infra/sqlite-database-admission.js";
import { copySqliteFile } from "../infra/sqlite-file-copy.js";
import { truncateSqliteWal } from "../infra/sqlite-wal-checkpoint.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { clonePostgresUpgrade, retirePostgresUpgrade } from "../snapshot/database-backup.js";
import {
  discardPreparedPostgresRecovery,
  PreparedPostgresRecoveryRetainedError,
  retainPreparedPostgresRecoveryImage,
  recordPreparedPostgresRecoveryPublication,
  reusePreparedPostgresRecovery,
} from "../update/postgres-recovery.js";
import { readTrial, resolvePrefix, type Trial } from "../update/store.js";
import { resolveRuntimeServiceBuildId, VERSION } from "../version.js";
import {
  getOpenClawDatabaseMaintenanceScope,
  maintenanceOwnerHasSourceCustody,
} from "./openclaw-state-maintenance-context.js";
import type { DatabaseTarget } from "./state-upgrade-databases.js";
import {
  invalidStateUpgradeRestoreManifest as invalid,
  readStateUpgradeRestoreManifest as readManifest,
  type RestoreFile,
  type RestoreManifest,
} from "./state-upgrade-restore-manifest.js";

export type StateUpgradeRestore = {
  file: string;
  stateDir: string;
  runId: string;
  generation: string;
  existing: RestoreManifest | undefined;
};
export type StateUpgradeRecoveryCleanup = (signal: AbortSignal) => Promise<void>;
const COMPANIONS = ["-wal", "-shm", "-journal", ".seal"] as const;
const RECOVERY_IMAGE =
  /^(.+)\.pre-((\d{4}\.\d+\.\d+(?:-(?:alpha|beta)\.\d+|-\d+)?)(?:-release)?(?:-[0-9a-f]{12})?(?:-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d(?:\.\d{3})?Z)?(?:\.convergence)?(\.tmp-(?:\d+|[1-9]\d*-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})))?)(-wal|-shm|-journal|\.seal)?$/u;
function parseRecoveryImage(name: string) {
  const match = RECOVERY_IMAGE.exec(name);
  return match && parseOpenClawReleaseVersion(match[3]!) ? match : undefined;
}
const log = createSubsystemLogger("state/upgrade");

export async function beginStateUpgradeRestore(
  env: NodeJS.ProcessEnv,
  knownTrial?: Trial | null,
): Promise<(StateUpgradeRestore & { file: string }) | undefined> {
  const prefix = resolvePrefix(env);
  const trial = knownTrial === undefined ? await readTrial(prefix) : knownTrial;
  if (trial?.phase !== "trial") {
    return undefined;
  }
  const file = path.join(path.dirname(path.resolve(prefix, trial.target)), ".restore");
  if (!trial.runId || /[\\/\0]/u.test(trial.runId)) {
    throw invalid(file);
  }
  const existing = readManifest(file);
  return {
    file,
    stateDir: path.dirname(prefix),
    runId: trial.runId,
    generation: resolveRuntimeServiceBuildId() ?? VERSION,
    existing,
  };
}

function checkpointOriginal(file: string): void {
  retireSqliteDatabaseAdmissionForPath(file);
  try {
    const db = openNodeSqliteDatabase(file);
    try {
      truncateSqliteWal(db, file);
    } finally {
      db.close();
    }
  } finally {
    retireSqliteDatabaseAdmissionForPath(file);
  }
  if (
    ["-wal", "-journal"].some(
      (suffix) => (fs.statSync(`${file}${suffix}`, { throwIfNoEntry: false })?.size ?? 0) > 0,
    )
  ) {
    throw new Error(
      `Cannot checkpoint ${file} for update recovery. Stop its other readers and retry openclaw update.`,
    );
  }
}

function writeRestoreManifest(restore: StateUpgradeRestore, manifest: RestoreManifest): void {
  const temporary = `${restore.file}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(manifest), { mode: 0o600 });
  fsyncPath(temporary);
  fs.renameSync(temporary, restore.file);
  fsyncPath(path.dirname(restore.file), true);
  restore.existing = manifest;
}

function writeLegacyAdditions(restore: StateUpgradeRestore, files: readonly RestoreFile[]): void {
  const ops: Array<{ kind: "add"; live: string }> = [];
  for (const file of files) {
    if (file.preimage === null) {
      ops.push({ kind: "add", live: file.live });
    }
  }
  const applied = path.join(restore.stateDir, `.upgraded-${restore.generation}.json`);
  const temporary = `${applied}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify({ appVersion: restore.generation, ops }), {
    mode: 0o600,
  });
  fsyncPath(temporary);
  fs.renameSync(temporary, applied);
  fsyncPath(restore.stateDir, true);
}

function completeProspectiveFiles(
  restore: StateUpgradeRestore,
  manifest: RestoreManifest,
  prospective: ReadonlyMap<string, readonly string[]>,
  assertCurrent: () => void,
): (() => void) | undefined {
  if (prospective.size === 0) {
    return undefined;
  }
  return () => {
    const unused = new Set<string>();
    for (const family of prospective.values()) {
      if (!family.some((file) => fs.existsSync(file))) {
        for (const file of family) {
          unused.add(file);
        }
      }
    }
    if (unused.size === 0) {
      return;
    }
    const narrowed = {
      ...manifest,
      files: manifest.files.filter((file) => !unused.has(file.live)),
    };
    assertCurrent();
    writeLegacyAdditions(restore, narrowed.files);
    assertCurrent();
    writeRestoreManifest(restore, narrowed);
  };
}

export async function publishStateUpgradeRestore(
  restore: StateUpgradeRestore | undefined,
  plan: {
    targets: readonly { path: string; engine: DatabaseTarget["engine"] | "file" }[];
    config: OpenClawConfig;
    allowPreparedPostgres?: boolean;
    assertManifestOwnerCurrent?: () => void;
    withPostgresTargetCustody?: (sourcePath: string, run: () => Promise<void>) => Promise<void>;
  },
): Promise<(() => void) | undefined> {
  if (!restore) {
    return undefined;
  }
  const releaseRoot = path.join(path.dirname(restore.file), "openclaw");
  const assertManifestOwnerCurrent =
    plan.assertManifestOwnerCurrent ??
    (() => {
      getOpenClawDatabaseMaintenanceScope()?.assertOwnerCurrent();
    });
  const manifestSignal = getOpenClawDatabaseMaintenanceScope()?.signal;
  let retirementSignal = manifestSignal;
  const assertCurrent = (sourcePath?: string) => {
    retirementSignal?.throwIfAborted();
    assertManifestOwnerCurrent();
    if (!plan.targets.some((target) => target.engine === "postgres")) {
      return;
    }
    const scope = getOpenClawDatabaseMaintenanceScope();
    if (!scope?.ownsSchemaMaintenance) {
      throw new Error("Prepared PostgreSQL recovery requires exclusive maintenance ownership");
    }
    scope.assertOwnerCurrent();
    for (const target of plan.targets) {
      if (
        target.engine === "postgres" &&
        (sourcePath === undefined ? !plan.withPostgresTargetCustody : sourcePath === target.path)
      ) {
        scope.assertDatabaseAccess(target.path);
        if (!maintenanceOwnerHasSourceCustody(scope, target.path)) {
          throw new Error("Prepared PostgreSQL recovery requires drained source custody");
        }
      }
    }
  };
  assertCurrent();
  const withTarget = (target: (typeof plan.targets)[number], run: () => void | Promise<void>) => {
    if (target.engine !== "postgres") {
      return run();
    }
    const admitted = async () => {
      assertCurrent(target.path);
      const signal = getOpenClawDatabaseMaintenanceScope()?.signal;
      if (signal && signal !== manifestSignal) {
        retirementSignal = signal;
      }
      await run();
    };
    return plan.withPostgresTargetCustody
      ? plan.withPostgresTargetCustody(target.path, admitted)
      : admitted();
  };
  const retirePrepared = async () => {
    assertCurrent();
    try {
      await discardPreparedPostgresRecovery({
        releaseRoot,
        runId: restore.runId,
        config: plan.config,
        requireRestoreManifest: true,
        assertCurrent,
        signal: retirementSignal,
      });
    } catch (error) {
      assertCurrent();
      if (!(error instanceof PreparedPostgresRecoveryRetainedError)) {
        throw error;
      }
      log.warn("Unused prepared PostgreSQL recovery images were retained for inspection.");
    }
    assertCurrent();
  };
  const prospective = new Map<string, readonly string[]>();
  const prospectiveFamily = (target: (typeof plan.targets)[number]) => {
    if (fs.lstatSync(target.path, { throwIfNoEntry: false })) {
      return undefined;
    }
    const family = [target.path];
    if (target.engine !== "file") {
      for (const suffix of COMPANIONS) {
        family.push(`${target.path}${suffix}`);
      }
    }
    prospective.set(target.path, family);
    return family;
  };
  if (restore.existing) {
    const files = new Map(restore.existing.files.map((entry) => [entry.live, entry]));
    for (const { live, preimage } of restore.existing.files) {
      const image =
        preimage === null ? undefined : fs.lstatSync(preimage, { throwIfNoEntry: false });
      if (preimage !== null && !image?.isFile()) {
        throw new Error(
          `Update recovery image for ${live} is missing or invalid. Preserve the restore manifest and run openclaw triage.`,
        );
      }
    }
    for (const target of plan.targets) {
      await withTarget(target, () => {
        const original = files.get(target.path);
        const family = original?.preimage ? undefined : prospectiveFamily(target);
        if (!original && family) {
          for (const live of family) {
            files.set(live, { live, preimage: null });
          }
        }
        if (
          !files.has(target.path) ||
          (target.engine !== "file" &&
            COMPANIONS.some((suffix) => files.get(`${target.path}${suffix}`)?.preimage !== null))
        ) {
          throw new Error(
            "The update's immutable restore manifest does not cover this migration plan. Run openclaw triage before retrying.",
          );
        }
      });
    }
    if (files.size !== restore.existing.files.length) {
      const refreshed = { ...restore.existing, files: [...files.values()] };
      assertCurrent();
      writeLegacyAdditions(restore, refreshed.files);
      assertCurrent();
      writeRestoreManifest(restore, refreshed);
    }
    await retirePrepared();
    return completeProspectiveFiles(
      restore,
      restore.existing,
      prospective,
      assertManifestOwnerCurrent,
    );
  }
  const files: RestoreFile[] = [];
  for (const target of plan.targets) {
    const live = target.path;
    await withTarget(target, async () => {
      const family = prospectiveFamily(target);
      if (family) {
        for (const file of family) {
          files.push({ live: file, preimage: null });
        }
        return;
      }
      const preimage = `${live}.pre-${restore.generation}`;
      const temporary = `${preimage}.tmp-${process.pid}${target.engine === "postgres" ? `-${randomUUID()}` : ""}`;
      const startedAt = performance.now();
      let reused = false;
      let databaseIdentity: string | undefined;
      let publishedAnchor = false;
      try {
        if (target.engine === "postgres") {
          if (fs.lstatSync(preimage, { throwIfNoEntry: false })) {
            await retainPreparedPostgresRecoveryImage({
              releaseRoot,
              runId: restore.runId,
              anchorPath: preimage,
              sourcePath: live,
              config: plan.config,
              signal: getOpenClawDatabaseMaintenanceScope()?.signal,
            });
          }
          assertCurrent(live);
          reused =
            plan.allowPreparedPostgres === true &&
            (await reusePreparedPostgresRecovery({
              releaseRoot,
              runId: restore.runId,
              sourcePath: live,
              targetPath: temporary,
              config: plan.config,
            }));
          assertCurrent(live);
          if (!reused) {
            const copied = await clonePostgresUpgrade(
              live,
              temporary,
              plan.config,
              getOpenClawDatabaseMaintenanceScope()?.signal,
              undefined,
              (result) => {
                databaseIdentity = result.databaseIdentity;
              },
              { releaseRoot, runId: restore.runId, kind: "startup" },
            );
            databaseIdentity = copied.databaseIdentity;
            assertCurrent(live);
          }
        } else {
          if (target.engine === "sqlite") {
            checkpointOriginal(live);
          }
          fs.rmSync(temporary, { force: true });
          try {
            await copySqliteFile(live, temporary, fs.lstatSync(live, { bigint: true }));
          } catch (error) {
            fs.rmSync(temporary, { force: true });
            throw error;
          }
        }
        assertCurrent(live);
        fsyncPath(temporary);
        assertCurrent(live);
        fs.renameSync(temporary, preimage);
        publishedAnchor = true;
        assertCurrent(live);
        fs.rmSync(temporary, { force: true });
        fsyncPath(path.dirname(preimage), true);
        if (target.engine === "postgres") {
          await recordPreparedPostgresRecoveryPublication({
            releaseRoot,
            runId: restore.runId,
            sourcePath: live,
            preimage,
            reused,
            databaseIdentity,
          });
          assertCurrent(live);
        }
      } catch (error) {
        const incomplete = publishedAnchor ? preimage : temporary;
        if (
          target.engine === "postgres" &&
          !reused &&
          databaseIdentity &&
          fs.existsSync(incomplete)
        ) {
          await retainPreparedPostgresRecoveryImage({
            releaseRoot,
            runId: restore.runId,
            anchorPath: incomplete,
            publication: { sourcePath: live, databaseIdentity },
          });
          if (!publishedAnchor) {
            fs.unlinkSync(temporary);
          }
        }
        throw error;
      }
      files.push({ live, preimage });
      const size = fs.statSync(preimage).size;
      log.info(
        `Recovery image ${reused ? "reused" : "copied"}: ${live}, ${size} bytes, ${(performance.now() - startedAt).toFixed(1)}ms`,
      );
      if (target.engine !== "file") {
        for (const suffix of COMPANIONS) {
          files.push({ live: `${live}${suffix}`, preimage: null });
        }
      }
    });
  }
  const manifest: RestoreManifest = { v: 1, runId: restore.runId, files };
  assertCurrent();
  if (prospective.size > 0) {
    writeLegacyAdditions(restore, files);
  }
  assertCurrent();
  writeRestoreManifest(restore, manifest);
  await retirePrepared();
  assertCurrent();
  return completeProspectiveFiles(restore, manifest, prospective, assertManifestOwnerCurrent);
}

function fsyncPath(pathname: string, directory = false): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(pathname, directory ? "r" : "r+");
    fs.fsyncSync(fd);
  } catch (error) {
    // SAFETY: node:fs reports filesystem failures as NodeJS.ErrnoException.
    const code = (error as NodeJS.ErrnoException).code;
    if (!(directory && (code === "EISDIR" || code === "EPERM" || code === "EACCES"))) {
      throw error;
    }
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

export async function pruneGenerations(
  root: string,
  keepVersion: string,
  pinnedVersions: () => readonly string[],
  ownedFiles: ReadonlySet<string>,
  options: {
    config: OpenClawConfig;
    activeAnchors: string[];
    warn: (message: string) => void;
    defer?: (cleanup: StateUpgradeRecoveryCleanup) => boolean;
    deferOnly?: boolean;
  },
): Promise<string[]> {
  const databases = new Set(options.activeAnchors);
  if (options.deferOnly && databases.size > 0) {
    return [];
  }
  let keep: Set<string> | undefined;
  const generations: Array<{
    absolute: string;
    retained: boolean;
    database: boolean;
    identity: fs.Stats;
  }> = [];
  for (const directory of new Set([...ownedFiles].map((file) => path.dirname(file)))) {
    if (!fs.existsSync(directory)) {
      continue;
    }
    for (const name of fs.readdirSync(directory)) {
      const match = parseRecoveryImage(name);
      if (!match) {
        continue;
      }
      const [, original, generation, , temporary, postgresTemporary, companion] = match;
      const absolute = path.join(directory, name);
      const live = path.join(directory, original!);
      if (!ownedFiles.has(live) || (postgresTemporary && !databases.has(live))) {
        continue;
      }
      const identity = fs.lstatSync(absolute);
      if (identity.isFile()) {
        keep ??= new Set([keepVersion, ...pinnedVersions()]);
        generations.push({
          absolute,
          retained:
            keep.has(generation!) ||
            keep.has(path.join(directory, `${original}.pre-${generation}`)),
          database: databases.has(live) && !temporary && !companion,
          identity,
        });
      }
    }
  }
  const retainedAnchors = [
    ...options.activeAnchors,
    ...generations
      .filter((entry) => entry.retained && entry.database)
      .map((entry) => entry.absolute),
  ].filter((file) => fs.existsSync(file));
  const protectedNamespaces = new Set(
    retainedAnchors.flatMap((file) => {
      const engine = readBackupEngineImage(file, file);
      return engine.engine === "postgres" ? [engine.namespace] : [];
    }),
  );
  const obsolete = generations.filter((entry) => !entry.retained);
  const remove = async (signal?: AbortSignal) => {
    const removed: string[] = [];
    let freedBytes = 0;
    for (const { absolute, database, identity } of obsolete) {
      signal?.throwIfAborted();
      const engine = database ? readBackupEngineImage(absolute, absolute) : undefined;
      if (engine?.engine === "postgres" && !protectedNamespaces.has(engine.namespace)) {
        try {
          await retirePostgresUpgrade(absolute, options.config, retainedAnchors);
        } catch (error) {
          options.warn(
            `Previous PostgreSQL recovery data was kept because cleanup could not finish: ${formatErrorMessage(error)}. Run openclaw doctor to inspect retained recovery data.`,
          );
          continue;
        }
      }
      if (signal) {
        try {
          const current = await fs.promises.lstat(absolute);
          if (current.dev !== identity.dev || current.ino !== identity.ino) {
            continue;
          }
          signal.throwIfAborted();
          await fs.promises.unlink(absolute);
        } catch (error) {
          if (hasErrnoCode(error, "ENOENT")) {
            continue;
          }
          throw error;
        }
      } else {
        fs.rmSync(absolute);
      }
      freedBytes += identity.size;
      removed.push(path.relative(root, absolute));
    }
    if (removed.length > 0) {
      log.info(`Recovery images removed: ${removed.length} files, ${freedBytes} bytes freed`);
    }
    return removed;
  };
  if (
    obsolete.length > 0 &&
    databases.size === 0 &&
    options.defer?.(async (signal) => {
      await remove(signal);
    })
  ) {
    return [];
  }
  return options.deferOnly ? [] : await remove();
}
