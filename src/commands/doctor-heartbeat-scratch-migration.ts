/** Doctor-owned migration from workspace HEARTBEAT.md files into cron job scratch. */
import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { TextDecoder, isDeepStrictEqual } from "node:util";
import { readRegularFile, readRegularFileSync } from "@openclaw/fs-safe/advanced";
import { note } from "../../packages/terminal-core/src/note.js";
import { listAgentIds } from "../agents/agent-scope-config.js";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { formatCliCommand } from "../cli/command-format.js";
import { resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { readDefaultProactiveJobReceiptInDatabase } from "../cron/proactive-job-receipt.js";
import type { DefaultProactiveJobReceipt } from "../cron/proactive-job-receipt.types.js";
import { CRON_JOB_SCRATCH_MAX_BYTES, type CronJobScratchState } from "../cron/scratch-contract.js";
import { readScratchStateFromDatabase } from "../cron/scratch-read.kernel.js";
import { hashCronScratchSource, readCronJobScratchState } from "../cron/scratch-store.js";
import { writeCronJobScratchInDatabase } from "../cron/scratch-write.kernel.js";
import { resolveCronJobsStorePathFromConfig } from "../cron/store.js";
import { resolveCronStoreKeyInDatabase } from "../cron/store/paths.js";
import {
  loadCronRows,
  loadedCronStoreFromRows,
  projectCronJobThroughStorageCodec,
} from "../cron/store/row-codec.js";
import { CronStoreSelectionRequiredError } from "../cron/store/selection-error.js";
import type { CronStoredJob as CronJob } from "../cron/types.js";
import type { HealthFinding } from "../flows/health-checks.js";
import { formatErrorMessage as errorMessage, hasErrnoCode } from "../infra/errors.js";
import { isPathInside } from "../infra/path-guards.js";
import { isPidAlive } from "../shared/pid-alive.js";
import { escapeRegExp } from "../shared/regexp.js";
import {
  withExistingOpenClawStateDatabaseReadOnly,
  withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync,
} from "../state/openclaw-state-db-readonly.js";
import { runOpenClawStateWriteTransaction } from "../state/openclaw-state-db.js";
import { shortenHomePath } from "../utils.js";
import { ensureHeartbeatMonitorJobs } from "./doctor-heartbeat-cadence-migration.js";
import {
  decodeDoctorHeartbeatJobRows,
  readDoctorHeartbeatCutoverReceipt,
} from "./doctor-heartbeat-jobs.js";
import { resolveLegacyHeartbeatFileAgentIds } from "./doctor-heartbeat-legacy.js";
import {
  resolveDoctorHeartbeatReceiptJob,
  selectDoctorHeartbeatMonitor,
} from "./doctor-heartbeat-monitors.js";
import { noteDoctorMigrationResult } from "./doctor-migration-notes.js";
import { analyzeLegacyHeartbeatTasks, validateHeartbeatTasks } from "./heartbeat-task-legacy.js";

const LEGACY_HEARTBEAT_FILENAME = "HEARTBEAT.md";
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

type HeartbeatScratchMigrationResult = {
  changes: string[];
  warnings: string[];
  notices?: string[];
  assertRetainedScratchSource?: () => void;
};

type HeartbeatSource = {
  retained?: false;
  path: string;
  /** Canonical parent directory + basename: the identity of the removable entry. */
  entryKey: string;
  content: string;
  sha256: string;
};

type RetainedHeartbeatSource = Pick<HeartbeatSource, "path" | "entryKey"> & { retained: true };
type HeartbeatSourceVersion = Pick<HeartbeatSource, "path" | "entryKey" | "sha256">;

function assertRetainedHeartbeatSource(source: HeartbeatSourceVersion): void {
  const message = `HEARTBEAT.md changed during migration at ${shortenHomePath(source.path)}. Retry the release update to import the current instructions.`;
  try {
    const workspace = realpathSync(path.dirname(source.path));
    const filePath = realpathSync(source.path);
    if (workspace === path.dirname(source.entryKey) && isPathInside(workspace, filePath)) {
      const { buffer } = readRegularFileSync({ filePath, maxBytes: CRON_JOB_SCRATCH_MAX_BYTES });
      if (hashCronScratchSource(utf8Decoder.decode(buffer)) === source.sha256) {
        return;
      }
    }
  } catch (cause) {
    throw new Error(message, { cause });
  }
  throw new Error(message);
}

async function readHeartbeatSource(
  cfg: OpenClawConfig,
  agentId: string,
  options?: {
    recoverClaims?: boolean;
    env?: NodeJS.ProcessEnv;
    receipt?: DefaultProactiveJobReceipt;
  },
): Promise<HeartbeatSource | RetainedHeartbeatSource | undefined> {
  const workspaceDir = resolveAgentWorkspaceDir(cfg, agentId, options?.env);
  const heartbeatPath = path.join(workspaceDir, LEGACY_HEARTBEAT_FILENAME);
  let sourceStat;
  try {
    sourceStat = await fs.lstat(heartbeatPath);
    // Completed cutovers own no source bytes; inspect only the entry, never its target.
    if (options?.receipt?.phase === "complete") {
      return {
        path: heartbeatPath,
        entryKey: path.join(await fs.realpath(workspaceDir), LEGACY_HEARTBEAT_FILENAME),
        retained: true,
      };
    }
    // A claim sibling next to an existing canonical file means an interrupted
    // migration raced a recreation. Neither copy is provably authoritative, so
    // stop instead of migrating one and silently resurrecting the other later.
    const orphanClaim = await findStaleHeartbeatClaim(heartbeatPath);
    if (orphanClaim) {
      throw new Error(
        `both ${heartbeatPath} and an interrupted migration claim at ${orphanClaim} exist; reconcile them manually before rerunning doctor`,
      );
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    if (options?.receipt?.phase === "complete") {
      return undefined;
    }
    // Crash recovery: a killed run can leave the only copy at a claim path
    // after the rename but before scratch release. Surface it here so both
    // findings and repair see the interrupted migration instead of "no file".
    const staleClaim = await findStaleHeartbeatClaim(heartbeatPath);
    if (!staleClaim) {
      return undefined;
    }
    if (!options?.recoverClaims) {
      throw new Error(
        `an interrupted migration claim exists at ${staleClaim}; run openclaw doctor --fix to restore it`,
        { cause: error },
      );
    }
    await restoreClaimNoClobber(staleClaim, heartbeatPath);
    sourceStat = await fs.lstat(heartbeatPath);
  }
  if (!sourceStat.isFile() && !sourceStat.isSymbolicLink()) {
    throw new Error("HEARTBEAT.md must be a regular file or contained symlink");
  }
  if (sourceStat.isFile() && sourceStat.nlink > 1) {
    throw new Error("HEARTBEAT.md has multiple hard links; refusing automatic removal");
  }

  const workspaceRealPath = await fs.realpath(workspaceDir);
  const sourceRealPath = await fs.realpath(heartbeatPath);
  if (sourceRealPath !== workspaceRealPath && !isPathInside(workspaceRealPath, sourceRealPath)) {
    throw new Error("HEARTBEAT.md symlink target escapes the agent workspace");
  }
  const file = await readRegularFile({
    filePath: sourceRealPath,
    maxBytes: CRON_JOB_SCRATCH_MAX_BYTES,
  });
  let content: string;
  try {
    content = utf8Decoder.decode(file.buffer);
  } catch {
    throw new Error("HEARTBEAT.md is not valid UTF-8");
  }
  return {
    path: heartbeatPath,
    entryKey: path.join(workspaceRealPath, LEGACY_HEARTBEAT_FILENAME),
    content,
    sha256: hashCronScratchSource(content),
  };
}

function completedHeartbeatSourceWarning(agentId: string, sourcePath: string): string {
  return `Agent "${agentId}" has completed cutover; ${shortenHomePath(sourcePath)} was retained for review without changing the operator-owned automation.`;
}

function heartbeatScratchMigrationConflict(
  agentId: string,
  content: string,
  state: CronJobScratchState,
): string | undefined {
  if (state.currentRevision > 0 && !state.scratch) {
    return `Agent "${agentId}" scratch was explicitly unset; it was left unchanged and HEARTBEAT.md was retained for review.`;
  }
  if (state.scratch && state.scratch.content !== content && !state.scratch.sourceSha256) {
    return `Agent "${agentId}" already has different cron scratch; the automation keeps it and HEARTBEAT.md was retained for review.`;
  }
  return undefined;
}

function archivePathForSource(agentId: string, sha256: string, env: NodeJS.ProcessEnv): string {
  const safeAgentId = agentId.replace(/[^A-Za-z0-9._-]+/g, "-");
  return path.join(
    resolveStateDir(env),
    "backups",
    "heartbeat-migration",
    `${safeAgentId}-${sha256}.md`,
  );
}

type HeartbeatSourceClaim = {
  restore(cause: unknown): Promise<void>;
  retain(): Promise<void>;
  release(params: { archivePath: string; verifyDestination: () => void }): Promise<void>;
};

const HEARTBEAT_CLAIM_INFIX = ".doctor-importing-";
const HEARTBEAT_CLAIM_CHANGED_ERROR = "HeartbeatClaimChangedError";

/** Interrupted-claim sibling for a missing canonical heartbeat path. */
async function findStaleHeartbeatClaim(heartbeatPath: string): Promise<string | undefined> {
  const dir = path.dirname(heartbeatPath);
  // Match the exact generated claim shape so an unrelated user file that
  // merely shares the prefix is never consumed by recovery.
  const claimPattern = new RegExp(
    `^${escapeRegExp(path.basename(heartbeatPath))}${escapeRegExp(HEARTBEAT_CLAIM_INFIX)}\\d+-[0-9a-f]{12}$`,
  );
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      return undefined;
    }
    throw error;
  }
  const claims = entries.filter((entry) => claimPattern.test(entry));
  if (claims.length > 1) {
    throw new Error(
      `multiple interrupted migration claims exist for ${heartbeatPath}; remove or restore the stale .doctor-importing-* files manually`,
    );
  }
  const claim = claims[0];
  if (!claim) {
    return undefined;
  }
  // The claim name embeds the owning PID. A live owner means another doctor
  // run is mid-migration; stealing its claim could delete both copies.
  const ownerPid = Number(
    claim
      .slice(claim.lastIndexOf(HEARTBEAT_CLAIM_INFIX) + HEARTBEAT_CLAIM_INFIX.length)
      .split("-")[0],
  );
  if (Number.isSafeInteger(ownerPid) && ownerPid !== process.pid && isPidAlive(ownerPid)) {
    throw new Error(
      `a migration claim for ${heartbeatPath} is held by running process ${ownerPid}; wait for that doctor run to finish`,
    );
  }
  return path.join(dir, claim);
}

/**
 * Restore a claim without clobbering: `link` fails with EEXIST when another
 * process recreated the destination while we held the claim, so both files
 * survive (the recreation in place, the claimed original at a conflict path).
 */
async function restoreClaimNoClobber(claimPath: string, destinationPath: string): Promise<void> {
  try {
    await fs.link(claimPath, destinationPath);
    await fs.unlink(claimPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
    const conflictPath = `${claimPath}.conflict-${Date.now()}`;
    await fs.rename(claimPath, conflictPath);
    throw new Error(
      `HEARTBEAT.md was recreated during migration; the claimed original is preserved at ${conflictPath}`,
      { cause: error },
    );
  }
}

/**
 * Move the source aside and prove the claimed bytes still match what was read.
 * Pending receipts fence execution until source and destination verification
 * complete, including edits through descriptors opened before the claim.
 */
async function claimHeartbeatSource(source: HeartbeatSource): Promise<HeartbeatSourceClaim> {
  const workspaceRealPath = path.dirname(source.entryKey);
  const assertWorkspaceUnchanged = async () => {
    if ((await fs.realpath(path.dirname(source.path))) !== workspaceRealPath) {
      throw new Error("HEARTBEAT.md workspace changed after the source was read");
    }
  };
  await assertWorkspaceUnchanged();
  // Mutate the captured entry, so an alias retarget cannot redirect a claim or
  // its restoration into another workspace while filesystem calls are pending.
  const claimPath = `${source.entryKey}${HEARTBEAT_CLAIM_INFIX}${process.pid}-${source.sha256.slice(0, 12)}`;
  await fs.rename(source.entryKey, claimPath);
  const restore = async (cause: unknown) => {
    await restoreClaimNoClobber(claimPath, source.entryKey).catch((restoreError: unknown) => {
      throw restoreError instanceof Error && restoreError.message.includes("preserved at")
        ? restoreError
        : new Error(`HEARTBEAT.md migration claim could not be restored from ${claimPath}`, {
            cause: cause ?? restoreError,
          });
    });
  };
  const readClaimContent = async (
    filePath: string,
    escapeMessage = "HEARTBEAT.md target escapes the agent workspace",
  ) => {
    await assertWorkspaceUnchanged();
    const fileRealPath = await fs.realpath(filePath);
    if (fileRealPath !== workspaceRealPath && !isPathInside(workspaceRealPath, fileRealPath)) {
      throw new Error(escapeMessage);
    }
    const file = await readRegularFile({
      filePath: fileRealPath,
      maxBytes: CRON_JOB_SCRATCH_MAX_BYTES,
    });
    return utf8Decoder.decode(file.buffer);
  };
  try {
    const claimedContent = await readClaimContent(
      claimPath,
      "claimed HEARTBEAT.md target escapes the agent workspace",
    );
    if (hashCronScratchSource(claimedContent) !== source.sha256) {
      throw new Error("HEARTBEAT.md changed before the migration claim was acquired");
    }
  } catch (error) {
    await restore(error);
    throw error;
  }
  // A changed source stays authoritative; pending receipts keep its imported
  // scratch from executing until a later retry completes cutover.
  const changedError = (message: string, cause?: unknown) => {
    const error = new Error(message, cause !== undefined ? { cause } : undefined);
    error.name = HEARTBEAT_CLAIM_CHANGED_ERROR;
    return error;
  };
  const failChanged = async (message: string, cause?: unknown): Promise<never> => {
    const error = changedError(message, cause);
    await restore(error).catch(() => undefined);
    throw error;
  };
  const verifyUnchanged = async () => {
    // A holder of an already-open descriptor can still mutate the claimed
    // inode; re-verify the bytes before retiring it. The claim may itself be
    // a contained symlink, so resolve and containment-check it like the
    // initial claim did.
    const finalContent = await readClaimContent(claimPath).catch((error: unknown) =>
      failChanged("claimed HEARTBEAT.md could not be re-verified before finalization", error),
    );
    if (hashCronScratchSource(finalContent) !== source.sha256) {
      await failChanged("HEARTBEAT.md changed while the migration claim was held");
    }
    // An editor atomic-save can recreate the original path while the claim is
    // held. That recreation is the newest instruction set; treat it like a
    // changed claim so pending cutover cannot shadow it.
    let recreated: boolean;
    try {
      await fs.lstat(source.entryKey);
      recreated = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        await failChanged("could not verify the original HEARTBEAT.md path", error);
      }
      recreated = false;
    }
    if (recreated) {
      await failChanged("HEARTBEAT.md was recreated while the migration claim was held");
    }
  };
  return {
    restore,
    retain: async () => {
      await restore(undefined);
      const finalContent = await readClaimContent(source.entryKey).catch((error: unknown) => {
        throw changedError("restored HEARTBEAT.md could not be re-verified", error);
      });
      if (hashCronScratchSource(finalContent) !== source.sha256) {
        throw changedError("HEARTBEAT.md changed after the migration claim was restored");
      }
    },
    release: async ({ archivePath, verifyDestination }) => {
      await verifyUnchanged();
      const claimStat = await fs.lstat(claimPath);
      verifyDestination();
      if (claimStat.isSymbolicLink()) {
        // The removable entry is the symlink itself; its target file stays in
        // the workspace, so no open-descriptor write can be lost here.
        await fs.unlink(claimPath);
        return;
      }
      // Equal bytes can come from distinct inodes still held by editors. Keep
      // each original in a private backup, beside the source if state is on
      // another filesystem. Neither location matches interrupted-claim names.
      for (const archiveBase of [archivePath, `${source.entryKey}.doctor-archived`]) {
        const archiveDir = await fs.mkdtemp(`${archiveBase}.`);
        try {
          verifyDestination();
          await fs.rename(claimPath, path.join(archiveDir, LEGACY_HEARTBEAT_FILENAME));
          return;
        } catch (error) {
          // A completed rename with a lost acknowledgement leaves a nonempty
          // backup, which rmdir preserves alongside the immutable state snapshot.
          await fs.rmdir(archiveDir).catch(() => undefined);
          if (!hasErrnoCode(error, "EXDEV") || archiveBase !== archivePath) {
            throw error;
          }
        }
      }
    },
  };
}

async function archiveSource(params: {
  agentId: string;
  source: HeartbeatSource;
  env: NodeJS.ProcessEnv;
}): Promise<void> {
  const archivePath = archivePathForSource(params.agentId, params.source.sha256, params.env);
  await fs.mkdir(path.dirname(archivePath), { recursive: true, mode: 0o700 });
  try {
    await fs.writeFile(archivePath, params.source.content, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      // Only this exclusive create can have made the file; a partial archive blocks every retry.
      await fs.rm(archivePath, { force: true });
      throw error;
    }
    const existing = await fs.readFile(archivePath);
    const content = Buffer.from(params.source.content, "utf8");
    // Releases before this cleanup left a partial copy of this same source; replace only that.
    if (existing.length < content.length && existing.equals(content.subarray(0, existing.length))) {
      await fs.rm(archivePath);
      return await archiveSource(params);
    }
    if (!existing.equals(content)) {
      throw new Error(`heartbeat migration archive collision at ${archivePath}`, { cause: error });
    }
  }
}

/** Reports remaining workspace heartbeat files without changing them. */
export async function collectHeartbeatScratchMigrationFindings(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<readonly HealthFinding[]> {
  const MIGRATION_FINDING_DEFAULTS = {
    checkId: "core/doctor/heartbeat-scratch-migration",
    severity: "warning",
    fixHint: `Run ${formatCliCommand("openclaw doctor --fix")} to migrate HEARTBEAT.md into cron scratch.`,
  } as const;
  const findings: HealthFinding[] = [];
  const storePath = resolveCronJobsStorePathFromConfig(cfg, env);
  for (const agentId of resolveLegacyHeartbeatFileAgentIds(cfg)) {
    const heartbeatPath = path.join(
      resolveAgentWorkspaceDir(cfg, agentId, env),
      LEGACY_HEARTBEAT_FILENAME,
    );
    try {
      const receipt = await readDoctorHeartbeatCutoverReceipt(storePath, agentId, env);
      const source = await readHeartbeatSource(cfg, agentId, { env, receipt });
      if (!source) {
        continue;
      }
      if (source.retained) {
        findings.push({
          ...MIGRATION_FINDING_DEFAULTS,
          target: agentId,
          path: heartbeatPath,
          requirement: "legacy-heartbeat-file",
          message: completedHeartbeatSourceWarning(agentId, source.path),
          fixHint:
            "Review the retained file before copying wanted instructions into the automation.",
        });
        continue;
      }
      const shouldImport =
        (await withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync(
          ({ db }) => {
            const storeKey = resolveCronStoreKeyInDatabase(db, storePath, env);
            const jobs = decodeDoctorHeartbeatJobRows(loadCronRows(db, storeKey));
            const previous = selectDoctorHeartbeatMonitor(jobs, agentId);
            const monitor = receipt
              ? resolveDoctorHeartbeatReceiptJob(cfg, jobs, agentId, receipt, previous)
              : previous;
            return (
              !monitor ||
              !heartbeatScratchMigrationConflict(
                agentId,
                source.content,
                readScratchStateFromDatabase(db, storeKey, monitor.id),
              )
            );
          },
          { env },
        )) ?? true;
      if (shouldImport) {
        validateHeartbeatTasks(analyzeLegacyHeartbeatTasks(source.content));
      }
      findings.push({
        ...MIGRATION_FINDING_DEFAULTS,
        target: agentId,
        path: heartbeatPath,
        requirement: "legacy-heartbeat-file",
        message: `Agent "${agentId}" still stores heartbeat instructions in HEARTBEAT.md.`,
      });
    } catch (error) {
      const deferred = error instanceof CronStoreSelectionRequiredError;
      findings.push({
        ...MIGRATION_FINDING_DEFAULTS,
        target: agentId,
        path: heartbeatPath,
        requirement: deferred ? "heartbeat-migration-deferred" : "heartbeat-file-migration-blocked",
        severity: deferred ? "warning" : "error",
        message: `Agent "${agentId}" HEARTBEAT.md cannot be migrated: ${errorMessage(error)}`,
      });
    }
  }
  return findings;
}

/** File ownership is independent of enrollment; disabled agents retain their scratch too. */
export async function maybeMigrateHeartbeatFilesToScratch(params: {
  cfg: OpenClawConfig;
  shouldRepair: boolean;
  env?: NodeJS.ProcessEnv;
  preserveScratchSource?: boolean;
}): Promise<HeartbeatScratchMigrationResult> {
  const env = params.env ?? process.env;
  const keepForRollback = params.preserveScratchSource === true;
  const storePath = resolveCronJobsStorePathFromConfig(params.cfg, env);
  const changes: string[] = [];
  const warnings: string[] = [];
  const notices: string[] = [];
  const migrationAgents = resolveLegacyHeartbeatFileAgentIds(params.cfg);
  if (!params.shouldRepair) {
    for (const agentId of migrationAgents) {
      try {
        const receipt = await readDoctorHeartbeatCutoverReceipt(storePath, agentId, env);
        const source = await readHeartbeatSource(params.cfg, agentId, { env, receipt });
        if (source?.retained) {
          notices.push(completedHeartbeatSourceWarning(agentId, source.path));
        } else if (source) {
          note(
            `${shortenHomePath(source.path)} will migrate into automation scratch for ${agentId}.`,
            "Heartbeat migration preview",
          );
        }
      } catch (error) {
        warnings.push(`Agent "${agentId}" HEARTBEAT.md cannot be migrated: ${errorMessage(error)}`);
      }
    }
    noteDoctorMigrationResult({ warnings, notices });
    return { changes, warnings, ...(notices.length ? { notices } : {}) };
  }

  let monitors: Map<string, CronJob>;
  try {
    const findings = await collectHeartbeatScratchMigrationFindings(params.cfg, env);
    if (findings.length === 0) {
      return { changes, warnings };
    }
    monitors = await ensureHeartbeatMonitorJobs(
      params.cfg,
      storePath,
      env,
      findings.flatMap((finding) => (finding.target ? [finding.target] : [])),
    );
  } catch (error) {
    return {
      changes,
      warnings: [`Could not prepare heartbeat monitor jobs: ${errorMessage(error)}`],
    };
  }

  // Agents can share one workspace file. Group monitors by source path and
  // import into every monitor before the file is archived and removed once, so
  // the first agent's cleanup cannot starve its siblings.
  const groups = new Map<string, { source: HeartbeatSource; agents: [string, CronJob][] }>();
  const retainedSources = new Set<string>();
  const retainedSourceVersions: HeartbeatSourceVersion[] = [];
  // Completed ownership survives deletion of the automation and its monitor entry.
  for (const agentId of new Set([...monitors.keys(), ...listAgentIds(params.cfg)])) {
    const monitor = monitors.get(agentId);
    const receipt = await readDoctorHeartbeatCutoverReceipt(storePath, agentId, env);
    if (!monitor && receipt?.phase !== "complete") {
      continue;
    }
    let source: HeartbeatSource | RetainedHeartbeatSource | undefined;
    try {
      source = await readHeartbeatSource(params.cfg, agentId, {
        recoverClaims: !keepForRollback,
        env,
        receipt,
      });
    } catch (error) {
      warnings.push(`Agent "${agentId}" HEARTBEAT.md was not migrated: ${errorMessage(error)}`);
      continue;
    }
    if (!source) {
      continue;
    }
    if (source.retained) {
      retainedSources.add(source.entryKey);
      notices.push(completedHeartbeatSourceWarning(agentId, source.path));
      continue;
    }
    // Group by the directory entry being removed (canonical parent directory +
    // basename), not its resolved file target: two distinct symlinks pointing
    // at one shared file are each claimed and removed, while agents reaching
    // the same workspace through path aliases dedupe onto one entry.
    if (monitor) {
      const group = groups.get(source.entryKey) ?? {
        source,
        agents: [],
      };
      group.agents.push([agentId, monitor]);
      groups.set(source.entryKey, group);
    }
  }

  for (const { source, agents } of groups.values()) {
    // Precondition pass first: operator-owned scratch (different content or an
    // explicit unset tombstone) stays untouched while other owners can still
    // receive the source. Any skipped owner keeps the shared file in place.
    // The revision seen here is also the CAS token for the later write, so a
    // concurrent edit in between surfaces as a conflict, never an overwrite.
    const importAgents: [string, CronJob][] = [];
    let scratchWriteNeeded = false;
    const plannedRevisionByJobId = new Map<string, number>();
    for (const [agentId, monitor] of agents) {
      const state = readCronJobScratchState(storePath, monitor.id, { env });
      const current = state.scratch;
      plannedRevisionByJobId.set(monitor.id, state.currentRevision);
      const conflict = heartbeatScratchMigrationConflict(agentId, source.content, state);
      if (conflict) {
        notices.push(conflict);
      } else {
        importAgents.push([agentId, monitor]);
        if (current?.sourceSha256 !== source.sha256) {
          scratchWriteNeeded = true;
        }
      }
    }
    const keepSource =
      keepForRollback ||
      retainedSources.has(source.entryKey) ||
      importAgents.length !== agents.length;
    if (keepForRollback && importAgents.length > 0) {
      // Retried imports also use the captured bytes when scratch already matches.
      retainedSourceVersions.push({
        path: source.path,
        entryKey: source.entryKey,
        sha256: source.sha256,
      });
    }
    if (importAgents.length === 0 || (keepSource && !scratchWriteNeeded)) {
      continue;
    }

    try {
      validateHeartbeatTasks(analyzeLegacyHeartbeatTasks(source.content));
      if (!keepSource) {
        // Archive before the claim rename: if doctor dies mid-claim, the content is
        // already durable under the state backups instead of only at a hidden
        // .doctor-importing-* path nothing rescans.
        await archiveSource({ agentId: importAgents[0]![0], source, env });
      }
    } catch (error) {
      warnings.push(
        `${shortenHomePath(source.path)} was not migrated: ${errorMessage(error)}. Rerun doctor to retry safely.`,
      );
      continue;
    }

    // Claim before committing so path replacement cannot redirect imported bytes.
    // Retained shared files are restored after the same verified import boundary.
    let claim: HeartbeatSourceClaim | undefined;
    if (!keepForRollback) {
      try {
        claim = await claimHeartbeatSource(source);
      } catch (error) {
        warnings.push(
          `${shortenHomePath(source.path)} was not migrated: ${errorMessage(error)}. Rerun doctor to retry safely.`,
        );
        continue;
      }
    }

    let importedAll = true;
    const verifiedScratch = new Map<string, ReturnType<typeof readCronJobScratchState>>();
    const groupChanges: string[] = [];
    for (const [agentId, monitor] of importAgents) {
      try {
        const { shouldWriteScratch, destination } = runOpenClawStateWriteTransaction(
          ({ db }) => {
            const storeKey = resolveCronStoreKeyInDatabase(db, storePath, env);
            const currentJob = loadedCronStoreFromRows(loadCronRows(db, storeKey)).store.jobs.find(
              (job) => job.id === monitor.id,
            );
            const receipt = readDefaultProactiveJobReceiptInDatabase(db, storeKey, agentId);
            if (
              !currentJob ||
              receipt?.phase !== "pending" ||
              receipt.jobId !== monitor.id ||
              !isDeepStrictEqual(
                projectCronJobThroughStorageCodec(currentJob),
                projectCronJobThroughStorageCodec(monitor),
              )
            ) {
              throw new Error("automation changed during scratch migration");
            }
            const state = readScratchStateFromDatabase(db, storeKey, monitor.id);
            if (state.currentRevision !== plannedRevisionByJobId.get(monitor.id)) {
              throw new Error("scratch changed during migration");
            }
            if (state.scratch?.sourceSha256 === source.sha256) {
              return { shouldWriteScratch: false, destination: state };
            }
            const { result } = writeCronJobScratchInDatabase(db, {
              storeKey,
              jobId: monitor.id,
              content: source.content,
              expectedRevision: state.currentRevision,
              sourceSha256: source.sha256,
              nowMs: Date.now(),
            });
            if (!result.ok) {
              throw new Error("scratch changed during migration");
            }
            return {
              shouldWriteScratch: true,
              destination: { currentRevision: result.currentRevision, scratch: result.scratch },
            };
          },
          { env },
          { operationLabel: "doctor.heartbeat-scratch-migration" },
        );
        verifiedScratch.set(monitor.id, destination);
        if (!keepSource || shouldWriteScratch) {
          const label = monitor.displayName ?? monitor.name;
          const pathname = shortenHomePath(source.path);
          groupChanges.push(
            keepForRollback
              ? `Copied ${pathname} into cron scratch for ${label}; retained the legacy file for release rollback.`
              : keepSource
                ? `Copied ${pathname} into cron scratch for ${label}; retained the shared legacy file because another automation owner's scratch was left unchanged.`
                : `Migrated ${pathname} into cron scratch for ${label}.`,
          );
        }
      } catch (error) {
        warnings.push(
          `Agent "${agentId}" scratch was not finalized: ${errorMessage(error)}. Rerun doctor to retry safely.`,
        );
        importedAll = false;
      }
    }
    // Keep an editable source out of the frozen launcher's rename-based rollback.
    if (!claim) {
      if (importedAll) {
        try {
          const current = await readHeartbeatSource(params.cfg, importAgents[0]![0], { env });
          if (!current || current.retained || current.sha256 !== source.sha256) {
            throw new Error("HEARTBEAT.md changed during migration");
          }
          changes.push(...groupChanges);
        } catch (error) {
          warnings.push(
            `${shortenHomePath(source.path)} was not finalized: ${errorMessage(error)}. Rerun doctor to retry safely.`,
          );
        }
      }
      continue;
    }

    // Pending cutover receipts fence execution. Keep migration-owned scratch on
    // interruption so retries can refresh it by CAS without ever resetting revisions.
    // An ordinary edit clears sourceSha256 and is never overwritten by a retry.
    if (!importedAll) {
      try {
        await claim.restore(undefined);
      } catch (error) {
        warnings.push(errorMessage(error));
      }
      continue;
    }
    if (keepSource) {
      try {
        await claim.retain();
        changes.push(...groupChanges);
      } catch (error) {
        warnings.push(
          `${shortenHomePath(source.path)} was not migrated: ${errorMessage(error)}. Rerun doctor to retry safely.`,
        );
      }
      continue;
    }
    try {
      // release() re-verifies the claimed bytes; when they changed it restores
      // the newer file itself and reports HeartbeatClaimChangedError.
      await claim.release({
        archivePath: archivePathForSource(importAgents[0]![0], source.sha256, env),
        verifyDestination: () => {
          const verified = withExistingOpenClawStateDatabaseReadOnly(
            ({ db }) => {
              const storeKey = resolveCronStoreKeyInDatabase(db, storePath, env);
              const jobs = loadedCronStoreFromRows(loadCronRows(db, storeKey)).store.jobs;
              return importAgents.every(([agentId, monitor]) => {
                const job = jobs.find((candidate) => candidate.id === monitor.id);
                const receipt = readDefaultProactiveJobReceiptInDatabase(db, storeKey, agentId);
                return (
                  receipt?.phase === "pending" &&
                  receipt.jobId === monitor.id &&
                  job &&
                  isDeepStrictEqual(
                    projectCronJobThroughStorageCodec(job),
                    projectCronJobThroughStorageCodec(monitor),
                  ) &&
                  isDeepStrictEqual(
                    readScratchStateFromDatabase(db, storeKey, monitor.id),
                    verifiedScratch.get(monitor.id),
                  )
                );
              });
            },
            { env },
          );
          if (!verified) {
            throw new Error(
              "automation or scratch changed before source retirement; the migration claim was retained",
            );
          }
        },
      });
      changes.push(...groupChanges);
    } catch (error) {
      if (error instanceof Error && error.name === HEARTBEAT_CLAIM_CHANGED_ERROR) {
        // The changed file remains authoritative until the pending cutover completes.
        warnings.push(
          `${shortenHomePath(source.path)} was not migrated: ${errorMessage(error)}. Rerun doctor to retry safely.`,
        );
        continue;
      }
      changes.push(...groupChanges);
      warnings.push(
        `${shortenHomePath(source.path)} was migrated but not removed: ${errorMessage(error)}. Rerun doctor to retry safely.`,
      );
    }
  }

  noteDoctorMigrationResult({ changes, warnings, notices });
  return {
    changes,
    warnings,
    ...(notices.length ? { notices } : {}),
    ...(retainedSourceVersions.length
      ? {
          assertRetainedScratchSource: () => {
            for (const source of retainedSourceVersions) {
              assertRetainedHeartbeatSource(source);
            }
          },
        }
      : {}),
  };
}
