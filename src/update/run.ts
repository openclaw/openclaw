import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { stripAnsi } from "../../packages/terminal-core/src/ansi.js";
import {
  assertGlobalUpdateOwner,
  requestUpdateDowngradeConfirmation,
  assertMacosGitForUnownedCheckout,
  ensureGitCheckout,
  resolveGitInstallDir,
  UpdatePreMutationError,
} from "../cli/update-cli/shared.js";
import { unwritablePackageAdvice } from "../cli/update-cli/update-command-admit-service-account.js";
import { mutateConfigFileWithRetry } from "../config/mutate.js";
import { hasErrnoCode, ignoreMissingPath } from "../infra/errno.js";
import { formatErrorMessage, formatUncaughtError } from "../infra/errors.js";
import { gitCommandArgv } from "../infra/git-exec.js";
import { readGitMetadataDirectories, readGitWorktreeBacklink } from "../infra/git-root.js";
import { resolveNodeNpm } from "../infra/node-npm.js";
import { resolveNpmCommand } from "../infra/npm-command.js";
import { compareSemverStrings } from "../infra/npm-registry-spec.js";
import { readPackageReleaseLeases } from "../infra/package-release-lease.js";
import { readDatabaseIdentityBirthtime } from "../infra/sqlite-worker-identity.js";
import {
  captureNamespacedStateLeaseProcessOwner,
  readNamespacedStateLeaseProcessOwnerStatus,
} from "../infra/state-lease-process-owner.js";
import type { UpdateChannel } from "../infra/update-channels.js";
import { resolveUpdateInstallKind } from "../infra/update-check.js";
import {
  resolveDevUpdateTargetRevision,
  type DevUpdateTarget,
} from "../infra/update-dev-target.js";
import { readBuiltGatewayBuildId } from "../infra/update-git-runtime.js";
import { isPackageTargetAlreadyCurrent, resolveGlobalInstallSpec } from "../infra/update-global.js";
import { describeUnavailableMacosSystemGit } from "../infra/update-macos-git.js";
import { inspectUpdateRunDriverAbandonment } from "../infra/update-run-activity.js";
import { sameUpdateRunDriver } from "../infra/update-run-driver.js";
import { UPDATE_RUN_DIAGNOSTIC_LIMIT, UPDATE_RUN_TEXT_LIMIT } from "../infra/update-run-limits.js";
import type { UpdateRunPhasePatch } from "../infra/update-run-mutation.types.js";
import { getUpdateRunAsync, listUpdateRunsAsync } from "../infra/update-run-reader.js";
import { reconcileAbandonedUpdateRunsAsync } from "../infra/update-run-reconciliation.js";
import type {
  FinishUpdateRunInput,
  UpdateRunPhase,
  UpdateRunRecord,
  UpdateRunStep,
} from "../infra/update-run-record.js";
import { assertUpdateRecoveryAdmission } from "../infra/update-run-recovery-admission.js";
import { settleTrialHistory } from "../infra/update-run-trial.js";
import {
  finishUpdateRunAsync,
  recordUpdateRunPhaseAsync,
  recordUpdateRunStepAsync,
  reportReleaseCleanup,
} from "../infra/update-run-write.async.js";
import { describeUnsupportedGit } from "../infra/update-runner-git-commands.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { PostgresRecoveryDatabaseMismatchError } from "../snapshot/database-backup-errors.js";
import { getOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-maintenance-context.js";
import { readStateUpgradeRestoreManifest } from "../state/state-upgrade-restore-manifest.js";
import { scheduleAbsoluteDeadline } from "../utils/absolute-deadline.js";
import { attachLauncher, markForwarding } from "./attach-launcher.js";
import {
  checkUpdateInstallationSlot,
  gitPinDowngradeRisk,
  readGitPinInstallation,
  detectUpdateInstall,
  isNodeOnlyUpdateInstallation,
  resolveInstalledPackageFrontend,
} from "./installation-identity.js";
import { canWriteUpdatePackage } from "./package-write-access.js";
import {
  discardUpdatePostgresRecovery,
  ensurePreparedPostgresRecoveryReceipt,
  PreparedPostgresRecoveryRetainedError,
  PreparedPostgresRecoveryUnavailableError,
  prepareUpdatePostgresRecovery,
} from "./postgres-recovery.js";
import { checkGatewayReleasePin, checkNodeNpm, preflight, runsOnBun } from "./preflight.js";
import { prepareGit, type PrepareResult } from "./prepare-git.js";
import { preparePackage } from "./prepare-package.js";
import { runCheckRelease, runPluginMaintenance } from "./release-commands.js";
import {
  captureServingRelease,
  readReleaseSchemas,
  verifyServingRelease,
  type ServingRelease,
} from "./serving-release.js";
import {
  acquireUpdateLock,
  allocateStaging,
  collectReleases,
  createTrialPending,
  hasReleaseUpdateOwner,
  publishStaging,
  readTrial,
  removeTrial,
  resolvePrefix,
  type Trial,
} from "./store.js";
import {
  gitTargetIsCurrent,
  gitTargetSupportsReleaseUpdates,
  resolveTarget,
  resolveTargetKind,
  type UpdateTarget,
} from "./target.js";

export const PREPARE_DEADLINE_MS = 45 * 60_000;
const unpublishedRecoveryStep = "recovery-artifact-cleanup:unpublished-release";
const releaseIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const recoveryBindingPattern =
  /^([^:]+):(\d+:\d+:-?\d+):(\d+:\d+:-?\d+)(?::(?:git|package))?(:pending|:terminal|:terminal-retired)?$/u;

function recoveryDriversDead(run: UpdateRunRecord) {
  const { driver, previousDrivers, managedHandoff } = run.origin;
  const drivers = [...(driver ? [driver] : []), ...(previousDrivers ?? [])];
  if (!drivers.length || run.steps.some((step) => step.step === "driver:identity-unavailable")) {
    return false;
  }
  if (
    managedHandoff &&
    ![managedHandoff.parent, managedHandoff.helper].every((owner) => {
      const matches = drivers.filter((candidate) => sameUpdateRunDriver(candidate, owner));
      return new Set(matches.map((candidate) => candidate.namespace)).size === 1;
    })
  ) {
    return false;
  }
  const { namespace } = captureNamespacedStateLeaseProcessOwner();
  return drivers.every(({ host, pid, startIdentity, namespace: recorded }) => {
    const startedAt = Number(startIdentity);
    return (
      Number.isSafeInteger(startedAt) &&
      String(startedAt) === startIdentity &&
      readNamespacedStateLeaseProcessOwnerStatus(
        { host, pid, startedAt, namespace: recorded ?? null },
        namespace,
      ) === "dead"
    );
  });
}

function recoveryCleanupStep(run: UpdateRunRecord | undefined) {
  return run?.steps.find((step) => step.step === unpublishedRecoveryStep);
}

async function directoryVersion(file: string, expected?: string) {
  const stat = await fs.lstat(file, { bigint: true }).catch(ignoreMissingPath);
  if (!stat?.isDirectory() || (await fs.realpath(file)) !== file) {
    return undefined;
  }
  const key = `${stat.dev}:${stat.ino}`;
  if (expected === `${key}:${stat.birthtimeNs}`) {
    return expected;
  }
  return `${key}:${readDatabaseIdentityBirthtime(stat)}`;
}

async function hasPublishedRecoveryManifest(container: string, runId: string) {
  const file = path.join(container, ".restore");
  const entry = await fs.lstat(file).catch(ignoreMissingPath);
  if (!entry?.isFile() || entry.nlink !== 1) {
    return false;
  }
  return readStateUpgradeRestoreManifest(file)?.runId === runId;
}

export function writeUpdateChannel(channel: UpdateChannel | undefined) {
  return mutateConfigFileWithRetry({
    base: "source",
    afterWrite: { mode: "auto" },
    mutate: (next) => {
      next.update = { ...next.update, channel };
    },
  });
}

export type UpdateRunOutcome =
  | { status: "pending"; record?: UpdateRunRecord; warning?: string }
  | { status: "current"; version: string; pluginsChanged: boolean }
  | { status: "failed"; reason: string; message: string; record: UpdateRunRecord };

export async function prepareUpdate(params: {
  runId: string;
  runningRoot: string;
  runningVersion: string;
  channel: UpdateChannel;
  tag?: string;
  gitPin?: { ref: string; yes?: boolean; json: boolean };
  requestedChannel?: UpdateChannel;
  sha?: string;
  firstDevSwitch?: { devTarget?: DevUpdateTarget; reapplyLocalOverrides?: boolean };
  node?: string;
  restart?: boolean;
  admitTarget?: (current: boolean, version?: string) => Promise<void>;
  restoreChannel?: () => Promise<void>;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  acceptCapabilities?: boolean;
  onProgress?: (record: UpdateRunRecord) => void;
  signal?: AbortSignal;
}): Promise<UpdateRunOutcome> {
  const timeoutMs = params.timeoutMs ?? PREPARE_DEADLINE_MS;
  const deadline = Date.now() + timeoutMs;
  const remainingMs = () => Math.max(1, deadline - Date.now());
  const probeOptions = () => ({ timeoutMs: Math.min(10_000, remainingMs()) });
  const { channel, sha, signal } = params;
  const { env = process.env, node = process.execPath, tag, requestedChannel } = params;
  const prefix = resolvePrefix(env);
  const recordStep = (step: UpdateRunStep) =>
    recordUpdateRunStepAsync(params.runId, step, { env }).then((r) => r && params.onProgress?.(r));
  const recordPhase = (phase: UpdateRunPhase, patch: UpdateRunPhasePatch = {}) =>
    recordUpdateRunPhaseAsync(params.runId, phase, patch, { env }).then((record) => {
      params.onProgress?.(record);
      return record;
    });
  const finishRun = (result: FinishUpdateRunInput) =>
    finishUpdateRunAsync(params.runId, result, { env });
  let serving: ServingRelease;
  let keepChannel = false;
  let supersededTrial: Trial | undefined;
  const cleanupDeadlineExpired = new DOMException(
    "Recovery cleanup deadline expired",
    "TimeoutError",
  );
  const recoveryAuthority = (expired: DOMException, interrupt?: AbortSignal) => {
    const scope = getOpenClawDatabaseMaintenanceScope();
    const controller = new AbortController();
    const expire = () => controller.abort(expired);
    const cancelDeadline = scheduleAbsoluteDeadline(deadline, expire);
    const signal = AbortSignal.any([
      controller.signal,
      ...(scope?.signal ? [scope.signal] : []),
      ...(interrupt ? [interrupt] : []),
    ]);
    const assertCurrent = () => {
      scope?.assertOwnerCurrent();
      if (Date.now() >= deadline) {
        expire();
      }
      signal.throwIfAborted();
    };
    return { assertCurrent, signal, [Symbol.dispose]: cancelDeadline };
  };
  const discardRecovery = async (
    options: Pick<
      Parameters<typeof discardUpdatePostgresRecovery>[0],
      "releaseRoot" | "runId" | "requireRestoreManifest" | "preserveReceipt"
    >,
    guard: ReturnType<typeof recoveryAuthority>,
  ) => {
    const { assertCurrent, signal } = guard;
    assertCurrent();
    try {
      await discardUpdatePostgresRecovery({ ...options, env, assertCurrent, signal });
    } finally {
      assertCurrent();
    }
  };
  const recordRecoveryCleanup = async (runId: string, detail: string) => {
    const saved = await recordUpdateRunStepAsync(
      runId,
      { step: unpublishedRecoveryStep, status: "completed", detail },
      { env },
    );
    if (
      !saved?.steps.some(
        (step) =>
          step.step === unpublishedRecoveryStep &&
          step.status === "completed" &&
          step.detail === detail,
      )
    ) {
      throw new Error("Could not record unpublished PostgreSQL recovery for later cleanup");
    }
  };
  const bindRecoveryRelease = async (
    runId: string,
    releaseRoot: string,
    prior: UpdateRunStep | undefined,
    disposition: "pending" | "terminal" = "pending",
    preparedKind?: "package" | "git",
  ) => {
    const id = path.basename(path.dirname(releaseRoot));
    if (
      !releaseIdPattern.test(id) ||
      releaseRoot !== path.join(prefix, "releases", id, "openclaw")
    ) {
      throw new Error("Cannot bind PostgreSQL recovery to its release");
    }
    const container = path.join(await fs.realpath(prefix), "releases", id);
    const priorBinding = recoveryBindingPattern.exec(prior?.detail ?? "");
    const release = await directoryVersion(container, priorBinding?.[2]);
    const root = await directoryVersion(path.join(container, "openclaw"), priorBinding?.[3]);
    if (!release || !root) {
      throw new Error("Cannot identify the PostgreSQL recovery release directories");
    }
    const recordedKind = prior?.detail
      ?.split(":")
      .find((part) => part === "git" || part === "package");
    const kind = prior
      ? recordedKind
      : (preparedKind ??
        ((await fs.lstat(path.join(releaseRoot, ".git")).catch(ignoreMissingPath))
          ? "git"
          : undefined));
    const binding = `${id}:${release}:${root}${kind ? ":" + kind : ""}`;
    const pending = `${binding}:${disposition}`;
    if (prior) {
      if (
        prior.status !== "completed" ||
        (prior.detail !== pending &&
          !(
            disposition === "terminal" &&
            (prior.detail === binding + ":pending" ||
              prior.detail === binding + ":terminal-retired")
          ))
      ) {
        throw new Error("PostgreSQL recovery release binding changed; preserve it for inspection");
      }
    }
    if (prior?.detail !== pending && prior?.detail !== binding + ":terminal-retired") {
      await recordRecoveryCleanup(runId, pending);
    }
    if (
      (await directoryVersion(container, release)) !== release ||
      (await directoryVersion(path.join(container, "openclaw"), root)) !== root
    ) {
      throw new Error("PostgreSQL recovery release directories changed");
    }
    return pending;
  };
  const releaseIsUnselected = async (target: string, runId: string) => {
    const trial = await readTrial(prefix);
    const selected = [
      params.runningRoot,
      serving.root,
      path.join(prefix, "openclaw"),
      ...(trial ? [path.resolve(prefix, trial.target), path.resolve(prefix, trial.previous)] : []),
    ];
    return (
      trial?.runId !== runId &&
      !selected.some((root) => path.resolve(root) === target) &&
      !(
        await Promise.all(selected.map((root) => fs.realpath(root).catch(ignoreMissingPath)))
      ).includes(target)
    );
  };
  const retryRecoveryRelease = async (runId: string, detail: string, interrupt?: AbortSignal) => {
    const [, id, release, root, pending] = recoveryBindingPattern.exec(detail) ?? [];
    if (
      !id ||
      !release ||
      !root ||
      (pending && pending !== ":pending") ||
      !releaseIdPattern.test(id)
    ) {
      return;
    }
    const physicalPrefix = await fs.realpath(prefix);
    const container = path.join(physicalPrefix, "releases", id);
    const target = path.join(container, "openclaw");
    const recovery = path.join(container, ".postgres-recovery");
    if ((await directoryVersion(container, release)) !== release) {
      return;
    }
    const canRemove = async () =>
      !(await fs.lstat(path.join(container, ".restore")).catch(ignoreMissingPath)) &&
      (await releaseIsUnselected(target, runId)) &&
      readPackageReleaseLeases(physicalPrefix, id).live === 0;
    if (!(await canRemove())) {
      return;
    }
    using guard = recoveryAuthority(cleanupDeadlineExpired, interrupt);
    if ((await directoryVersion(target, root)) !== root) {
      if (
        !pending &&
        !(await fs.lstat(target).catch(ignoreMissingPath)) &&
        (await fs.readdir(container)).length === 0
      ) {
        await verifyServingRelease(serving, env);
        if ((await directoryVersion(container, release)) !== release || !(await canRemove())) {
          return;
        }
        guard.assertCurrent();
        await fs.rmdir(container);
      }
      return;
    }
    const stillUnselected = async () =>
      (await directoryVersion(container, release)) === release &&
      (await directoryVersion(target, root)) === root &&
      (await canRemove());
    const discard = async (preserveReceipt: boolean) => {
      if ((await fs.realpath(recovery).catch(ignoreMissingPath)) !== recovery) {
        return false;
      }
      const receipt = await fs
        .lstat(path.join(recovery, "receipts.sqlite"))
        .catch(ignoreMissingPath);
      if (!receipt?.isFile() || receipt.nlink !== 1 || !(await stillUnselected())) {
        return false;
      }
      await verifyServingRelease(serving, env);
      guard.assertCurrent();
      try {
        await discardUpdatePostgresRecovery({
          releaseRoot: target,
          runId,
          env,
          ...(preserveReceipt ? { preserveReceipt } : {}),
          assertCurrent: guard.assertCurrent,
          signal: guard.signal,
        });
      } catch (error) {
        if (!(error instanceof PreparedPostgresRecoveryRetainedError)) {
          throw error;
        }
        createSubsystemLogger("update").warn(
          "Unpublished PostgreSQL recovery images were retained for inspection.",
        );
        return false;
      } finally {
        guard.assertCurrent();
      }
      return true;
    };
    const kind = detail.split(":").find((part) => part === "git" || part === "package");
    if (kind === "git" && !(await fs.lstat(path.join(target, ".git")).catch(ignoreMissingPath))) {
      return;
    }
    if (pending) {
      if (!(await discard(true))) {
        return;
      }
      await recordRecoveryCleanup(runId, detail.slice(0, -":pending".length));
    }
    if (
      ((await fs.lstat(recovery).catch(ignoreMissingPath)) && !(await discard(false))) ||
      (await fs.lstat(recovery).catch(ignoreMissingPath)) ||
      !(await stillUnselected())
    ) {
      return;
    }
    await verifyServingRelease(serving, env);
    const marker = await fs.lstat(path.join(target, ".git")).catch(ignoreMissingPath);
    guard.assertCurrent();
    if (marker) {
      const metadata = marker.isFile() && readGitMetadataDirectories(target);
      if (
        !metadata ||
        path.dirname(metadata.gitDir) !== path.join(metadata.commonDir, "worktrees") ||
        readGitWorktreeBacklink(metadata.gitDir) !== target
      ) {
        throw new Error("Cannot verify the abandoned release's Git worktree registration");
      }
      const locked = async () =>
        (await fs.lstat(path.join(metadata.gitDir, "locked")).catch(ignoreMissingPath))?.isFile();
      if (await locked()) {
        guard.assertCurrent();
        return;
      }
      const stagedSha = (await getUpdateRunAsync(runId, { env }))?.target.sha;
      if (!stagedSha || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(stagedSha)) {
        return;
      }
      const cleanStagedHead = async () => {
        const status = await runCommandWithTimeout(
          gitCommandArgv(target, [
            "status",
            "--porcelain=v2",
            "--branch",
            "--untracked-files=all",
            "--",
          ]),
          {
            timeoutMs: Math.min(30_000, remainingMs()),
            signal: guard.signal,
            killProcessTree: true,
          },
        );
        guard.assertCurrent();
        return (
          status.code === 0 &&
          !status.stdoutTruncatedBytes &&
          status.stdout.replaceAll("\r\n", "\n") ===
            `# branch.oid ${stagedSha}\n# branch.head (detached)\n`
        );
      };
      guard.assertCurrent();
      if (!(await cleanStagedHead())) {
        return;
      }
      guard.assertCurrent();
      try {
        const removal = await runCommandWithTimeout(
          gitCommandArgv(
            metadata.commonDir,
            ["worktree", "remove", "--", target],
            ["status.showUntrackedFiles=all"],
          ),
          {
            timeoutMs: Math.min(30_000, remainingMs()),
            signal: guard.signal,
            killProcessTree: true,
          },
        );
        if (removal.code !== 0) {
          throw new Error("Could not unregister the abandoned release's Git worktree");
        }
      } catch (error) {
        guard.assertCurrent();
        if (await locked()) {
          guard.assertCurrent();
          return;
        }
        if (!(await cleanStagedHead())) {
          return;
        }
        throw error;
      }
      guard.assertCurrent();
      if (
        (await fs.lstat(target).catch(ignoreMissingPath)) ||
        (await directoryVersion(container, release)) !== release ||
        !(await canRemove())
      ) {
        return;
      }
    } else {
      if (kind !== "package" || !(await stillUnselected())) {
        return;
      }
      guard.assertCurrent();
      await fs.rm(target, { recursive: true });
    }
    if ((await directoryVersion(container, release)) !== release || !(await canRemove())) {
      return;
    }
    guard.assertCurrent();
    try {
      await fs.rmdir(container);
    } catch (error) {
      if (!hasErrnoCode(error, "ENOTEMPTY") && !hasErrnoCode(error, "EEXIST")) {
        throw error;
      }
    }
  };
  const retainedCleanup = (error: unknown, terminal: boolean) =>
    error instanceof PreparedPostgresRecoveryRetainedError ||
    (terminal &&
      error instanceof PreparedPostgresRecoveryUnavailableError &&
      (error.cause instanceof PreparedPostgresRecoveryRetainedError ||
        error.cause instanceof PostgresRecoveryDatabaseMismatchError));
  const settleTerminalRecovery = async (
    runId: string,
    target: string,
    detail: string,
    matches: (run: UpdateRunRecord) => Promise<boolean>,
    guard: ReturnType<typeof recoveryAuthority>,
  ) => {
    const stillBound = async (expected: string) => {
      const run = await getUpdateRunAsync(runId, { env });
      const step = recoveryCleanupStep(run);
      const bound =
        run && step?.status === "completed" && step.detail === expected && (await matches(run));
      guard.assertCurrent();
      return bound;
    };
    await verifyServingRelease(serving, env);
    if (!(await stillBound(detail))) {
      return;
    }
    let current = detail;
    if (detail.endsWith(":terminal")) {
      await discardRecovery(
        {
          releaseRoot: target,
          runId,
          requireRestoreManifest: true,
          preserveReceipt: true,
        },
        guard,
      );
      if (!(await stillBound(detail))) {
        return;
      }
      current = detail + "-retired";
      await recordRecoveryCleanup(runId, current);
      if (!(await stillBound(current))) {
        return;
      }
    }
    await discardRecovery({ releaseRoot: target, runId, requireRestoreManifest: true }, guard);
    if (await stillBound(current)) {
      await recordRecoveryCleanup(runId, "terminal-cleaned");
    }
  };
  const retryUnpublishedRecovery = async (selected: Trial | null) => {
    const seen = [params.runId];
    const keep: string[] = [];
    const physicalPrefix = await fs.realpath(prefix);
    for (;;) {
      const runs = await listUpdateRunsAsync(
        { completedStep: unpublishedRecoveryStep, limit: 100, excludeRunIds: seen },
        { env },
        { current: true },
      );
      for (const run of runs) {
        const detail = recoveryCleanupStep(run)?.detail;
        const id = detail?.split(":", 1)[0];
        if (!detail || !id || !releaseIdPattern.test(id)) {
          continue;
        }
        const container = path.join(physicalPrefix, "releases", id);
        const target = path.join(container, "openclaw");
        const binding = recoveryBindingPattern.exec(detail);
        const historical = run.status === "succeeded" && binding?.[4] === ":pending";
        let verifiedCleanup = false;
        try {
          if (!(await fs.lstat(container).catch(ignoreMissingPath))) {
            continue;
          }
          verifiedCleanup =
            historical &&
            selected?.runId !== run.runId &&
            (await directoryVersion(container, binding[2])) === binding[2] &&
            (await directoryVersion(target, binding[3])) === binding[3] &&
            !(await fs
              .lstat(path.join(container, ".postgres-recovery"))
              .catch(ignoreMissingPath)) &&
            (await hasPublishedRecoveryManifest(container, run.runId));
        } catch (error) {
          if (!historical) {
            throw error;
          }
        }
        if (verifiedCleanup && (await releaseIsUnselected(target, run.runId))) {
          continue;
        }
        keep.push(target);
        if (!detail.includes(":terminal") && run.status !== "failed" && run.status !== "running") {
          continue;
        }
        if (binding?.[4] === ":terminal" || binding?.[4] === ":terminal-retired") {
          if (selected?.runId === run.runId || !(await releaseIsUnselected(target, run.runId))) {
            continue;
          }
          const matches = async () =>
            (await directoryVersion(container, binding[2])) === binding[2] &&
            (await directoryVersion(target, binding[3])) === binding[3] &&
            (await releaseIsUnselected(target, run.runId));
          try {
            using guard = recoveryAuthority(cleanupDeadlineExpired, signal);
            await settleTerminalRecovery(run.runId, target, detail, matches, guard);
          } catch (error) {
            if (!retainedCleanup(error, true)) {
              throw error;
            }
          }
          continue;
        }
        if (
          (run.status === "running" ||
            run.origin.managedHandoff ||
            run.reason === "abandoned" ||
            run.reason === "handoff-terminated") &&
          !recoveryDriversDead(run)
        ) {
          continue;
        }
        if (run.status === "running") {
          const rule = inspectUpdateRunDriverAbandonment(run, {});
          if (
            (rule !== "inactive-driver-dead" && rule !== "handoff-terminated") ||
            !recoveryBindingPattern.test(detail) ||
            !(await releaseIsUnselected(target, run.runId))
          ) {
            continue;
          }
          using guard = recoveryAuthority(cleanupDeadlineExpired, signal);
          await verifyServingRelease(serving, env);
          guard.assertCurrent();
          const [settled] = await reconcileAbandonedUpdateRunsAsync(
            { runIds: [run.runId] },
            { env, signal: guard.signal },
          );
          guard.assertCurrent();
          if (settled?.status !== "failed") {
            continue;
          }
        }
        await retryRecoveryRelease(run.runId, detail, signal);
      }
      if (runs.length < 100) {
        return keep;
      }
      seen.push(...runs.map((run) => run.runId));
    }
  };
  const discardPriorRecovery = async (trial: Trial, interrupt?: AbortSignal) => {
    const target = path.resolve(prefix, trial.target);
    using guard = recoveryAuthority(cleanupDeadlineExpired, interrupt);
    try {
      guard.assertCurrent();
      const prior =
        trial.phase === "pending"
          ? undefined
          : recoveryCleanupStep(await getUpdateRunAsync(trial.runId, { env }));
      guard.assertCurrent();
      const binding = recoveryBindingPattern.exec(prior?.detail ?? "");
      if (
        prior?.detail &&
        binding &&
        (binding[4] === ":pending" ||
          binding[4] === ":terminal" ||
          binding[4] === ":terminal-retired")
      ) {
        const physicalTarget = path.join(
          await fs.realpath(prefix),
          "releases",
          binding[1]!,
          "openclaw",
        );
        const matches = async (run: UpdateRunRecord) =>
          releaseIdPattern.test(binding[1]!) &&
          target === path.join(prefix, "releases", binding[1]!, "openclaw") &&
          ((trial.phase === "committed" &&
            trial.outcome?.status === "succeeded" &&
            run.status === "succeeded") ||
            (trial.phase === "rolled-back" &&
              trial.outcome?.status === "rolled-back" &&
              run.status === "failed")) &&
          (await fs.realpath(target).catch(ignoreMissingPath)) === physicalTarget &&
          (await directoryVersion(path.dirname(physicalTarget), binding[2])) === binding[2] &&
          (await directoryVersion(physicalTarget, binding[3])) === binding[3] &&
          isDeepStrictEqual(await readTrial(prefix), trial);
        await settleTerminalRecovery(trial.runId, physicalTarget, prior.detail, matches, guard);
      } else {
        await discardRecovery(
          {
            releaseRoot: target,
            runId: trial.runId,
            requireRestoreManifest: trial.phase !== "pending",
          },
          guard,
        );
      }
    } catch (error) {
      if (error === cleanupDeadlineExpired) {
        return false;
      }
      const terminal = trial.phase === "committed" || trial.phase === "rolled-back";
      if (!retainedCleanup(error, terminal)) {
        throw error;
      }
      if (terminal && isDeepStrictEqual(await readTrial(prefix), trial)) {
        const currentLocator = recoveryCleanupStep(await getUpdateRunAsync(trial.runId, { env }));
        await bindRecoveryRelease(
          trial.runId,
          path.resolve(prefix, trial.target),
          currentLocator,
          "terminal",
        );
      }
      createSubsystemLogger("update").warn(
        "Prior-trial PostgreSQL recovery images were retained for inspection.",
      );
    }
    return Date.now() < deadline;
  };
  const interrupted: FinishUpdateRunInput = { status: "failed", reason: "interrupted" };
  const interruptSuperseded = async (runId: string) => {
    if ((await getUpdateRunAsync(runId, { env }))?.status === "running") {
      await finishUpdateRunAsync(runId, interrupted, { env });
    }
  };
  const maintainPlugins = async (root: string) => {
    const { plugins, step } = await runPluginMaintenance({
      root,
      node,
      env,
      channel,
      timeoutMs: remainingMs(),
      acceptCapabilities: params.acceptCapabilities,
    });
    await recordStep(step);
    return plugins?.changed === true;
  };
  const current = async (version: string): Promise<UpdateRunOutcome> => {
    await verifyServingRelease(serving);
    await params.admitTarget?.(true);
    if (supersededTrial) {
      if (Date.now() >= deadline) {
        return cleanupTimedOut();
      }
      const recovery = path.join(
        path.dirname(path.resolve(prefix, supersededTrial.target)),
        ".postgres-recovery",
      );
      const oldRunId = supersededTrial.runId;
      const stillPendingWithoutRecovery = async () =>
        !recoveryCleanupStep(await getUpdateRunAsync(oldRunId, { env })) &&
        !(await fs.lstat(recovery).catch(ignoreMissingPath)) &&
        isDeepStrictEqual(await readTrial(prefix), supersededTrial);
      const activationInProgress = () =>
        fail(
          "update-running",
          "A prepared update is awaiting or undergoing activation. Let the Gateway finish that update before trying again.",
        );
      if (!(await stillPendingWithoutRecovery())) {
        return activationInProgress();
      }
      await interruptSuperseded(supersededTrial.runId);
      if (!(await stillPendingWithoutRecovery())) {
        return activationInProgress();
      }
      await removeTrial(prefix);
    }
    const pluginsChanged = await maintainPlugins(serving.root);
    params.signal?.throwIfAborted();
    await finishRun({ status: "skipped", reason: "already-current" });
    keepChannel = true;
    return { status: "current", version, pluginsChanged };
  };
  const fail = async (reason: string, message: string, output = "") => {
    const text = stripAnsi(output).trim();
    const cause = /^.{0,20}?\w{0,40}Error\b(?:.|\n(?!\s+at )){0,300}/mu.exec(text)?.[0] ?? "";
    const lead = text.slice(-UPDATE_RUN_TEXT_LIMIT).includes(cause) ? "" : `${cause}\n…\n`;
    const tail = sliceUtf16Safe(`\n${text}`, lead.length - UPDATE_RUN_TEXT_LIMIT - 1);
    const detail = lead + tail.replace(/^(?:[^\n]{0,200}\n|.)/su, "");
    const skipped = reason === "cancelled" || reason === "downgrade-confirmation-required";
    const record = await finishRun({
      status: skipped ? "skipped" : "failed",
      reason,
      nextAction: message,
      ...(detail ? { diagnostics: { failure: { step: "outcome", detail } } } : {}),
    });
    return { status: "failed" as const, reason, message, record };
  };
  const timedOut = () =>
    fail("timeout", "The update timed out. No new version was activated. Run the update again.");
  const cleanupTimedOut = () =>
    fail(
      "timeout",
      "The update timed out during cleanup of the previous trial. Run the update again.",
    );
  const resolveCandidate = (options: Parameters<typeof resolveTarget>[0]) =>
    resolveTarget(options).catch((error: unknown) => {
      throw error instanceof UpdatePreMutationError
        ? error
        : new UpdatePreMutationError("no-target", `No update target: ${formatErrorMessage(error)}`);
    });
  let staging: Awaited<ReturnType<typeof allocateStaging>> | undefined;
  let releaseRoot: string | undefined;
  let preparedRecovery: string | null | undefined;
  let trialPublished = false;
  let gitCheckout: string | undefined;
  let lock: Awaited<ReturnType<typeof acquireUpdateLock>> | undefined;
  try {
    lock = await acquireUpdateLock({ runId: params.runId, deadlineMs: timeoutMs }, prefix);
    if (!lock.acquired) {
      return await fail("update-running", `Update ${lock.lock.runId} is already running.`);
    }
    await using cleanup = new AsyncDisposableStack();
    const { release } = lock;
    cleanup.defer(() => release().catch(() => undefined));
    cleanup.defer(async () => {
      if (!keepChannel) {
        await params.restoreChannel?.();
      }
    });
    try {
      signal?.throwIfAborted();
      const trial = await readTrial(prefix);
      if (trial?.phase === "trial" || trial?.phase === "restoring") {
        return await fail(
          "update-running",
          "An earlier update has not finished. If the Gateway is stopped, start it to finish the pending update. If it is already starting, wait for it to finish, then update again.",
        );
      }
      supersededTrial = trial?.phase === "pending" ? trial : undefined;
      const superseded = supersededTrial?.runId;
      await checkUpdateInstallationSlot(params.runningRoot, env);
      await assertUpdateRecoveryAdmission({ env });
      const pin = params.gitPin;
      let target: UpdateTarget | undefined;
      let owner: Awaited<ReturnType<typeof readGitPinInstallation>>;
      if (pin) {
        target = await resolveCandidate({
          kind: "git",
          channel,
          checkout: params.runningRoot,
          ...(sha ? { sha } : { tag: pin.ref }),
          timeoutMs: remainingMs(),
        });
        owner = await readGitPinInstallation(params.runningRoot, env);
        const version = owner ? owner.version : params.runningVersion;
        if (!pin.yes && gitPinDowngradeRisk(version, target.version) !== false) {
          await recordPhase("requested", { before: { version } });
          const controller = new AbortController();
          const cancelDeadline = scheduleAbsoluteDeadline(deadline, () => controller.abort());
          const decision = await requestUpdateDowngradeConfirmation({
            json: pin.json,
            currentVersion: version ?? "an unknown Gateway version",
            targetVersion: target.version,
            tag: pin.ref,
            signal: controller.signal,
          }).finally(cancelDeadline);
          if (controller.signal.aborted || Date.now() >= deadline) {
            return await timedOut();
          }
          if (decision === "cancelled") {
            return await fail("cancelled", "Update cancelled.");
          }
          if (decision !== "confirmed") {
            return await fail(
              "downgrade-confirmation-required",
              "Run the update interactively or use --yes to confirm the possible downgrade.",
            );
          }
        }
      }
      serving = await captureServingRelease({
        runningRoot: owner?.root ?? params.runningRoot,
        runningVersion: owner?.version ?? params.runningVersion,
        prefix,
        trial,
        env,
      });
      const servingVersion = owner ? owner.version : serving.version;
      const knownBuild =
        !owner ||
        (serving.selection && owner.root === serving.root && servingVersion === serving.version);
      const servingSha = knownBuild ? serving.sha : null;
      const runningRoot = serving.root;
      if (pin || serving.selection) {
        await recordPhase("requested", {
          before: {
            version: servingVersion,
            sha: servingSha,
            buildId: knownBuild ? serving.selection?.capture.release.build : undefined,
          },
        });
      }
      await settleTrialHistory(trial, undefined, env);
      const excludeRunIds = superseded ? [params.runId, superseded] : [params.runId];
      for (;;) {
        const unfinished = await listUpdateRunsAsync(
          {
            active: true,
            limit: 100,
            excludeRunIds,
          },
          { env },
          { current: true },
        );
        if (unfinished.length === 0) {
          break;
        }
        for (const run of unfinished) {
          if (recoveryCleanupStep(run)) {
            excludeRunIds.push(run.runId);
            continue;
          }
          await finishUpdateRunAsync(run.runId, interrupted, { env });
        }
      }
      const missingGit = await describeUnavailableMacosSystemGit(
        runCommandWithTimeout,
        probeOptions(),
      );
      const install = missingGit
        ? ({ kind: "package" } as const)
        : await detectUpdateInstall(runningRoot);
      const packageInstall = install.kind === "package";
      const targetKind = resolveTargetKind(install.kind, requestedChannel);
      const residentPackage = packageInstall && (await hasReleaseUpdateOwner(env));
      if (packageInstall && !residentPackage && (await isNodeOnlyUpdateInstallation(env))) {
        return await fail(
          "package-installer-owned",
          "No local Gateway can activate a release trial on this node-only installation. Nothing was staged. Rerun openclaw update to use its package installer.",
        );
      }
      const ownership = { root: runningRoot, installKind: install.kind, timeoutMs: remainingMs() };
      await assertGlobalUpdateOwner(ownership);
      if (
        trial &&
        ((trial.phase === "committed" && trial.outcome?.status === "succeeded") ||
          (trial.phase === "rolled-back" && trial.outcome?.status === "rolled-back"))
      ) {
        if (!(await discardPriorRecovery(trial, signal))) {
          return await cleanupTimedOut();
        }
      }
      const retainedRecovery = await retryUnpublishedRecovery(trial);
      if (missingGit) {
        await assertMacosGitForUnownedCheckout(ownership, { missingGit });
      }
      const nodeNpm = runsOnBun(node) ? undefined : resolveNodeNpm(node, env);
      if (targetKind === "package" && !params.firstDevSwitch && nodeNpm) {
        const refusal = await checkNodeNpm(nodeNpm, env, probeOptions().timeoutMs);
        if (refusal) {
          return await fail("missing-tool", refusal.message, refusal.detail);
        }
      }
      const releases = path.join(await fs.realpath(prefix), "releases") + path.sep;
      const globalPackage = targetKind === "package" && !runningRoot.startsWith(releases);
      const firstSwitch = params.firstDevSwitch;
      if (firstSwitch) {
        const servingPackage =
          residentPackage && serving.selection
            ? runningRoot === (await fs.realpath(params.runningRoot)) &&
              (await resolveUpdateInstallKind(runningRoot, { timeoutMs: remainingMs() })) ===
                "package"
            : globalPackage;
        if (!servingPackage || channel !== "dev" || tag !== undefined || sha !== undefined) {
          return await fail(
            "installation-mismatch",
            "This package-to-Git switch does not match the serving installation. Run the update from the selected installation without a package tag or Git SHA.",
          );
        }
      }
      const fileTag = tag?.startsWith("file:") ? path.resolve(tag.slice(5)) : undefined;
      const frontend = fileTag && (await resolveInstalledPackageFrontend(fileTag));
      const gitIsCurrent = async () =>
        !firstSwitch &&
        target?.kind === "git" &&
        !(pin && sha && (superseded || serving.selection?.sourceRollback)) &&
        (await gitTargetIsCurrent(target, servingSha, remainingMs()));
      if (pin) {
        await params.admitTarget?.(await gitIsCurrent());
        if (Date.now() >= deadline) {
          return await timedOut();
        }
      }
      const keep = [runningRoot, params.runningRoot, ...retainedRecovery];
      const spec = resolveGlobalInstallSpec({ packageName: "openclaw", tag: tag ?? "latest", env });
      if (spec.startsWith("file:") || spec.startsWith(".") || path.isAbsolute(spec)) {
        keep.push(path.resolve(spec.replace(/^file:/u, "")));
      }
      const pinRefusal = await checkGatewayReleasePin(prefix, env);
      if (pinRefusal) {
        return await fail(pinRefusal.reason, pinRefusal.message);
      }
      const collected = await collectReleases(prefix, { env, keep, reclaimSurplus: true }).catch(
        (e: unknown) => ({ warnings: [`Release collection failed: ${formatErrorMessage(e)}`] }),
      );
      await reportReleaseCleanup(collected.warnings, params.runId, env);
      staging = await allocateStaging({}, prefix);
      if (firstSwitch) {
        const unsupported = await describeUnsupportedGit(runCommandWithTimeout, probeOptions());
        if (unsupported) {
          return await fail("git-version-unsupported", unsupported);
        }
        const clone = await ensureGitCheckout({
          dir: resolveGitInstallDir(),
          timeoutMs: remainingMs(),
        });
        if (clone.step && clone.step.exitCode !== 0) {
          return await fail("git-clone-failed", clone.step.stderrTail || "Git clone failed.");
        }
        gitCheckout = clone.checkoutDir;
      } else if (targetKind === "git" && install.kind === "git") {
        gitCheckout = install.checkout;
      }
      target ??= await resolveCandidate({
        kind: firstSwitch ? "git" : targetKind,
        channel,
        checkout: gitCheckout,
        tag,
        sha:
          sha ?? (firstSwitch?.devTarget && resolveDevUpdateTargetRevision(firstSwitch.devTarget)),
        timeoutMs: remainingMs(),
        staging: staging.path,
        npm: nodeNpm,
        onReplaySkipped: async (detail) => {
          await recordStep({ step: "prepare:local-replay", status: "completed", detail });
        },
      });
      await recordPhase("staging", {
        target: {
          kind: target.kind,
          version: target.version,
          ...(target.kind === "git" ? { sha: target.sha } : {}),
        },
      });
      const packageTarget = packageInstall && target.kind === "package" ? target : undefined;
      const alreadyCurrent = packageTarget
        ? isPackageTargetAlreadyCurrent({
            currentVersion: serving.version,
            targetVersion: packageTarget.version,
            target: packageTarget.spec,
          })
        : await gitIsCurrent();
      if (alreadyCurrent) {
        return await current(target.version);
      }
      const sameVersion = packageTarget?.version === serving.version;
      if (!sameVersion) {
        await params.admitTarget?.(false, packageTarget?.version);
      }
      if (!(await canWriteUpdatePackage(runningRoot, install.kind, env))) {
        return await fail(
          "package-not-writable",
          `The global package at ${runningRoot} is not writable. ${await unwritablePackageAdvice(env, runningRoot, packageTarget?.spec, params.restart)}`,
        );
      }
      const onStep = (name: string, status: UpdateRunStep["status"], detail?: string) => {
        const at = status === "in_progress" ? "startedAtMs" : "endedAtMs";
        const stamp = detail && status === "in_progress" ? {} : { [at]: Date.now() };
        return recordStep({ step: `prepare:${name}`, status, detail, ...stamp });
      };
      const checked = await preflight({
        target,
        runningRoot,
        prefix,
        node,
        env,
        onStep: onStep.bind(null, "databases"),
        checkoutToCheck: firstSwitch && target.kind === "git" ? target.checkout : undefined,
      });
      if (!checked.ok) {
        return await fail(checked.reason, checked.message);
      }
      await verifyServingRelease(serving, env);
      if (target.kind === "git") {
        const supported = await gitTargetSupportsReleaseUpdates(
          target.checkout,
          target.sha,
          remainingMs(),
        ).catch(() => undefined);
        if (supported === undefined) {
          return await fail(
            "git-target-lookup-failed",
            "Git could not read the selected version to check whether it supports updates. No new version was activated. Check that your checkout is complete, then retry the update.",
          );
        }
        if (!supported) {
          return await fail(
            "release-updates-unsupported",
            `This commit predates release updates. In your OpenClaw Git checkout, run: git checkout ${target.sha} && pnpm install --frozen-lockfile && pnpm build && pnpm ui:build. No new version was activated.`,
          );
        }
      }
      const build = { staging: staging.path, node, env, timeoutMs: remainingMs(), onStep };
      const prepared: PrepareResult =
        target.kind === "git"
          ? await prepareGit({
              ...build,
              checkout: target.checkout,
              runningRoot,
              sha: target.sha,
              replayedRoot: target.replayedRoot,
              nodeEngine: target.engines?.node,
            })
          : await preparePackage({
              ...build,
              spec: target.spec,
              archivePath: target.archivePath,
              npm: nodeNpm ? [nodeNpm.command] : resolveNpmCommand([]),
            });
      if (!prepared.ok) {
        params.signal?.throwIfAborted();
        return await fail(
          prepared.reason,
          firstSwitch
            ? `The dev build at ${target.kind === "git" ? target.sha.slice(0, 12) : target.version} could not be built. No new version was activated. Run \`openclaw update --channel dev\` again after the next dev commit, or stay on your current channel with \`openclaw update\`.`
            : "The new version could not be built. No new version was activated.",
          prepared.stderrTail,
        );
      }
      const buildId = (await readBuiltGatewayBuildId(prepared.releaseRoot)) ?? undefined;
      if (firstSwitch?.reapplyLocalOverrides) {
        const { captureLocalPackageOverrides, applyLocalPackageOverrides } =
          await import("../infra/package-local-overrides.js");
        const plan = await captureLocalPackageOverrides({ packageRoot: serving.root, env });
        const replay = await applyLocalPackageOverrides({
          packageRoot: prepared.releaseRoot,
          plan,
          reapply: true,
          builtWorktree: true,
        });
        const detail = [
          ...(replay.recoveryDir ? [`Recovery bundle: ${replay.recoveryDir}`] : []),
          ...(replay.status === "applied"
            ? [`Local changes reapplied: ${replay.applied}.`]
            : replay.warnings),
          ...(replay.conflicts[0] ? [`File not reapplied: ${replay.conflicts[0].path}.`] : []),
        ].join(" ");
        if (replay.status === "error") {
          return await fail("local-overrides-failed", detail);
        }
        await recordStep({
          step: "local-overrides",
          status: replay.warnings.length ? "failed" : "completed",
          detail: detail || "No local changes to reapply.",
        });
      }
      if (sameVersion && buildId && buildId === (await readBuiltGatewayBuildId(runningRoot))) {
        return await current(prepared.version);
      }
      await params.admitTarget?.(false);
      await recordPhase("validating");
      if (target.kind === "package") {
        const modules = await fs.readdir(path.join(prepared.releaseRoot, "dist"));
        if (
          !["check-release", "gateway-trial"].every((name) =>
            modules.some((file) => new RegExp(`^${name}(?:-[\\w-]+)?\\.m?js$`).test(file)),
          )
        ) {
          return await fail(
            "release-updates-unsupported",
            target.schemaVersions
              ? `This version predates release updates. To install it manually, run: npm i -g ${JSON.stringify(`openclaw@${target.version}`)}. No new version was activated.`
              : "This version predates release updates and does not say which databases it can read, so it may not start with your current data. No new version was activated. Before installing it manually, back up your data and read https://docs.openclaw.ai/cli/update/repair-and-recovery#downgrade.",
          );
        }
      }
      const checkStartedAtMs = Date.now();
      const verdict = await runCheckRelease(prepared.releaseRoot, node, env, deadline - Date.now());
      if (verdict.candidate) {
        const warnings = verdict.candidate.warnings ?? [];
        await recordPhase("validating", {
          origin: {
            releaseAdmission: {
              owner: "candidate",
              candidateVersion: prepared.version,
              verdict: verdict.ok ? "admit" : "refuse",
              ...(verdict.reason ? { reason: verdict.reason } : {}),
              warnings: warnings.slice(0, UPDATE_RUN_DIAGNOSTIC_LIMIT),
            },
          },
          step: {
            step: "candidate-release-check",
            status: verdict.ok ? "completed" : "failed",
            startedAtMs: checkStartedAtMs,
            endedAtMs: Date.now(),
          },
        });
      }
      params.signal?.throwIfAborted();
      if (!verdict.ok) {
        return await fail(
          "release-check-failed",
          `The new version failed its checks: ${verdict.reason ?? "unknown"}. No new version was activated.`,
          verdict.detail,
        );
      }
      await verifyServingRelease(serving);
      releaseRoot = await publishStaging(staging, { deadlineAtMs: deadline, signal });
      if (target.kind === "git") {
        const repaired = await runCommandWithTimeout(
          ["git", "-C", target.checkout, "worktree", "repair", releaseRoot],
          { timeoutMs: 30_000 },
        );
        if (repaired.code !== 0) {
          return await fail(
            "release-registration-failed",
            "The new version could not be registered with Git. No new version was activated.",
            repaired.stderr,
          );
        }
      }
      const sources = verdict.candidate?.postgresRecoverySources;
      using capture = sources?.length
        ? recoveryAuthority(
            new DOMException("Recovery preparation deadline expired", "TimeoutError"),
            signal,
          )
        : undefined;
      if (capture && sources) {
        const startedAtMs = Date.now();
        await recordStep({ step: "recovery:prepare", status: "in_progress", startedAtMs });
        capture.assertCurrent();
        try {
          await ensurePreparedPostgresRecoveryReceipt({ releaseRoot, runId: params.runId });
        } catch (error) {
          if (
            await fs
              .lstat(path.join(path.dirname(releaseRoot), ".postgres-recovery"))
              .catch(ignoreMissingPath)
          ) {
            preparedRecovery = null;
          }
          throw error;
        }
        capture.assertCurrent();
        preparedRecovery = null;
        preparedRecovery = await bindRecoveryRelease(
          params.runId,
          releaseRoot,
          recoveryCleanupStep(await getUpdateRunAsync(params.runId, { env })),
          "pending",
          target.kind,
        );
        capture.assertCurrent();
        const recovery = await prepareUpdatePostgresRecovery({
          releaseRoot,
          runId: params.runId,
          sourcePaths: sources,
          env,
          signal: capture.signal,
          assertCurrent: capture.assertCurrent,
        });
        capture.assertCurrent();
        await verifyServingRelease(serving, env);
        await recordStep({
          step: "recovery:prepare",
          status: "completed",
          startedAtMs,
          endedAtMs: Date.now(),
          detail: `${recovery.prepared} PostgreSQL recovery images prepared; ${recovery.changed} stores changed during capture and will be copied at startup.`,
        });
      }
      const warnings: string[] = [];
      const { launcher, previous } = await attachLauncher({
        prefix,
        runningRoot,
        selected: serving.selection?.capture.target,
        convertService: globalPackage,
        preferPatchedNode: params.restart ?? true,
        env,
        warn: (message) => warnings.push(message),
      });
      if (target.kind === "git" && target.checkout !== runningRoot) {
        await markForwarding(target.checkout, launcher, env);
      }
      if (warnings.length > 0) {
        await recordStep({
          step: "service-definition",
          status: "completed",
          detail: warnings.join("\n"),
        });
      }
      if (servingVersion && (compareSemverStrings(servingVersion, prepared.version) ?? 0) > 0) {
        const schemas = await readReleaseSchemas(releaseRoot);
        if (
          !schemas ||
          (knownBuild &&
            serving.schemas &&
            schemas.state <= serving.schemas.state &&
            schemas.agent <= serving.schemas.agent)
        ) {
          await maintainPlugins(releaseRoot);
        }
      }
      if (frontend) {
        try {
          await markForwarding(frontend.root, launcher, env);
        } catch (error) {
          await recordStep({
            step: "forwarding",
            status: "failed",
            detail: `The npm entry could not be attached to the resident launcher: ${formatErrorMessage(error)}. It remains a separate CLI.`,
          });
        }
      }
      params.signal?.throwIfAborted();
      const record = await recordPhase("activating", {
        after: {
          version: prepared.version,
          ...(firstSwitch && target.kind === "git" ? { sha: target.sha } : {}),
          ...(buildId ? { buildId } : {}),
        },
      });
      await verifyServingRelease(serving, env);
      let supersededRecovery: string | undefined;
      if (supersededTrial) {
        const priorRoot = path.resolve(prefix, supersededTrial.target);
        const container = path.dirname(priorRoot);
        const prior = recoveryCleanupStep(await getUpdateRunAsync(supersededTrial.runId, { env }));
        if (
          prior ||
          (await fs.lstat(path.join(container, ".postgres-recovery")).catch(ignoreMissingPath))
        ) {
          using guard = recoveryAuthority(cleanupDeadlineExpired, signal);
          guard.assertCurrent();
          supersededRecovery = await bindRecoveryRelease(supersededTrial.runId, priorRoot, prior);
          await verifyServingRelease(serving, env);
          if (!isDeepStrictEqual(await readTrial(prefix), supersededTrial)) {
            throw new Error("Previous update trial changed before replacement");
          }
          guard.assertCurrent();
        }
      }
      capture?.assertCurrent();
      signal?.throwIfAborted();
      const trialTarget = path.relative(prefix, releaseRoot);
      try {
        await createTrialPending(
          {
            runId: params.runId,
            target: trialTarget,
            previous,
            version: prepared.version,
            buildId,
            acceptCapabilities: params.acceptCapabilities,
          },
          prefix,
        );
      } catch (error) {
        if (!firstSwitch || (await readTrial(prefix))?.target !== trialTarget) {
          throw error;
        }
      }
      trialPublished = true;
      keepChannel = true;
      if (supersededTrial) {
        if (supersededRecovery) {
          const supersededRun = await getUpdateRunAsync(supersededTrial.runId, { env });
          if (
            !supersededRun ||
            ((supersededRun.status === "running" ||
              supersededRun.origin.managedHandoff ||
              supersededRun.reason === "abandoned" ||
              supersededRun.reason === "handoff-terminated") &&
              !recoveryDriversDead(supersededRun))
          ) {
            return { status: "pending", record };
          }
        }
        await interruptSuperseded(supersededTrial.runId);
        let expired = false;
        if (supersededRecovery) {
          try {
            await retryRecoveryRelease(supersededTrial.runId, supersededRecovery);
          } catch (error) {
            if (error !== cleanupDeadlineExpired) {
              throw error;
            }
            expired = true;
          }
        } else {
          expired = !(await discardPriorRecovery(supersededTrial));
        }
        if (expired) {
          const warning =
            "The update trial is pending; cleanup of the previous trial timed out and is deferred.";
          createSubsystemLogger("update").warn(warning);
          return { status: "pending", record, warning };
        }
      }
      return { status: "pending", record };
    } catch (error) {
      if (trialPublished) {
        throw error;
      }
      if (params.signal?.aborted) {
        return await fail("interrupted", "Update interrupted. No new version was activated.");
      }
      if (error instanceof UpdatePreMutationError) {
        return await (error.reason === "timeout" ? timedOut() : fail(error.reason, error.message));
      }
      throw error;
    } finally {
      const abandonedRoot = releaseRoot ?? staging?.releaseRoot;
      if (
        abandonedRoot &&
        (!releaseRoot || (await readTrial(prefix))?.target !== path.relative(prefix, releaseRoot))
      ) {
        if (preparedRecovery !== undefined) {
          if (preparedRecovery) {
            try {
              await retryRecoveryRelease(params.runId, preparedRecovery);
            } catch {
              createSubsystemLogger("update").warn(
                `Prepared PostgreSQL recovery cleanup was deferred at ${path.dirname(abandonedRoot)}.`,
              );
            }
          }
        } else {
          if (gitCheckout) {
            await runCommandWithTimeout(
              gitCommandArgv(gitCheckout, ["worktree", "remove", "--force", abandonedRoot]),
              { timeoutMs: 30_000, killProcessTree: true },
            ).catch(() => undefined);
          }
          await fs
            .rm(path.dirname(abandonedRoot), { recursive: true, force: true })
            .catch(() => undefined);
        }
      }
    }
  } catch (error) {
    if (trialPublished) {
      throw error;
    }
    if (!lock && ["EACCES", "EPERM", "EROFS"].some((code) => hasErrnoCode(error, code))) {
      return await fail(
        "prefix-not-writable",
        `OpenClaw couldn’t write to ${path.join(prefix, "releases")}. Check the folder’s permissions and whether the drive is read-only, then retry.`,
        formatErrorMessage(error),
      );
    }
    return await fail(
      "update-failed",
      "The update failed. No new version was activated.",
      sliceUtf16Safe(formatUncaughtError(error), 0, UPDATE_RUN_TEXT_LIMIT),
    );
  }
}
