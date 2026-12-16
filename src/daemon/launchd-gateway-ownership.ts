import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isStandaloneRuntimeExecutable } from "../../cli-invocation.mjs";
import { isForegroundGatewayRunArgv } from "../../gateway-run-argv.mjs";
import { applyCliProfileEnv, parseCliProfileArgs } from "../cli/profile.js";
import { ignoreMissingPath } from "../infra/errno.js";
import { classifyOpenClawArgv } from "../infra/gateway-process-argv.js";
import { GIT_RELEASE_LAUNCHER } from "../infra/git-release-paths.js";
import { hasCommandProcessCleanupError } from "../process/exec-result.js";
import { GATEWAY_SERVICE_KIND } from "./constants.js";
import { hasGatewayServiceMarker } from "./inspect-markers.js";
import { isGeneratedLaunchAgentEnvironmentWrapper } from "./launchd-env-wrapper.js";
import { resolveLaunchAgentLabel } from "./launchd-label.js";
import {
  decodeLaunchdPlistMetadata,
  readLaunchAgentCommandFields,
  resolveGeneratedEnvWrapperLayout,
  resolveLaunchAgentProgramArguments,
} from "./launchd-plist.js";
import { readLoadedLaunchAgentState, type LoadedLaunchAgentState } from "./launchd-runtime.js";
import {
  readExistingLaunchAgentPlist,
  resolveLaunchAgentEnvironmentReadOptions,
  resolveLaunchAgentPlistPath,
} from "./launchd-service-files.js";
import { resolveRuntimeScriptPosition } from "./runtime-binary.js";
import { resolveGatewayServiceInstallationIdentity } from "./service-installation-identity.js";
import { resolveServiceRuntimeArguments } from "./service-layout.js";
import type { GatewayServiceEnv } from "./service-types.js";

export async function readLaunchAgentGatewayForRemoval(
  env: GatewayServiceEnv,
): Promise<LoadedLaunchAgentState> {
  const label = resolveLaunchAgentLabel(env);
  const plistPath = resolveLaunchAgentPlistPath(env);
  const failure =
    "The LaunchAgent was left unchanged because it could not be verified as this profile’s Gateway. Check the selected profile and service settings before retrying uninstall.";
  const expected = await resolveGatewayServiceInstallationIdentity(env);
  const verify = async (
    plist: Record<string, unknown>,
    sourcePath: string,
    inheritedEnvironment: Record<string, string> = {},
  ) => {
    if (plist.Label !== label) {
      throw new Error(failure);
    }
    const { args: rawArgs } = readLaunchAgentCommandFields(plist);
    if (plist.Program !== undefined && typeof plist.Program !== "string") {
      throw new Error(failure);
    }
    const readOptions = resolveLaunchAgentEnvironmentReadOptions(env, label);
    const rawProgram = typeof plist.Program === "string" ? plist.Program : (rawArgs[0] ?? "");
    const layout = resolveGeneratedEnvWrapperLayout([rawProgram, ...rawArgs.slice(1)], readOptions);
    if (
      layout &&
      !isGeneratedLaunchAgentEnvironmentWrapper(
        await fs.readFile(rawArgs[layout.commandStartIndex - 2]!, "utf8"),
      )
    ) {
      throw new Error(failure);
    }
    let executable: string | undefined;
    const command = await resolveLaunchAgentProgramArguments(plist, sourcePath, {
      ...readOptions,
      requireEffective: true,
      onEffectiveExecutable: (value) => {
        executable = value;
      },
    });
    const args = [
      executable ?? command.programArguments[0] ?? "",
      ...command.programArguments.slice(1),
    ];
    const savedWrapper = command.environment?.OPENCLAW_WRAPPER?.trim();
    const configuredWrapper = Boolean(
      savedWrapper &&
      path.isAbsolute(savedWrapper) &&
      hasGatewayServiceMarker(command.environment) &&
      (await fs.realpath(savedWrapper)) === (await fs.realpath(args[0]!)),
    );
    const selected = { ...inheritedEnvironment, ...command.environment };
    const standalone =
      !configuredWrapper && selected.BUN_BE_BUN !== "1" && isStandaloneRuntimeExecutable(args[0]);
    const { position } =
      standalone || configuredWrapper ? { position: 0 } : resolveRuntimeScriptPosition(args);
    if (typeof position !== "number" && position.kind !== "not-runtime") {
      throw new Error(failure);
    }
    const entry = typeof position === "number" ? position : 0;
    const profile = parseCliProfileArgs(["node", ...args.slice(entry)]);
    if (
      !profile.ok ||
      !isForegroundGatewayRunArgv(profile.argv) ||
      args.slice(0, entry).some((arg) => /^--env-file(?:-if-exists)?(?:=|$)/u.test(arg)) ||
      (!standalone &&
        !configuredWrapper &&
        classifyOpenClawArgv(resolveServiceRuntimeArguments(args), {
          command: "gateway",
          cwd: command.workingDirectory,
          requirePackageIdentity: true,
        }).kind !== "openclaw")
    ) {
      throw new Error(failure);
    }
    const kind = selected.OPENCLAW_SERVICE_KIND?.trim();
    if (kind && kind !== GATEWAY_SERVICE_KIND) {
      throw new Error(failure);
    }
    for (const key of [
      "HOME",
      "USERPROFILE",
      "OPENCLAW_HOME",
      "OPENCLAW_STATE_DIR",
      "OPENCLAW_CONFIG_PATH",
    ]) {
      const value = selected[key]?.trim();
      if (value && !path.isAbsolute(value) && !/^~(?:$|\/)/u.test(value)) {
        selected[key] = path.resolve(command.workingDirectory ?? "/", value);
      }
    }
    if (profile.profile) {
      applyCliProfileEnv({
        profile: profile.profile,
        env: selected,
        homedir: () => os.userInfo().homedir,
      });
    }
    if (
      !standalone &&
      !configuredWrapper &&
      path.basename(args[entry] ?? "") === GIT_RELEASE_LAUNCHER
    ) {
      const { isManagedReleaseLauncher } = await import("../update/launcher.js");
      if (
        !(await isManagedReleaseLauncher(args[entry]!, {
          ...selected,
          OPENCLAW_STATE_DIR: path.dirname(path.dirname(args[entry]!)),
        }))
      ) {
        throw new Error(failure);
      }
    }
    if ((await resolveGatewayServiceInstallationIdentity(selected)) !== expected) {
      throw new Error(failure);
    }
  };
  try {
    const saved = await readExistingLaunchAgentPlist(plistPath);
    if (saved) {
      const plist = await decodeLaunchdPlistMetadata(saved.contents);
      if (!plist) {
        throw new Error(failure);
      }
      await verify(plist, plistPath);
    } else if (await fs.lstat(plistPath).catch(ignoreMissingPath)) {
      throw new Error(failure);
    }
    const loaded = await readLoadedLaunchAgentState(env);
    if (loaded.launchAgent) {
      const job = loaded.launchAgent;
      await verify(
        {
          Label: label,
          Program: job.program,
          ProgramArguments: [...job.programArguments],
          WorkingDirectory: job.workingDirectory,
          EnvironmentVariables: job.environment,
        },
        job.sourcePath,
        loaded.command?.environment,
      );
    }
    return loaded;
  } catch (error) {
    if (hasCommandProcessCleanupError(error)) {
      throw error;
    }
    throw new Error(failure, { cause: error });
  }
}
