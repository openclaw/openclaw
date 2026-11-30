/** Transactional LaunchAgent installation, staging, rollback, and removal. */
import fs from "node:fs/promises";
import path from "node:path";
import { isGatewayExternallySupervised } from "../infra/gateway-supervision.js";
import { execFileUtf8 } from "./exec-file.js";
import { isCurrentProcessInsideLaunchdService } from "./launchd-current-service.js";
import {
  execLaunchctl,
  formatLaunchctlResultDetail,
  isLaunchctlNotLoaded,
} from "./launchd-exec.js";
import { assertValidLaunchAgentLabel, resolveLaunchAgentLabel } from "./launchd-label.js";
import { readCapturedLaunchAgentReplacement } from "./launchd-replacement.js";
import {
  bootstrapLaunchAgentOrThrow,
  isLaunchAgentBootedOutForReplacement,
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
  getGatewayServiceUpdateNativeCommand,
  isUpdateOwnedGatewayServiceCommand,
  withGatewayServiceInstallationRecovery,
} from "./service-update-authority.js";

export async function uninstallLaunchAgent({
  env,
  stdout,
}: GatewayServiceManageArgs): Promise<void> {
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
  if (args.replaceStoppedLaunchdDefinition !== undefined) {
    throw new Error("Replacing a stopped LaunchAgent requires install, not stage.");
  }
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

async function installStoppedLaunchAgent(args: GatewayServiceInstallArgs, digest: string) {
  const { env } = args;
  const label = resolveLaunchAgentLabel(env);
  const domain = resolveLaunchAgentGuiDomain();
  await assertExternalLaunchAgentMutation(env, "install");
  const refused = `Cannot verify ${domain}/${label} is booted out; refusing replacement.`;
  const assertBootedOut = async () => {
    if (!(await isLaunchAgentBootedOutForReplacement(label))) {
      throw new Error(refused);
    }
    assertGatewayServiceUpdateCurrent();
  };
  const files = await captureLaunchAgentInstallFiles(env, assertBootedOut);
  const captured = await readCapturedLaunchAgentReplacement(env, digest, (file) => {
    const original = files.originals.get(file);
    if (!original) {
      throw new Error("The captured LaunchAgent definition is incomplete; refusing replacement.");
    }
    return original.snapshot?.contents ?? null;
  });
  await captured.assertAbsentAndCurrent();
  return withGatewayServiceInstallationRecovery(async () => {
    const published = await writeLaunchAgentPlist(args, files);
    await assertNoSystemLaunchDaemonOwnership(label);
    await assertBootedOut();
    await files.assertCurrent();
    const boot = await execFileUtf8("/bin/launchctl", ["bootstrap", domain, published.plistPath]);
    if (boot.termination !== "exit" || boot.code !== 0) {
      throw new Error(`launchctl bootstrap failed: ${formatLaunchctlResultDetail(boot)}`, {
        cause: boot,
      });
    }
    return published;
  }, files.restore);
}

export async function installLaunchAgent(
  args: GatewayServiceInstallArgs,
): Promise<{ plistPath: string }> {
  if (args.replaceStoppedLaunchdDefinition !== undefined) {
    if (
      process.platform !== "darwin" ||
      args.definitionTransaction ||
      args.preserveAutoStart ||
      args.beforeMutation ||
      args.beforeRecovery ||
      isGatewayExternallySupervised() ||
      isGatewayExternallySupervised(args.env) ||
      isUpdateOwnedGatewayServiceCommand() ||
      getGatewayServiceUpdateNativeCommand()
    ) {
      throw new Error("Replacing a stopped LaunchAgent requires a direct native install.");
    }
    const published = await installStoppedLaunchAgent(args, args.replaceStoppedLaunchdDefinition);
    writeFormattedLines(args.stdout, [
      { label: "Installed LaunchAgent", value: published.plistPath },
      { label: "Logs", value: published.stdoutPath },
    ]);
    return { plistPath: published.plistPath };
  }
  const targetPlistPath = resolveLaunchAgentPlistPath(args.env);
  const label = resolveLaunchAgentLabel(args.env);
  const domain = resolveLaunchAgentGuiDomain();
  const serviceTarget = `${domain}/${label}`;
  const { publication, loaded, previousPid, restoreLoaded, enabled } =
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
        if (wasLoaded && !wasRestorable) {
          args.warn?.(
            `LaunchAgent ${serviceTarget} plist is missing; replacing the registration without a previous definition to restore.`,
          );
        }
        return {
          publication: captured,
          loaded: wasLoaded,
          previousPid: probe.state === "running" ? probe.runtime.pid : undefined,
          restoreLoaded: wasRestorable,
          enabled: wasEnabled,
        };
      },
      async () => false,
    );
  const bootstrap = (plistPath: string, actionHint: string) =>
    bootstrapLaunchAgentOrThrow({
      domain,
      serviceTarget,
      plistPath,
      actionHint,
      retryPendingTeardown: true,
      assertCurrent: assertGatewayServiceUpdateCurrent,
      preserveAutoStart: args.preserveAutoStart,
      preservedEnabled: enabled,
    });
  let activationAttempted = false;
  const install = async () => {
    const published = await writeLaunchAgentPlist(
      args,
      publication.kind === "local" ? publication.files : undefined,
    );
    await (publication.kind === "local"
      ? publication.files.assertCurrent()
      : publication.hooks.beforeWrite());
    // Recheck immediately before activation; another supervisor can appear during publication.
    await assertNoSystemLaunchDaemonOwnership(label);
    assertGatewayServiceUpdateCurrent();
    activationAttempted = true;
    if (loaded) {
      await bootoutLaunchAgent(serviceTarget);
    }
    await bootstrap(published.plistPath, "openclaw gateway install --force");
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
          if (activationAttempted) {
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
            const pids = [previousPid, current.state === "running" ? current.runtime.pid : 0];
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
  // `bootstrap` already loads RunAtLoad agents. Avoid `kickstart -k` here:
  // on slow macOS guests it SIGTERMs the freshly booted gateway and pushes the
  // real listener startup past setup's health deadline.
  writeFormattedLines(args.stdout, [
    { label: "Installed LaunchAgent", value: plistPath },
    { label: "Logs", value: stdoutPath },
  ]);
  return { plistPath };
}
