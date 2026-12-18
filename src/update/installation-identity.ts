import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { UpdateRunParams } from "../../packages/gateway-protocol/src/index.js";
import { formatCliCommand } from "../cli/command-format.js";
import { resolveStateDir } from "../config/paths.js";
import { resolveNodeService } from "../daemon/node-service.js";
import { mergeGatewayServiceEnv } from "../daemon/service-env-merge.js";
import { summarizeGatewayServiceLayout } from "../daemon/service-layout.js";
import { resolveServiceManagerEnv } from "../daemon/service-process-env.js";
import { resolveGatewayService } from "../daemon/service.js";
import { ignoreMissingPath } from "../infra/errno.js";
import { formatErrorMessage } from "../infra/errors.js";
import { readGatewayLockProcessCmdline } from "../infra/gateway-lock-process.js";
import { readActiveGatewayLockIdentity } from "../infra/gateway-lock.js";
import { classifyOpenClawArgv } from "../infra/gateway-process-argv.js";
import { servingGitReleaseSlot } from "../infra/git-release-paths.js";
import { compareSemverStrings } from "../infra/npm-registry-spec.js";
import { readPackageVersion } from "../infra/package-json.js";
import { readPackageReleaseSlotSync } from "../infra/package-release-slot-path.js";
import { sameFsObject } from "../infra/path-case.js";
import { realpathOrResolve } from "../infra/path-existence.js";
import { readInstalledPackageTarget } from "../infra/update-check-package-target.js";
import { resolveUpdateInstallKind } from "../infra/update-check.js";
import { resolveUpdateSqlitePath } from "../infra/update-database-path.js";
import { readBuiltGatewayBuildId, readServingBuildVersion } from "../infra/update-git-runtime.js";
import { detectGlobalInstallManagerForRoot } from "../infra/update-global.js";
import { resolveUpdateInstallRoot } from "../infra/update-install-root.js";
import {
  prepareManagedHandoffLeaseStore,
  resolveManagedUpdateLeaseDatabasePath,
} from "../infra/update-managed-service-handoff-lease.js";
import { resolveLegacyGatewayManagedUpdateLeaseDatabasePath } from "../infra/update-managed-service-handoff-legacy-store.js";
import { readPackageForwardingLauncher } from "../infra/update-npm-frontend.js";
import { UpdatePreMutationError } from "../infra/update-pre-mutation-error.js";
import { inspectUpdateRepairDriverAdmission } from "../infra/update-repair-driver-admission.js";
import {
  formatUpdateRunOwnership,
  recordedUpdateRunDrivers,
  updateRunLastActivity,
} from "../infra/update-run-activity.js";
import { getUpdateRun } from "../infra/update-run-reader.js";
import { ABANDONED_UPDATE_RUN_MS, UPDATE_RUNNER_TIMEOUT_MS } from "../infra/update-run-timeouts.js";
import { finishUpdateRun } from "../infra/update-run-write.js";
import { ignoreNonCleanupCommandError } from "../process/exec-result.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { defaultRuntime } from "../runtime.js";
import { VERSION } from "../version.js";
import { usesProfileLauncher } from "./attach-launcher.js";
import { acquireUpdateLock, readTrial, removeTrial, resolvePrefix, type Trial } from "./store.js";

type CheckoutIdentity = NonNullable<UpdateRunParams["checkout"]>;

async function resolveUpdateGitCommonDir(
  root: string,
  checkDeadline?: () => number,
  signal?: AbortSignal,
) {
  const kind = await resolveUpdateInstallKind(root, {
    timeoutMs: checkDeadline ? Math.min(UPDATE_RUNNER_TIMEOUT_MS, checkDeadline()) : undefined,
    signal,
  });
  checkDeadline?.();
  if (kind !== "git") {
    return undefined;
  }
  const git = await runCommandWithTimeout(
    ["git", "-C", root, "rev-parse", "--path-format=absolute", "--git-common-dir"],
    { timeoutMs: Math.min(10_000, checkDeadline?.() ?? 10_000), signal },
  ).catch(ignoreMissingPath);
  checkDeadline?.();
  return git?.code === 0 ? git.stdout.trim() : undefined;
}

export async function detectUpdateInstall(
  runningRoot: string,
): Promise<{ kind: "git"; checkout: string } | { kind: "package" }> {
  const dir = await resolveUpdateGitCommonDir(runningRoot);
  if (!dir) {
    return { kind: "package" };
  }
  return { kind: "git", checkout: path.basename(dir) === ".git" ? path.dirname(dir) : runningRoot };
}

export class UnverifiedForegroundUpdateOwnerError extends Error {
  override name = "UnverifiedForegroundUpdateOwnerError";

  constructor(pid: number) {
    super(
      `Cannot verify which installation the live foreground Gateway (PID ${pid}) uses. Run the update from that Gateway in Control UI or with operator access (\`openclaw update\`), or stop the Gateway through its owner and rerun this command.`,
    );
  }
}

export async function resolveUpdateInstallationIdentity(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
  checkDeadline?: () => number,
  signal?: AbortSignal,
): Promise<CheckoutIdentity> {
  const dir = await resolveUpdateGitCommonDir(root, checkDeadline, signal);
  if (dir) {
    return { gitCommonDir: await fs.realpath(dir) };
  }
  const canonicalRoot = await fs.realpath(root);
  const prefix = await realpathOrResolve(resolvePrefix(env));
  const launcher = await readPackageForwardingLauncher(root);
  const release = path.relative(path.join(prefix, "releases"), canonicalRoot).split(path.sep);
  const managed =
    (release.length === 2 && release[0] !== ".." && release[1] === "openclaw") ||
    launcher === path.join(prefix, "openclaw-launcher.mjs");
  return { packageRoot: managed ? path.join(prefix, "openclaw") : canonicalRoot };
}

export async function updateInstallationMismatch(
  checkout: CheckoutIdentity,
  installedRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  checkDeadline?: () => number,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const installed = await resolveUpdateInstallationIdentity(
    installedRoot,
    env,
    checkDeadline,
    signal,
  );
  if (isDeepStrictEqual(checkout, installed)) {
    return undefined;
  }
  const releases = path.join(await realpathOrResolve(resolvePrefix(env)), "releases");
  const entry = installedRoot.startsWith(releases + path.sep)
    ? path.join(resolvePrefix(env), "openclaw-launcher.mjs")
    : path.join(installedRoot, "openclaw.mjs");
  const command = [process.execPath, entry, "update"]
    .map((value) => value.replace(/[^\w@%+=:,./-]/gu, "\\$&"))
    .join(" ");
  return `This state directory uses the OpenClaw installation at ${installedRoot}, not the invoking installation. Nothing changed. To update that installation, run: ${command}`;
}

export async function isNodeOnlyUpdateInstallation(
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const gateway = resolveGatewayService();
  if (
    (await gateway.hasInstalledDefinition?.({ env }).catch(ignoreNonCleanupCommandError)) !== false
  ) {
    return false;
  }
  if (
    (await resolveNodeService()
      .hasInstalledDefinition?.({ env })
      .catch(ignoreNonCleanupCommandError)) !== true
  ) {
    return false;
  }
  return (
    (await readActiveGatewayLockIdentity({ env, requireInspection: true, timeoutMs: 10_000 })
      .then((owner) => !owner)
      .catch(ignoreNonCleanupCommandError)) === true
  );
}

export async function readNodeOnlyPendingTrial(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
  receipt?: Trial | null,
): Promise<Trial | undefined> {
  const prefix = resolvePrefix(env);
  const trial = receipt === undefined ? await readTrial(prefix) : receipt;
  if (
    trial?.v !== 2 ||
    trial.phase !== "pending" ||
    trial.attempts !== 0 ||
    readPackageReleaseSlotSync(servingGitReleaseSlot(prefix))
  ) {
    return undefined;
  }
  const [previous, current] = await Promise.all(
    [path.resolve(prefix, trial.previous), root].map((entry) =>
      fs.realpath(entry).catch(ignoreMissingPath),
    ),
  );
  return previous && previous === current && (await isNodeOnlyUpdateInstallation(env))
    ? trial
    : undefined;
}

export function admitNodeOnlyTrialRetirement(
  trial: Trial | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Trial | undefined {
  const run = trial && getUpdateRun(trial.runId, { env });
  if (
    run?.status !== "running" ||
    inspectUpdateRepairDriverAdmission([run], undefined).kind !== "conflict"
  ) {
    return trial;
  }
  const retryAt = new Date(updateRunLastActivity(run) + ABANDONED_UPDATE_RUN_MS).toISOString();
  throw new UpdatePreMutationError(
    "update-running",
    recordedUpdateRunDrivers(run).length
      ? formatUpdateRunOwnership(run)
      : `Earlier unstarted Gateway update ${run.runId} was active too recently for OpenClaw to treat it as abandoned. If no update is running, run ${formatCliCommand("openclaw update", env)} again after ${retryAt}.`,
  );
}

export async function retireNodeOnlyPendingTrial(
  trial: Trial,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const prefix = resolvePrefix(env);
  try {
    const lock = await acquireUpdateLock({ runId: randomUUID(), deadlineMs: 10_000 }, prefix);
    if (!lock.acquired) {
      throw new Error(`update ${lock.lock.runId} is running`);
    }
    try {
      if (
        !isDeepStrictEqual(await readTrial(prefix), trial) ||
        readPackageReleaseSlotSync(servingGitReleaseSlot(prefix))
      ) {
        defaultRuntime.error(
          "OpenClaw was updated. Another Gateway update now owns this installation and was left in place.",
        );
        return;
      }
      if (getUpdateRun(trial.runId, { env })?.status === "running") {
        finishUpdateRun(trial.runId, { status: "failed", reason: "interrupted" }, { env });
      }
      await removeTrial(prefix);
    } finally {
      await lock.release();
    }
  } catch (error) {
    defaultRuntime.error(
      `OpenClaw was updated, but its earlier unstarted Gateway update ${trial.runId} is still recorded: ${formatErrorMessage(error)}. If OpenClaw still runs from the same package path, run ${formatCliCommand("openclaw update", env)} again with a release that includes this fix to retire it. Otherwise, check ${formatCliCommand("openclaw update status", env)} before starting a Gateway.`,
    );
  }
}

async function sameUpdateStateDirectory(left: string, right: string): Promise<boolean> {
  const a = resolveUpdateSqlitePath(left);
  const b = resolveUpdateSqlitePath(right);
  if (a === b) {
    return true;
  }
  const stat = (dir: string) => fs.stat(dir, { bigint: true }).catch(ignoreMissingPath);
  const [first, second] = await Promise.all([stat(a), stat(b)]);
  return Boolean(
    first?.isDirectory() &&
    second?.isDirectory() &&
    first.ino !== 0n &&
    (process.platform !== "win32" || first.dev !== 0n) &&
    sameFsObject(first, second),
  );
}

export async function checkUpdateInstallationSlot(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const currentDatabasePath = resolveManagedUpdateLeaseDatabasePath();
  const key = resolveUpdateInstallRoot(root);
  for (const databasePath of [
    currentDatabasePath,
    resolveLegacyGatewayManagedUpdateLeaseDatabasePath(currentDatabasePath),
  ]) {
    if (!databasePath) {
      continue;
    }
    const store = await prepareManagedHandoffLeaseStore({
      databasePath,
      serviceManagerEnv: resolveServiceManagerEnv(env),
    });
    let observed;
    try {
      observed = store.read(key);
    } catch (error) {
      ignoreMissingPath(error); // A missing lease database holds no lease.
      continue;
    }
    if (observed.kind === "absent") {
      continue;
    }
    const lease = observed.kind === "current" ? observed.lease : store.readLegacyParent(key);
    if (
      lease &&
      (store.processState(lease.helper) === "live" || store.processState(lease.executor) === "live")
    ) {
      throw new Error(
        "An in-place updater is still using this installation. Let that update finish, then retry.",
      );
    }
  }
  await inspectInstallationOwner(root, env);
}

async function inspectInstallationOwner(
  root: string,
  env: NodeJS.ProcessEnv,
  forPin = false,
  signal?: AbortSignal,
  checkDeadline?: () => number,
) {
  const readTimeout = () => Math.min(10_000, checkDeadline?.() ?? 10_000);
  const prefix = resolvePrefix(env);
  const target = await fs
    .realpath(forPin ? servingGitReleaseSlot(prefix) : path.join(prefix, "openclaw"))
    .catch(ignoreMissingPath);
  const installedRoots: string[] = [];
  let owner: Awaited<ReturnType<typeof readActiveGatewayLockIdentity>>;
  if (target) {
    installedRoots.push(target);
  } else {
    const command = await resolveGatewayService()
      .readCommand(env, {
        requireEffective: true,
        ...(checkDeadline ? { checkDeadline: readTimeout, timeoutMs: readTimeout() } : {}),
      })
      .catch(ignoreNonCleanupCommandError);
    const layout = await summarizeGatewayServiceLayout(command).catch(ignoreNonCleanupCommandError);
    const serviceEnv = mergeGatewayServiceEnv(env, command);
    if (
      layout?.packageRootReal &&
      (await sameUpdateStateDirectory(resolveStateDir(serviceEnv), resolveStateDir(env)))
    ) {
      installedRoots.push(layout.packageRootReal);
    }
  }
  if (!target || forPin) {
    owner = await readActiveGatewayLockIdentity({
      env,
      requireInspection: true,
      timeoutMs: readTimeout(),
      signal,
    });
    if (owner) {
      const argv =
        owner.pid === process.pid
          ? process.argv
          : readGatewayLockProcessCmdline(
              owner.pid,
              process.platform,
              readTimeout(),
              undefined,
              env,
            );
      const entry = classifyOpenClawArgv(argv ?? [], {
        requirePackageIdentity: true,
        pid: owner.pid,
      });
      if (entry.kind === "openclaw" && entry.packageIdentity?.root) {
        installedRoots.push(entry.packageIdentity.root);
      } else if (installedRoots.length === 0) {
        throw new UnverifiedForegroundUpdateOwnerError(owner.pid);
      }
    }
  }
  const servingRoot = installedRoots.at(-1);
  if (!servingRoot) {
    return undefined;
  }
  const checkout = await resolveUpdateInstallationIdentity(root, env, checkDeadline, signal);
  for (const installedRoot of installedRoots) {
    const mismatch = await updateInstallationMismatch(
      checkout,
      installedRoot,
      env,
      checkDeadline,
      signal,
    );
    if (mismatch) {
      throw new Error(mismatch);
    }
  }
  return { root: servingRoot, owner };
}

export function gitPinDowngradeRisk(
  current: string | null | undefined,
  target: string | null | undefined,
) {
  const order = current && target ? compareSemverStrings(current, target) : null;
  return order === null ? null : order > 0;
}

export async function readGitPinInstallation(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
  checkDeadline?: () => number,
) {
  signal?.throwIfAborted();
  checkDeadline?.();
  const installation = await inspectInstallationOwner(root, env, true, signal, checkDeadline);
  signal?.throwIfAborted();
  checkDeadline?.();
  if (!installation) {
    return undefined;
  }
  const { owner } = installation;
  if (!owner) {
    return { root: installation.root, version: await readServingBuildVersion(installation.root) };
  }
  if (owner.pid === process.pid) {
    return { root: installation.root, version: VERSION };
  }
  const { confirmGatewayReachable } = await import("../cli/daemon-cli/restart-health-probe.js");
  const hello = owner.port
    ? await confirmGatewayReachable({
        port: owner.port,
        env,
        allowHttpVerification: false,
        signal,
      }).catch(ignoreNonCleanupCommandError)
    : undefined;
  signal?.throwIfAborted();
  return { root: installation.root, version: hello?.gatewayVersion ?? null };
}

export async function resolveInstalledPackageFrontend(
  root: string,
  opts: { serviceRoot?: string; tag?: string; channel?: string; sha?: string } = {},
  action?: "start" | "restart",
) {
  const prefix = resolvePrefix();
  const active = readPackageReleaseSlotSync(path.join(prefix, "openclaw"));
  const installed = active && (await fs.stat(root));
  if (
    !active ||
    !installed?.isDirectory() ||
    (opts.serviceRoot && (await realpathOrResolve(opts.serviceRoot)) !== active.releaseRoot) ||
    (await resolveUpdateInstallKind(root)) !== "package" ||
    (await resolveUpdateGitCommonDir(active.releaseRoot)) ||
    isDeepStrictEqual(await resolveUpdateInstallationIdentity(root), { packageRoot: active.slot })
  ) {
    return undefined;
  }
  const manager = await detectGlobalInstallManagerForRoot(runCommandWithTimeout, root, 10_000);
  const scoped = await usesProfileLauncher(path.join(prefix, "openclaw-launcher.mjs"));
  const followSelection =
    scoped &&
    (manager === "pnpm" || installed.birthtimeMs <= (await fs.lstat(active.slot)).ctimeMs);
  if (!manager || (manager === "pnpm" && !scoped) || (action && followSelection)) {
    return undefined;
  }
  const [target, selectedVersion, buildId, selectedBuildId] = await Promise.all([
    readInstalledPackageTarget(root),
    readPackageVersion(active.releaseRoot),
    readBuiltGatewayBuildId(root),
    readBuiltGatewayBuildId(active.releaseRoot),
  ]);
  if (!target || !selectedVersion) {
    return undefined;
  }
  const order = compareSemverStrings(target.version, selectedVersion);
  const sameBuild = order === 0 && Boolean(buildId) && buildId === selectedBuildId;
  const automatic = !followSelection && !opts.tag && !opts.channel && !opts.sha;
  const newer = order === 1 || (order === 0 && !sameBuild && !action);
  const installedTarget = automatic && newer ? `file:${path.resolve(root)}` : undefined;
  return { root, ...target, selectedVersion, buildId, order, sameBuild, installedTarget };
}
