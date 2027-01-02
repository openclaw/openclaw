import fs from "node:fs/promises";
import path from "node:path";
import { ignoreMissingPath } from "../infra/errno.js";
import { ignoreNonCleanupCommandError } from "../process/exec-result.js";
import { NODE_SERVICE_KIND } from "./constants.js";
import { isCurrentProcessInsideLaunchdService } from "./launchd-current-service.js";
import {
  isGeneratedLaunchAgentEnvironmentWrapper,
  LAUNCH_AGENT_ENV_FILE_HEADER,
} from "./launchd-env-wrapper.js";
import {
  execLaunchctl,
  formatLaunchctlResultDetail,
  isLaunchctlNotLoaded,
} from "./launchd-exec.js";
import { readLaunchAgentGatewayForRemoval } from "./launchd-gateway-ownership.js";
import { assertValidLaunchAgentLabel, resolveLaunchAgentLabel } from "./launchd-label.js";
import { clearLaunchAgentOperatorDisable } from "./launchd-operator-disable.js";
import { decodeLaunchdPlistMetadata, launchAgentStartupPolicyKeys } from "./launchd-plist.js";
import {
  assertNotMacAppLoginItem,
  bootstrapLaunchAgentOrThrow,
  compareLaunchAgentDefinitionSync,
  isLaunchAgentEnabled,
  probeLaunchAgentState,
  readLoadedLaunchAgentState,
  resolveLaunchAgentGuiDomain,
  waitForLaunchAgentStart,
} from "./launchd-runtime.js";
import {
  captureLaunchAgentInstallFiles,
  readExistingLaunchAgentPlist,
  removeBootedOutLaunchAgentPlist,
  resolveLaunchAgentEnvironmentReadOptions,
  resolveLaunchAgentPlistPath,
  writeLaunchAgentPlist,
} from "./launchd-service-files.js";
import { waitForLaunchAgentUnloaded } from "./launchd-stop.js";
import { assertNoSystemLaunchDaemonOwnership } from "./launchd-system.js";
import { formatLine, normalizeWindowsPathSeparators, writeFormattedLines } from "./output.js";
import { resolveDaemonHomeDir } from "./paths.js";
import { resolveGatewaySupervisorLogPaths } from "./restart-logs.js";
import { removeReconcileBackups } from "./service-stage.js";
import type { GatewayServiceInstallArgs, GatewayServiceManageArgs } from "./service-types.js";
import {
  assertGatewayServiceUpdateCurrent,
  isUpdateOwnedGatewayServiceCommand,
  withGatewayServiceInstallationRecovery,
} from "./service-update-authority.js";

export async function uninstallLaunchAgent(
  args: GatewayServiceManageArgs,
  kind: "gateway" | "node" = "gateway",
): Promise<void> {
  const { env } = args;
  await assertExternalLaunchAgentMutation(env, "uninstall");
  const domain = resolveLaunchAgentGuiDomain();
  const label = resolveLaunchAgentLabel(env);
  const { loaded, environmentFiles: generatedFiles } =
    kind === "gateway"
      ? await readLaunchAgentGatewayForRemoval(env)
      : { loaded: await readLoadedLaunchAgentState(env), environmentFiles: undefined };
  const environmentFiles = args.keepEnvironment ? undefined : generatedFiles;
  if (environmentFiles) {
    await fs.access(path.dirname(environmentFiles.envFile), fs.constants.W_OK);
  }
  if (loaded.loadState.status === "loaded") {
    await bootoutLaunchAgent(`${domain}/${label}`);
    await waitForLaunchAgentUnloaded(
      `${domain}/${label}`,
      loaded.runtime?.pid === undefined ? [] : [loaded.runtime.pid],
    );
  }

  const saved = await removeLaunchAgentPlist(args, label);
  if (environmentFiles) {
    const contents = await fs.readFile(environmentFiles.envFile, "utf8");
    if (contents.startsWith(`${LAUNCH_AGENT_ENV_FILE_HEADER}\n`)) {
      await fs.unlink(environmentFiles.envFile);
    }
    await fs.unlink(environmentFiles.wrapper);
    await fs.rmdir(path.dirname(environmentFiles.envFile)).catch(() => undefined);
  } else if (kind === "gateway" && !args.keepEnvironment && !saved && !loaded.launchAgent) {
    await removeKeptEnvironmentFiles(args, label);
  }
  await clearLaunchAgentOperatorDisable(env);
  await removeReconcileBackups(resolveLaunchAgentPlistPath(env));
  const { stdoutPath } = resolveGatewaySupervisorLogPaths(env);
  args.stdout.write(`${formatLine("Service log is not removed", stdoutPath)}\n`);
}

async function removeKeptEnvironmentFiles(
  { env, stdout, warn }: GatewayServiceManageArgs,
  label: string,
) {
  const expected = resolveLaunchAgentEnvironmentReadOptions(env, label);
  const envFile = expected.expectedEnvironmentFilePath;
  const wrapper = expected.expectedEnvironmentWrapperPath;
  const kept = await (async (): Promise<string | boolean> => {
    const inspect = (file: string) => fs.lstat(file).catch(ignoreMissingPath);
    const [directory, envStat, wrapperStat] = await Promise.all(
      [path.dirname(envFile), envFile, wrapper].map(inspect),
    );
    if (!envStat && !wrapperStat) {
      return true;
    }
    if (
      !directory?.isDirectory() ||
      envStat?.isFile() === false ||
      wrapperStat?.isFile() === false
    ) {
      return "they aren’t regular files in a regular folder";
    }
    const environment = envStat ? await fs.readFile(envFile, "utf8") : undefined;
    const script = wrapperStat ? await fs.readFile(wrapper, "utf8") : undefined;
    if (
      environment?.startsWith(`${LAUNCH_AGENT_ENV_FILE_HEADER}\n`) === false ||
      (script !== undefined && !isGeneratedLaunchAgentEnvironmentWrapper(script))
    ) {
      return "OpenClaw didn’t generate them";
    }
    if (wrapperStat) {
      await fs.unlink(wrapper);
    }
    if (envStat) {
      await fs.unlink(envFile).catch(async (error: unknown) => {
        if (script !== undefined) {
          await fs.writeFile(wrapper, script, { mode: wrapperStat?.mode });
        }
        throw error;
      });
    }
    await fs.rmdir(path.dirname(envFile)).catch(() => undefined);
    return false;
  })().catch(() => "it couldn’t delete them");
  if (kept === false) {
    stdout.write(`${formatLine("Removed service environment files", path.dirname(envFile))}\n`);
  } else if (kept !== true) {
    const line = formatLine(
      `OpenClaw kept the service environment files (${kept})`,
      path.dirname(envFile),
    );
    (warn ?? ((message: string) => stdout.write(`${message}\n`)))(line);
  }
}

async function removeLaunchAgentPlist({ env, stdout }: GatewayServiceManageArgs, label: string) {
  const plistPath = resolveLaunchAgentPlistPath(env);
  try {
    await fs.lstat(plistPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw createLaunchAgentRemovalError(error);
    }
    stdout.write(`LaunchAgent not found at ${plistPath}\n`);
    return false;
  }

  const home = normalizeWindowsPathSeparators(resolveDaemonHomeDir(env));
  const trashDir = path.posix.join(home, ".Trash");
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
          return true;
        }
        throw createLaunchAgentRemovalError(accessError);
      }
    }
    throw createLaunchAgentRemovalError(error);
  }
  return true;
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

export async function installLaunchAgent(
  args: GatewayServiceInstallArgs,
  launcherRepair?: {
    files: Awaited<ReturnType<typeof captureLaunchAgentInstallFiles>>;
    stage: () => Promise<void>;
    commitPin: () => void;
  },
): Promise<{ plistPath: string }> {
  const targetPlistPath = resolveLaunchAgentPlistPath(args.env);
  const label = resolveLaunchAgentLabel(args.env);
  const domain = resolveLaunchAgentGuiDomain();
  const serviceTarget = `${domain}/${label}`;
  await assertNotMacAppLoginItem(args.env);
  const { publication, previousJob, restoreLoaded, enabled, startAfterBootstrap, keepIdle } =
    await withGatewayServiceInstallationRecovery(
      async () => {
        await assertExternalLaunchAgentMutation(args.env, "install");
        const captured = args.definitionTransaction
          ? { kind: "transaction" as const, hooks: args.definitionTransaction }
          : {
              kind: "local" as const,
              files: launcherRepair?.files ?? (await captureLaunchAgentInstallFiles(args.env)),
            };
        const previous =
          captured.kind === "local"
            ? captured.files.originals.get(targetPlistPath)!.snapshot
            : await readExistingLaunchAgentPlist(targetPlistPath);
        const wasEnabled =
          args.preserveAutoStart || launcherRepair
            ? await isLaunchAgentEnabled({ env: args.env })
            : undefined;
        const probe = await probeLaunchAgentState(serviceTarget);
        if (probe.state === "unknown") {
          throw new Error(
            `launchctl print could not determine whether ${serviceTarget} is loaded: ${probe.detail ?? "unknown error"}`,
          );
        }
        const wasLoaded = probe.state !== "not-loaded";
        if (launcherRepair && wasLoaded && compareLaunchAgentDefinitionSync(args.env) !== "match") {
          throw new Error(
            "Could not verify that the running Gateway matches its saved service settings. Inspect them with openclaw gateway status --deep. To use the saved settings, run openclaw gateway stop and retry the install.",
          );
        }
        const wasRestorable = wasLoaded && previous !== null;
        let needsKickstart = false;
        if (
          wasRestorable &&
          captured.kind === "local" &&
          args.env.OPENCLAW_SERVICE_KIND !== NODE_SERVICE_KIND
        ) {
          const plist = await decodeLaunchdPlistMetadata(previous.contents).catch(
            ignoreNonCleanupCommandError,
          );
          const keys = launchAgentStartupPolicyKeys(plist ?? undefined);
          captured.files.hooks.preservePolicy = keys;
          needsKickstart = launcherRepair
            ? plist?.RunAtLoad !== true && plist?.KeepAlive !== true
            : keys.includes("RunAtLoad");
        }
        if (wasLoaded && !wasRestorable) {
          args.warn?.(
            `LaunchAgent ${serviceTarget} plist is missing; replacing the registration without a previous definition to restore.`,
          );
        }
        const wasIdle = needsKickstart && probe.state === "stopped" && probe.idle;
        return {
          publication: captured,
          keepIdle: wasIdle,
          previousJob: wasLoaded ? probe : null,
          restoreLoaded: wasRestorable,
          enabled: wasEnabled,
          startAfterBootstrap: launcherRepair
            ? !wasLoaded || (needsKickstart && !wasIdle)
            : probe.state === "running" && needsKickstart,
        };
      },
      async () => false,
    );
  const bootstrap = async (
    action: "install" | "restore",
    preserveAutoStart = args.preserveAutoStart,
  ) => {
    const installing = action === "install";
    const replacedJob = installing ? previousJob : null;
    await bootstrapLaunchAgentOrThrow({
      domain,
      serviceTarget,
      plistPath: targetPlistPath,
      actionHint: installing ? "openclaw gateway install --force" : "openclaw gateway start",
      retryPendingTeardown: true,
      replacement: replacedJob?.programArguments && {
        previousArguments: replacedJob.programArguments,
        previousRuns: replacedJob.runs,
        install: args,
      },
      assertCurrent: assertGatewayServiceUpdateCurrent,
      preserveAutoStart,
      preservedEnabled: enabled,
    });
    if (startAfterBootstrap && (installing || previousJob?.state === "running")) {
      assertGatewayServiceUpdateCurrent();
      const kick = await execLaunchctl(["kickstart", serviceTarget]);
      if (kick.code !== 0) {
        throw new Error(`launchctl kickstart failed: ${formatLaunchctlResultDetail(kick)}`);
      }
    }
  };
  let activation: "untouched" | "bootout" | "bootstrap" = "untouched";
  const install = async () => {
    let stdoutPath: string | undefined;
    if (launcherRepair) {
      const { prepareLaunchAgentGatewayPort } = await import("./launchd-lifecycle.js");
      await prepareLaunchAgentGatewayPort(args.env, serviceTarget);
      await launcherRepair.stage();
    } else {
      const published = await writeLaunchAgentPlist(
        args,
        publication.kind === "local" ? publication.files : undefined,
      );
      stdoutPath = published.stdoutPath;
    }
    await (publication.kind === "local"
      ? publication.files.assertCurrent()
      : publication.hooks.beforeWrite());
    await assertNoSystemLaunchDaemonOwnership(label);
    assertGatewayServiceUpdateCurrent();
    if (previousJob) {
      activation = "bootout";
      await bootoutLaunchAgent(serviceTarget);
    }
    activation = "bootstrap";
    await bootstrap("install");
    assertGatewayServiceUpdateCurrent();
    if (launcherRepair) {
      const installed = await waitForLaunchAgentStart(
        serviceTarget,
        assertGatewayServiceUpdateCurrent,
      );
      const keptIdle =
        keepIdle && installed.state === "stopped" && installed.idle && installed.runs === 0;
      if (installed.state !== "running" && !keptIdle) {
        throw new Error(
          "The repaired Gateway did not start. Run openclaw gateway status --deep to inspect it.",
        );
      }
    }
    return { plistPath: targetPlistPath, stdoutPath };
  };
  const { plistPath, stdoutPath } = await (publication.kind === "transaction"
    ? install()
    : withGatewayServiceInstallationRecovery(
        install,
        async () => {
          const files = publication.files;
          let failure: { error: unknown } | undefined;
          if (activation !== "untouched") {
            await files.assertCurrent();
            const current = await probeLaunchAgentState(serviceTarget);
            if (current.state === "unknown") {
              throw new Error(
                `launchctl print could not determine whether ${serviceTarget} is loaded during LaunchAgent rollback: ${current.detail ?? "unknown error"}`,
              );
            }
            if (current.state !== "not-loaded") {
              if (launcherRepair && activation === "bootout") {
                return files.restore();
              }
              await files.assertCurrent();
              await bootoutLaunchAgent(serviceTarget);
            }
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
            failure ??= await args.beforeRecovery?.().then(
              () => undefined,
              (error: unknown) => ({ error }),
            );
          }
          const restoreDisable =
            Boolean(launcherRepair) && enabled === false && activation === "bootstrap";
          if (restoreDisable) {
            assertGatewayServiceUpdateCurrent();
            const disabled = await execLaunchctl(["disable", serviceTarget]);
            if (disabled.code !== 0) {
              failure ??= {
                error: new Error(
                  `launchctl disable failed: ${formatLaunchctlResultDetail(disabled)}`,
                ),
              };
            }
          }
          const restored = await files.restore();
          if (activation !== "untouched" && restoreLoaded) {
            await files.assertCurrent();
            await assertNoSystemLaunchDaemonOwnership(label);
            await bootstrap("restore", args.preserveAutoStart || restoreDisable);
          }
          if (failure) {
            throw failure.error;
          }
          return restored || activation !== "untouched";
        },
        launcherRepair?.commitPin,
      ));
  if (!args.preserveAutoStart && !isUpdateOwnedGatewayServiceCommand()) {
    await clearLaunchAgentOperatorDisable(args.env);
  }
  writeFormattedLines(args.stdout, [
    { label: "Installed LaunchAgent", value: plistPath },
    ...(stdoutPath !== undefined ? [{ label: "Logs", value: stdoutPath }] : []),
  ]);
  return { plistPath };
}
