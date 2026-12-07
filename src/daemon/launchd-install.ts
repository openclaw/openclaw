/** Transactional LaunchAgent installation, staging, rollback, and removal. */
import fs from "node:fs/promises";
import path from "node:path";
import { ignoreNonCleanupCommandError } from "../process/exec-result.js";
import { NODE_SERVICE_KIND } from "./constants.js";
import { isCurrentProcessInsideLaunchdService } from "./launchd-current-service.js";
import {
  execLaunchctl,
  formatLaunchctlResultDetail,
  isLaunchctlNotLoaded,
} from "./launchd-exec.js";
import { assertValidLaunchAgentLabel, resolveLaunchAgentLabel } from "./launchd-label.js";
import { clearLaunchAgentOperatorDisable } from "./launchd-operator-disable.js";
import { decodeLaunchdPlistMetadata, launchAgentStartupPolicyKeys } from "./launchd-plist.js";
import {
  bootstrapLaunchAgentOrThrow,
  isLaunchAgentEnabled,
  probeLaunchAgentState,
  resolveLaunchAgentGuiDomain,
} from "./launchd-runtime.js";
import {
  captureLaunchAgentInstallFiles,
  readExistingLaunchAgentPlist,
  removeBootedOutLaunchAgentPlist,
  resolveLaunchAgentPlistPath,
  writeLaunchAgentPlist,
} from "./launchd-service-files.js";
import { waitForLaunchAgentUnloaded } from "./launchd-stop.js";
import { assertNoSystemLaunchDaemonOwnership } from "./launchd-system.js";
import { formatLine, normalizeWindowsPathSeparators, writeFormattedLines } from "./output.js";
import { resolveDaemonHomeDir } from "./paths.js";
import type { GatewayServiceInstallArgs, GatewayServiceManageArgs } from "./service-types.js";
import {
  assertGatewayServiceUpdateCurrent,
  isUpdateOwnedGatewayServiceCommand,
  withGatewayServiceInstallationRecovery,
} from "./service-update-authority.js";

async function removeLaunchAgent({ env, stdout }: GatewayServiceManageArgs): Promise<void> {
  await assertExternalLaunchAgentMutation(env, "uninstall");
  const domain = resolveLaunchAgentGuiDomain();
  const label = resolveLaunchAgentLabel(env);
  const plistPath = resolveLaunchAgentPlistPath(env);
  const probe = await probeLaunchAgentState(`${domain}/${label}`);
  if (probe.state !== "not-loaded") {
    await bootoutLaunchAgent(`${domain}/${label}`);
  }

  try {
    await fs.lstat(plistPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw createLaunchAgentRemovalError(error);
    }
    stdout.write(`LaunchAgent not found at ${plistPath}\n`);
    return;
  }

  const home = normalizeWindowsPathSeparators(resolveDaemonHomeDir(env));
  const trashDir = path.posix.join(home, ".Trash");
  // A fixed name would replace an earlier Trash item, which macOS refuses without Full Disk
  // Access unless this helper put that item there; a new name only adds to the Trash.
  const dest = path.join(trashDir, `${label}-${Date.now()}.plist`);
  try {
    const { trashed } = await removeBootedOutLaunchAgentPlist(plistPath, dest);
    stdout.write(
      `${trashed ? formatLine("Moved LaunchAgent to Trash", dest) : formatLine("Removed LaunchAgent", plistPath)}\n`,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      try {
        await fs.lstat(plistPath);
      } catch (accessError) {
        if ((accessError as NodeJS.ErrnoException).code === "ENOENT") {
          stdout.write(`LaunchAgent not found at ${plistPath}\n`);
          return;
        }
        throw createLaunchAgentRemovalError(accessError);
      }
    }
    throw createLaunchAgentRemovalError(error);
  }
}

export async function uninstallLaunchAgent(args: GatewayServiceManageArgs): Promise<void> {
  await removeLaunchAgent(args);
  await clearLaunchAgentOperatorDisable(args.env);
}

function createLaunchAgentRemovalError(error: unknown): Error {
  const code = (error as NodeJS.ErrnoException).code;
  return new Error(
    `LaunchAgent removal failed${code ? ` (${code})` : ""}. Check permissions and retry.`,
  );
}
async function assertExternalLaunchAgentMutation(
  env: Record<string, string | undefined>,
  action: "install" | "uninstall",
): Promise<void> {
  const configuredCurrentLabel = process.env.OPENCLAW_LAUNCHD_LABEL?.trim();
  const candidates = new Set([
    resolveLaunchAgentLabel(env),
    ...(configuredCurrentLabel ? [assertValidLaunchAgentLabel(configuredCurrentLabel)] : []),
  ]);
  for (const label of candidates) {
    if (await isCurrentProcessInsideLaunchdService(label)) {
      throw new Error(
        `Refusing to ${action} LaunchAgent ${resolveLaunchAgentLabel(env)} from inside ${label}; run this command from an external shell.`,
      );
    }
  }
}

export async function stageLaunchAgent(
  args: GatewayServiceInstallArgs,
): Promise<{ plistPath: string }> {
  const { plistPath, stdoutPath } = await writeLaunchAgentPlist(args);
  writeFormattedLines(args.stdout, [
    { label: "Staged LaunchAgent", value: plistPath },
    { label: "Logs", value: stdoutPath },
  ]);
  return { plistPath };
}

async function bootoutLaunchAgent(serviceTarget: string): Promise<void> {
  assertGatewayServiceUpdateCurrent();
  const result = await execLaunchctl(["bootout", serviceTarget]);
  assertGatewayServiceUpdateCurrent();
  if (result.code !== 0 && !isLaunchctlNotLoaded(result)) {
    throw new Error(`launchctl bootout failed: ${formatLaunchctlResultDetail(result)}`);
  }
}

function canStageLaunchAgent(probe: Awaited<ReturnType<typeof probeLaunchAgentState>>) {
  return (
    probe.state === "not-loaded" ||
    (probe.state === "stopped" &&
      (probe.runtime.subState === "idle" || probe.runtime.subState === "waiting-for-trigger"))
  );
}

export async function installLaunchAgent(
  args: GatewayServiceInstallArgs,
): Promise<{ plistPath: string }> {
  const targetPlistPath = resolveLaunchAgentPlistPath(args.env);
  const label = resolveLaunchAgentLabel(args.env);
  const domain = resolveLaunchAgentGuiDomain();
  const serviceTarget = `${domain}/${label}`;
  const { publication, previousJob, restoreLoaded, enabled, startAfterBootstrap, keepScheduled } =
    await withGatewayServiceInstallationRecovery(
      async () => {
        await assertExternalLaunchAgentMutation(args.env, "install");
        const captured = args.definitionTransaction
          ? { kind: "transaction" as const, hooks: args.definitionTransaction }
          : { kind: "local" as const, files: await captureLaunchAgentInstallFiles(args.env) };
        const previous =
          captured.kind === "local"
            ? captured.files.originals.get(targetPlistPath)!.snapshot
            : await readExistingLaunchAgentPlist(targetPlistPath);
        const wasEnabled = args.preserveAutoStart
          ? await isLaunchAgentEnabled({ env: args.env })
          : undefined;
        const probe = await probeLaunchAgentState(serviceTarget);
        if (probe.state === "unknown") {
          throw new Error(
            `launchctl print could not determine whether ${serviceTarget} is loaded: ${probe.detail ?? "unknown error"}`,
          );
        }
        const wasLoaded = probe.state !== "not-loaded";
        const wasRestorable = wasLoaded && previous !== null;
        if (args.parkIdleLaunchAgent && (!previous || !canStageLaunchAgent(probe))) {
          throw new Error("Only an installed, stopped Gateway can be staged for its next start.");
        }
        let customRunAtLoad = false;
        let resumeTriggers = false;
        if (
          wasRestorable &&
          (captured.kind === "local" || args.parkIdleLaunchAgent) &&
          args.env.OPENCLAW_SERVICE_KIND !== NODE_SERVICE_KIND
        ) {
          // A forced install can also repair an unparseable plist with the install defaults.
          const plist = await decodeLaunchdPlistMetadata(previous.contents).catch(
            ignoreNonCleanupCommandError,
          );
          const keys = launchAgentStartupPolicyKeys(plist ?? undefined);
          if (captured.kind === "local") {
            captured.files.hooks.preservePolicy = keys;
          }
          // Registering a passive schedule resumes its triggers without replaying login or a respawn.
          resumeTriggers = Boolean(
            args.parkIdleLaunchAgent &&
            probe.state === "stopped" &&
            probe.runtime.subState === "waiting-for-trigger" &&
            plist &&
            (plist.RunAtLoad === undefined || plist.RunAtLoad === false) &&
            (plist.KeepAlive === false ||
              (plist.KeepAlive === undefined && plist.OnDemand !== false)) &&
            (await isLaunchAgentEnabled({ env: args.env })),
          );
          customRunAtLoad = keys !== undefined && plist?.RunAtLoad !== true;
        }
        if (wasLoaded && !wasRestorable) {
          args.warn?.(
            `LaunchAgent ${serviceTarget} plist is missing; replacing the registration without a previous definition to restore.`,
          );
        }
        return {
          publication: captured,
          previousJob: wasLoaded ? probe : null,
          restoreLoaded: wasRestorable && (!args.parkIdleLaunchAgent || resumeTriggers),
          enabled: wasEnabled,
          keepScheduled: resumeTriggers,
          startAfterBootstrap: probe.state === "running" && customRunAtLoad,
        };
      },
      async () => false,
    );
  const bootstrap = async (
    plistPath: string,
    actionHint: string,
    replacedJob?: typeof previousJob,
  ) => {
    await bootstrapLaunchAgentOrThrow({
      domain,
      serviceTarget,
      plistPath,
      actionHint,
      retryPendingTeardown: true,
      replacement: replacedJob?.programArguments && {
        previousArguments: replacedJob.programArguments,
        previousRuns: replacedJob.runs,
        install: args,
      },
      assertCurrent: assertGatewayServiceUpdateCurrent,
      preserveAutoStart: args.preserveAutoStart,
      preservedEnabled: enabled,
      skipEnable: keepScheduled,
    });
    if (startAfterBootstrap) {
      // A plain kickstart resumes a demand-only job without replacing an already-running process.
      assertGatewayServiceUpdateCurrent();
      const kick = await execLaunchctl(["kickstart", serviceTarget]);
      if (kick.code !== 0) {
        throw new Error(`launchctl kickstart failed: ${formatLaunchctlResultDetail(kick)}`);
      }
    }
  };
  let activationAttempted = false;
  const install = async () => {
    const published = await writeLaunchAgentPlist(
      args,
      publication.kind === "local" ? publication.files : undefined,
    );
    if (args.parkIdleLaunchAgent && !previousJob) {
      return published;
    }
    await (publication.kind === "local"
      ? publication.files.assertCurrent()
      : publication.hooks.beforeWrite());
    // Recheck immediately before activation; another supervisor can appear during publication.
    await assertNoSystemLaunchDaemonOwnership(label);
    assertGatewayServiceUpdateCurrent();
    if (
      args.parkIdleLaunchAgent &&
      !canStageLaunchAgent(await probeLaunchAgentState(serviceTarget))
    ) {
      throw new Error("The Gateway started while its service files were being refreshed.");
    }
    activationAttempted = true;
    if (previousJob) {
      await bootoutLaunchAgent(serviceTarget);
    }
    if (args.parkIdleLaunchAgent) {
      await waitForLaunchAgentUnloaded(serviceTarget, [], assertGatewayServiceUpdateCurrent);
      if (keepScheduled) {
        await bootstrap(published.plistPath, "openclaw gateway start");
      }
      return published;
    }
    await bootstrap(published.plistPath, "openclaw gateway install --force", previousJob);
    assertGatewayServiceUpdateCurrent();
    return published;
  };
  const { plistPath, stdoutPath } =
    publication.kind === "transaction"
      ? await install()
      : await withGatewayServiceInstallationRecovery(install, async () => {
          const files = publication.files;
          // A booted-out process that never exits, or a failing hook, never skips restoring the
          // previous agent; its error is thrown once that recovery is done.
          let failure: { error: unknown } | undefined;
          if (args.parkIdleLaunchAgent && !keepScheduled && activationAttempted) {
            await files.assertCurrent();
            const current = await probeLaunchAgentState(serviceTarget);
            if (!canStageLaunchAgent(current)) {
              throw new Error("Cannot restore a staged LaunchAgent while its job may be running.");
            }
            if (current.state === "not-loaded") {
              args.warn?.(
                "The Gateway is unloaded. Run `openclaw gateway start` to load it and start it now.",
              );
            }
          } else if (activationAttempted) {
            await files.assertCurrent();
            const current = await probeLaunchAgentState(serviceTarget);
            if (current.state === "unknown") {
              throw new Error(
                `launchctl print could not determine whether ${serviceTarget} is loaded during LaunchAgent rollback: ${current.detail ?? "unknown error"}`,
              );
            }
            if (current.state !== "not-loaded") {
              await files.assertCurrent();
              await bootoutLaunchAgent(serviceTarget);
            }
            // bootout can return while a booted-out job's processes, the replacement's or the
            // previous agent's, are still exiting, and the hook may change files they run from,
            // so it runs only once they are gone.
            const pids = [
              previousJob?.runtime.pid,
              current.state === "running" ? current.runtime.pid : 0,
            ];
            failure = await waitForLaunchAgentUnloaded(
              serviceTarget,
              pids.filter((pid): pid is number => pid !== undefined && pid > 1),
              assertGatewayServiceUpdateCurrent,
              (alive) =>
                args.stdout.write(
                  `${formatLine("Warning", `Waiting for Gateway PID ${alive.join(", ")} to exit before restoring the previous LaunchAgent.`)}\n`,
                ),
            ).then(
              () => undefined,
              (error: unknown) => ({ error }),
            );
          }
          if (activationAttempted || args.parkIdleLaunchAgent) {
            failure ??= await args.beforeRecovery?.().then(
              () => undefined,
              (error: unknown) => ({ error }),
            );
          }
          const restored = await files.restore();
          if (activationAttempted && restoreLoaded) {
            await files.assertCurrent();
            await assertNoSystemLaunchDaemonOwnership(label);
            await bootstrap(targetPlistPath, "openclaw gateway start");
          }
          if (failure) {
            throw failure.error;
          }
          return restored || activationAttempted;
        });
  if (
    !args.parkIdleLaunchAgent &&
    !args.preserveAutoStart &&
    !isUpdateOwnedGatewayServiceCommand()
  ) {
    await clearLaunchAgentOperatorDisable(args.env);
  }
  writeFormattedLines(args.stdout, [
    {
      label: args.parkIdleLaunchAgent ? "Staged LaunchAgent" : "Installed LaunchAgent",
      value: plistPath,
    },
    { label: "Logs", value: stdoutPath },
  ]);
  return { plistPath };
}
