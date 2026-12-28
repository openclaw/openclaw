import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { formatCliCommand } from "../cli/command-format.js";
import { quoteCliArg } from "../cli/quote-cli-arg.js";
import { UPDATE_GLOBAL_PERMISSION_REASON } from "../shared/update-outcome.js";
import { hasErrnoCode, ignoreMissingPath, isErrno } from "./errno.js";
import { formatErrorMessage } from "./errors.js";
import { parseNpmErrorCode } from "./npm-error.js";
import { packageActivationIdentity } from "./package-update-activation-paths.js";
import { resolvePackageUpdateLauncherNames } from "./package-update-launcher-names.js";
import { realpathOrResolve } from "./path-existence.js";
import { createPackageUpdateErrorFacts, createUpdateFailureFact } from "./update-failure-facts.js";
import type { CommandRunner } from "./update-global-command-runner.js";
import {
  listActivePnpmIsolatedGlobalPackages,
  resolvePnpmIsolatedInstallOwner,
  type ResolvedGlobalInstallTarget,
} from "./update-global.js";
import { resolvePnpmGlobalDirFromGlobalRoot } from "./update-native-package-owner.js";
import {
  resolveNpmGlobalPrefixLayoutFromGlobalRoot,
  readPackageManagerProbeValue,
} from "./update-npm-prefix.js";
import type { UpdateStepResult } from "./update-step-result.js";

/**
 * Bind verified paths through both pnpm configuration dialects, in both cases,
 * after original-env probes so inherited aliases cannot redirect it. pnpm 11
 * keeps its already-probed config and cwd.
 */
export function bindPnpmGlobalInstallEnv(
  globalRoot: string,
  env: NodeJS.ProcessEnv,
  globalBinDir: string | null | undefined,
): NodeJS.ProcessEnv {
  const globalDir = resolvePnpmGlobalDirFromGlobalRoot(globalRoot);
  return {
    ...env,
    ...(globalDir
      ? {
          pnpm_config_global_dir: globalDir,
          PNPM_CONFIG_GLOBAL_DIR: globalDir,
          npm_config_global_dir: globalDir,
          NPM_CONFIG_GLOBAL_DIR: globalDir,
        }
      : {}),
    ...(globalBinDir
      ? {
          pnpm_config_global_bin_dir: globalBinDir,
          PNPM_CONFIG_GLOBAL_BIN_DIR: globalBinDir,
          npm_config_global_bin_dir: globalBinDir,
          NPM_CONFIG_GLOBAL_BIN_DIR: globalBinDir,
        }
      : {}),
  };
}

export async function runPnpmPreflightProbe(params: {
  installTarget: ResolvedGlobalInstallTarget;
  args: string[];
  runCommand: CommandRunner;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  name?: string;
  cwd?: string;
}): Promise<
  | { result: Awaited<ReturnType<CommandRunner>>; failedStep: null }
  | { result: null; failedStep: UpdateStepResult }
> {
  const startedAt = Date.now();
  const argv = [params.installTarget.command, ...params.args];
  const probeCwd = params.cwd ?? params.installTarget.globalRoot ?? undefined;
  // pnpm reads project packageManager/config for every command. Keep all
  // ownership probes in one manager-owned context before mutation.
  const result = await params
    .runCommand(argv, {
      timeoutMs: params.timeoutMs,
      env: params.env,
      ...(probeCwd ? { cwd: probeCwd } : {}),
    })
    .catch((error: unknown) => ({ stdout: "", stderr: formatErrorMessage(error), code: 1 }));
  return result.code === 0
    ? { result, failedStep: null }
    : {
        result: null,
        failedStep: {
          name: params.name ?? "pnpm-isolated-install-preflight",
          command: argv.join(" "),
          cwd: probeCwd ?? process.cwd(),
          durationMs: Date.now() - startedAt,
          exitCode: result.code ?? 1,
          stdoutTail: result.stdout || null,
          stderrTail: result.stderr || `Unable to run ${argv.join(" ")}.`,
        },
      };
}

export async function validatePnpmIsolatedUpdate(params: {
  installTarget: ResolvedGlobalInstallTarget;
  packageName: string;
  runCommand: CommandRunner;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
}): Promise<{
  globalBinDir: string | null;
  failedStep: UpdateStepResult | null;
}> {
  const owner = params.installTarget.pnpmIsolated;
  if (!owner) {
    return { globalBinDir: null, failedStep: null };
  }
  const failedStep = (
    stderrTail: string,
    command = `inspect ${params.installTarget.globalRoot ?? "pnpm install"}`,
    cwd = params.installTarget.globalRoot ?? process.cwd(),
    stdoutTail: string | null = null,
  ): UpdateStepResult => ({
    name: "pnpm-isolated-install-preflight",
    command,
    cwd,
    durationMs: 0,
    exitCode: 1,
    stdoutTail,
    stderrTail,
  });
  const activePackages = await listActivePnpmIsolatedGlobalPackages({
    globalRoot: params.installTarget.globalRoot,
    packageName: params.packageName,
  });
  const activePackageRoots = activePackages.map((entry) => entry.packageRoot);
  const siblingPackages = [
    ...new Set(
      activePackages.flatMap((entry) =>
        entry.packageNames.filter((name) => name !== params.packageName),
      ),
    ),
  ].toSorted((a, b) => a.localeCompare(b));
  if (siblingPackages.length > 0) {
    return {
      globalBinDir: null,
      failedStep: failedStep(
        `OpenClaw shares a pnpm ${owner.layoutVersion} global install group with ${siblingPackages.join(", ")}. Automatic update stopped before mutation; update the group manually to preserve its sibling packages.`,
      ),
    };
  }

  const invokingPackageRoot = params.installTarget.packageRoot;
  const invokingInstallOwner = await resolvePnpmIsolatedInstallOwner(invokingPackageRoot);
  const activeInstallOwners = await Promise.all(
    activePackageRoots.map((packageRoot) => resolvePnpmIsolatedInstallOwner(packageRoot)),
  );
  const ownerMatchCount = invokingInstallOwner
    ? activeInstallOwners.filter((installOwner) => installOwner === invokingInstallOwner).length
    : 0;
  if (!invokingPackageRoot || activePackageRoots.length !== 1 || ownerMatchCount !== 1) {
    return {
      globalBinDir: null,
      failedStep: failedStep(
        `Expected exactly one active pnpm ${owner.layoutVersion} OpenClaw install owned by the invoking project; found ${activePackageRoots.length} active installs and ${ownerMatchCount} owner matches. Automatic update stopped before mutation.`,
      ),
    };
  }

  const rootProbe = await runPnpmPreflightProbe({ ...params, args: ["root", "-g"] });
  if (rootProbe.failedStep) {
    return {
      globalBinDir: null,
      failedStep: rootProbe.failedStep,
    };
  }
  const reportedGlobalRoot = readPackageManagerProbeValue(rootProbe.result.stdout);
  const expectedGlobalRoot = params.installTarget.globalRoot;
  if (
    !reportedGlobalRoot ||
    !expectedGlobalRoot ||
    (await realpathOrResolve(reportedGlobalRoot)) !== (await realpathOrResolve(expectedGlobalRoot))
  ) {
    return {
      globalBinDir: null,
      failedStep: failedStep(
        `The active pnpm command owns ${reportedGlobalRoot || "an unknown global root"}, not the invoking OpenClaw install at ${expectedGlobalRoot ?? "an unknown root"}. Automatic update stopped before mutation.`,
        `${params.installTarget.command} root -g`,
        expectedGlobalRoot ?? process.cwd(),
        rootProbe.result.stdout || null,
      ),
    };
  }

  const binProbe = await runPnpmPreflightProbe({ ...params, args: ["bin", "-g"] });
  const globalBinDir = binProbe.result
    ? readPackageManagerProbeValue(binProbe.result.stdout) || null
    : null;
  if (binProbe.failedStep || !globalBinDir) {
    return {
      globalBinDir: null,
      failedStep:
        binProbe.failedStep ??
        failedStep(
          "The owning pnpm command did not report its global bin directory.",
          `${params.installTarget.command} bin -g`,
          expectedGlobalRoot,
        ),
    };
  }

  // The CLI major is independent of the global layout (pnpm 12 still uses v11).
  // Ownership is established by the active project, reported root, and bin above.
  return {
    globalBinDir,
    failedStep: null,
  };
}

async function existingDirectory(target: string): Promise<string> {
  let directory = path.resolve(target);
  while (true) {
    try {
      if ((await fs.stat(directory)).isDirectory()) {
        return directory;
      }
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT") && !hasErrnoCode(error, "ENOTDIR")) {
        return directory;
      }
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      return directory;
    }
    directory = parent;
  }
}

async function permissionFailure(
  step: UpdateStepResult,
  directory: string | null,
  code: string,
  env?: NodeJS.ProcessEnv,
): Promise<UpdateStepResult> {
  const stat = directory ? await fs.stat(directory).catch(() => null) : null;
  const owner =
    process.platform === "win32" || !stat
      ? "owner unavailable"
      : `owner UID ${stat.uid}${stat.uid === 0 ? " (root)" : ""}, GID ${stat.gid}`;
  const retry = `rerun \`${formatCliCommand("openclaw update", env)}\` with the same options.`;
  const repair =
    process.platform !== "win32" && directory && stat && stat.uid === process.getuid?.()
      ? `Run \`chmod u+rwx ${quoteCliArg(directory)}\`, then ${retry}`
      : `Ask an administrator for write access to this installation, then ${retry} Use the account that runs OpenClaw. For a system service running as another account, follow https://docs.openclaw.ai/install/updating#linux-system-service-run-by-another-account.`;
  const message = directory
    ? `Package update cannot write ${directory} (${code}; ${owner}). ${repair}`
    : `Package update permission denied (${code}); denied path is unknown or outside the install root. Inspect the original error before changing permissions.`;
  return {
    ...step,
    stderrTail: [message, step.stderrTail].filter(Boolean).join("\n"),
    failureFacts: [
      createUpdateFailureFact(
        { check: "package-install", code: UPDATE_GLOBAL_PERMISSION_REASON, message },
        env,
      ),
      ...(step.failureFacts ?? []).slice(0, 4),
    ],
  };
}

/** Admit writable npm parents and owned publication objects before staging or validation. */
export async function checkGlobalPackageUpdateAdmission(
  target: ResolvedGlobalInstallTarget,
  packageName: string,
  env?: NodeJS.ProcessEnv,
  stagedBinDir?: string,
): Promise<UpdateStepResult | null> {
  if (target.manager !== "npm" || !target.globalRoot) {
    return null;
  }
  const layout = resolveNpmGlobalPrefixLayoutFromGlobalRoot(target.globalRoot, {
    allowDirectNodeModulesRoot: target.directNodeModulesRoot === true,
  });
  for (const candidate of new Set([target.globalRoot, ...(layout ? [layout.binDir] : [])])) {
    const directory = await existingDirectory(candidate);
    try {
      await fs.access(directory, fs.constants.W_OK | fs.constants.X_OK);
    } catch (error) {
      if (hasErrnoCode(error, "EACCES") || hasErrnoCode(error, "EPERM")) {
        return await permissionFailure(
          {
            name: "package-permissions",
            command: "inspect npm global directories",
            cwd: directory,
            durationMs: 0,
            exitCode: 1,
          },
          directory,
          hasErrnoCode(error, "EACCES") ? "EACCES" : "EPERM",
          env,
        );
      }
      // An unavailable inspection is not proof of a permission failure. The
      // install boundary still classifies an actual denial after this read.
    }
  }
  if (process.platform !== "win32" && layout && target.packageRoot) {
    try {
      const packageStat = fsSync.lstatSync(target.packageRoot, { throwIfNoEntry: false });
      // Admit the source link itself; its external checkout remains operator-owned.
      if (packageStat) {
        packageActivationIdentity(
          target.packageRoot,
          packageStat.isSymbolicLink() ? "symlink" : true,
        );
      }
      const entries = target.directNodeModulesRoot
        ? []
        : stagedBinDir === undefined
          ? undefined
          : await fs
              .readdir(stagedBinDir)
              .catch((error: unknown) => ignoreMissingPath(error) ?? []);
      for (const name of resolvePackageUpdateLauncherNames(packageName, entries)) {
        const launcher = path.join(layout.binDir, name);
        if (fsSync.lstatSync(launcher, { throwIfNoEntry: false })) {
          packageActivationIdentity(launcher, "launcher");
        }
      }
    } catch (error) {
      return {
        name: "package-publication-admission",
        command: "inspect npm publication objects",
        cwd: target.packageRoot,
        durationMs: 0,
        exitCode: 1,
        stderrTail: formatErrorMessage(error),
      };
    }
  }
  return null;
}

/** Keep real install/staging errors actionable even when permissions change after admission. */
export async function classifyPackageUpdatePermissionFailure(
  inputStep: UpdateStepResult,
  target: ResolvedGlobalInstallTarget,
  env?: NodeJS.ProcessEnv,
  error?: unknown,
): Promise<UpdateStepResult> {
  const step =
    error !== undefined
      ? {
          ...inputStep,
          failureFacts: [
            ...createPackageUpdateErrorFacts(inputStep.name, error, env),
            ...(inputStep.failureFacts ?? []),
          ].slice(0, 5),
        }
      : inputStep;
  const text = step.stderrTail ?? "";
  const code = isErrno(error)
    ? error.code
    : (step.failureFacts?.find((fact) => fact.check === "npm")?.code ?? parseNpmErrorCode(text));
  if (step.exitCode === 0 || (code !== "EACCES" && code !== "EPERM")) {
    return step;
  }
  const reportedPath =
    (isRecord(error) ? (error.path ?? error.dest) : undefined) ??
    text.match(/(?:^|\n)npm (?:ERR!|error) path (.+)/u)?.[1] ??
    text.match(/(?:mkdir|mkdtemp|rename|unlink|open|scandir) '([^']+)'/u)?.[1];
  if (typeof reportedPath !== "string" || !path.isAbsolute(reportedPath) || !target.globalRoot) {
    return await permissionFailure(step, null, code, env);
  }
  const relative = path.relative(target.globalRoot, reportedPath);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return await permissionFailure(step, null, code, env);
  }
  // Only a reported location inside the install root supports ownership repair advice.
  // Rename/unlink require the parent directory even when the package itself exists.
  const directory = await existingDirectory(
    /\b(rename|unlink)\b/u.test(text) ? path.dirname(reportedPath) : reportedPath,
  );
  return await permissionFailure(step, directory, code, env);
}
