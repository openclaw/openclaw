import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { normalizeHomeDirValue } from "@openclaw/normalization-core/home-dir";
import { isStandaloneRuntimeExecutable } from "../../cli-invocation.mjs";
import { isForegroundGatewayRunArgv } from "../../gateway-run-argv.mjs";
import { normalizeProfileName } from "../cli/profile-utils.js";
import { applyCliProfileEnv, parseCliProfileArgs } from "../cli/profile.js";
import { GATEWAY_CONFIG_SELECTION_ENV_KEYS } from "../config/gateway-env-selection.js";
import { resolveStateDir } from "../config/paths.js";
import { stateDirectoryEnvironmentKeys } from "../config/state-dir.js";
import { resolveConfigDir } from "../infra/config-dir.js";
import { loadParsedDotEnvFiles, readDotEnvFileAsyncCore } from "../infra/dotenv-global-core.js";
import { resolveGatewayDotEnvPath } from "../infra/dotenv-global-paths.js";
import { ignoreMissingPath } from "../infra/errno.js";
import { classifyOpenClawArgv } from "../infra/gateway-process-argv.js";
import { GIT_RELEASE_LAUNCHER } from "../infra/git-release-paths.js";
import {
  resolveFilesystemPath,
  resolveRequiredHomeDir,
  resolveUserPath,
  withUserPathBaseDirectory,
} from "../infra/home-dir.js";
import { readPackageName } from "../infra/package-json.js";
import { inspectNpmLauncher } from "../infra/update-npm-prefix.js";
import { hasCommandProcessCleanupError } from "../process/exec-result.js";
import { GATEWAY_SERVICE_KIND } from "./constants.js";
import { resolveDurableLayout } from "./durable-service-entrypoint.js";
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
import { macosAppCliScripts } from "./macos-app-cli-scripts.js";
import { resolveMacosAppCliBinDir } from "./macos-app-cli.js";
import { isBunRuntime, resolveRuntimeScriptPosition } from "./runtime-binary.js";
import { resolveGatewayServiceInstallationIdentity } from "./service-installation-identity.js";
import { resolveServiceRuntimeArguments } from "./service-layout.js";
import type { GatewayServiceEnv } from "./service-types.js";

async function resolveRemovalCommand(
  plist: Record<string, unknown>,
  env: GatewayServiceEnv,
  label: string,
) {
  const { args } = readLaunchAgentCommandFields(plist);
  if (plist.Program !== undefined && typeof plist.Program !== "string") {
    throw new Error("Invalid LaunchAgent program");
  }
  const effectiveArgs = [plist.Program ?? args[0] ?? "", ...args.slice(1)];
  const readOptions = resolveLaunchAgentEnvironmentReadOptions(env, label);
  const layout = resolveGeneratedEnvWrapperLayout(effectiveArgs, readOptions);
  const wrapper = layout && effectiveArgs[layout.commandStartIndex - 2];
  const pair =
    wrapper === readOptions.expectedEnvironmentWrapperPath &&
    layout?.envFilePath === readOptions.expectedEnvironmentFilePath
      ? { envFile: layout.envFilePath, wrapper }
      : undefined;
  if (wrapper && !isGeneratedLaunchAgentEnvironmentWrapper(await fs.readFile(wrapper, "utf8"))) {
    throw new Error("Unrecognized LaunchAgent environment wrapper");
  }
  const command = await resolveLaunchAgentProgramArguments(
    { ...plist, ProgramArguments: effectiveArgs },
    resolveLaunchAgentPlistPath(env),
    { ...readOptions, requireEffective: true },
  );
  const saved = command.environment?.OPENCLAW_WRAPPER?.trim();
  const configuredWrapper =
    saved &&
    path.isAbsolute(saved) &&
    hasGatewayServiceMarker(command.environment) &&
    (await fs.realpath(saved)) === (await fs.realpath(command.programArguments[0]!))
      ? saved
      : undefined;
  return { command, pair, configuredWrapper };
}

function loadedLaunchAgentDefinition(label: string, job: LoadedLaunchAgentState["launchAgent"]) {
  if (!job) {
    return undefined;
  }
  return {
    Label: label,
    Program: job.program,
    ProgramArguments: [...job.programArguments],
    WorkingDirectory: job.workingDirectory,
    EnvironmentVariables: job.environment,
  };
}

async function resolveLaunchAgentEntries(env: GatewayServiceEnv, stateDir: string) {
  const label = resolveLaunchAgentLabel(env);
  const saved = await readExistingLaunchAgentPlist(resolveLaunchAgentPlistPath(env));
  const loaded = await readLoadedLaunchAgentState(env);
  const entries = new Set<string>();
  for (const plist of [
    saved && (await decodeLaunchdPlistMetadata(saved.contents)),
    loadedLaunchAgentDefinition(label, loaded.launchAgent),
  ]) {
    if (plist?.Label !== label) {
      continue;
    }
    const { pair, command, configuredWrapper } = await resolveRemovalCommand(plist, env, label);
    if (configuredWrapper) {
      entries.add(configuredWrapper);
      entries.add(command.programArguments[0]!);
    }
    if (pair) {
      entries.add(pair.envFile);
      entries.add(pair.wrapper);
    } else if (plist.WorkingDirectory === stateDir) {
      entries.add(stateDir);
    }
  }
  return entries;
}

export async function resolveMacosInstallationPaths(
  env: GatewayServiceEnv,
  preserve: "cli" | "service",
) {
  const stateDir = resolveStateDir(env);
  if (!(await fs.lstat(stateDir).catch(ignoreMissingPath))) {
    return {};
  }
  const entries =
    preserve === "service" ? await resolveLaunchAgentEntries(env, stateDir) : new Set<string>();
  const preserveInstallations: string[] = [];
  const { layout, packageRoot: npmRoot } = resolveDurableLayout(env);
  if ((await readPackageName(npmRoot)) === "openclaw") {
    preserveInstallations.push(npmRoot);
    const { launcher, launcherTarget } = await inspectNpmLauncher(layout);
    const entry = await fs.realpath(path.join(npmRoot, "openclaw.mjs")).catch(ignoreMissingPath);
    if (entry && launcherTarget === entry) {
      entries.add(launcher);
    }
  }
  const cli = macosAppCliScripts(stateDir, normalizeProfileName(env.OPENCLAW_PROFILE) ?? "default");
  const bin = await resolveMacosAppCliBinDir({ root: cli.packageRoot, env });
  if (bin) {
    entries.add(path.join(bin, "openclaw"));
    entries.add(cli.serviceBun);
    preserveInstallations.push(cli.current);
  }
  let managedGitLauncher: string | undefined;
  if (await fs.lstat(cli.releaseLauncher).catch(ignoreMissingPath)) {
    const { isManagedReleaseLauncher } = await import("../update/launcher.js");
    if (await isManagedReleaseLauncher(cli.releaseLauncher, env)) {
      managedGitLauncher = cli.releaseLauncher;
      preserveInstallations.push(path.dirname(cli.releaseLauncher));
    }
  }
  return { preserveEntries: [...entries], preserveInstallations, managedGitLauncher };
}

export async function readLaunchAgentGatewayForRemoval(env: GatewayServiceEnv) {
  let environmentFiles: { envFile: string; wrapper: string } | undefined;
  const label = resolveLaunchAgentLabel(env);
  const plistPath = resolveLaunchAgentPlistPath(env);
  const failure =
    "The LaunchAgent was left unchanged because it could not be verified as this profile’s Gateway. Check the selected profile and service settings before retrying uninstall.";
  const expected = await resolveGatewayServiceInstallationIdentity(env);
  const readSelectors = async (filePath: string | undefined, keys: ReadonlySet<string>) => {
    if (!filePath || !(await fs.lstat(filePath).catch(ignoreMissingPath))) {
      return null;
    }
    const parsed = await readDotEnvFileAsyncCore({
      filePath,
      entryFilter: (key) => keys.has(key.toUpperCase()),
    });
    if (!parsed) {
      throw new Error(failure);
    }
    return parsed;
  };
  const verify = async (
    plist: Record<string, unknown>,
    inheritedEnvironment: Record<string, string> = {},
  ) => {
    if (plist.Label !== label) {
      throw new Error(failure);
    }
    const { command, configuredWrapper, pair } = await resolveRemovalCommand(plist, env, label);
    environmentFiles ??= pair;
    const args = command.programArguments;
    const selected = { ...inheritedEnvironment, ...command.environment };
    const standalone =
      !configuredWrapper && selected.BUN_BE_BUN !== "1" && isStandaloneRuntimeExecutable(args[0]);
    const { position, runtimeCwd, runtimeDotEnvDisabled } =
      standalone || configuredWrapper
        ? { position: 0, runtimeCwd: undefined, runtimeDotEnvDisabled: undefined }
        : resolveRuntimeScriptPosition(args);
    if (
      (typeof position !== "number" && position.kind !== "not-runtime") ||
      runtimeCwd === null ||
      runtimeCwd === ""
    ) {
      throw new Error(failure);
    }
    const initialDirectory = await fs.realpath(command.workingDirectory ?? "/");
    const workingDirectory =
      runtimeCwd === undefined
        ? initialDirectory
        : await fs.realpath(
            withUserPathBaseDirectory(initialDirectory, () => resolveFilesystemPath(runtimeCwd)),
          );
    const entry = typeof position === "number" ? position : 0;
    const operand = args[entry] ?? "";
    args[entry] =
      entry === 0 || isBunRuntime(args[0] ?? "")
        ? withUserPathBaseDirectory(workingDirectory, () => resolveFilesystemPath(operand))
        : path.resolve(workingDirectory, operand);
    const profile = parseCliProfileArgs(["node", ...args.slice(entry)]);
    if (
      !profile.ok ||
      !isForegroundGatewayRunArgv(profile.argv) ||
      args.slice(0, entry).some((arg) => /^--env-file(?:-if-exists)?(?:=|$)/u.test(arg)) ||
      (!standalone &&
        !configuredWrapper &&
        classifyOpenClawArgv(resolveServiceRuntimeArguments(args), {
          command: "gateway",
          cwd: workingDirectory,
          requirePackageIdentity: true,
        }).kind !== "openclaw")
    ) {
      throw new Error(failure);
    }
    const kind = selected.OPENCLAW_SERVICE_KIND?.trim();
    if (kind && kind !== GATEWAY_SERVICE_KIND) {
      throw new Error(failure);
    }
    if (!standalone && isBunRuntime(args[0] ?? "")) {
      if (selected.BUN_OPTIONS?.trim()) {
        throw new Error(failure);
      }
      if (!runtimeDotEnvDisabled) {
        const identityKeys = new Set([...stateDirectoryEnvironmentKeys, "OPENCLAW_CONFIG_PATH"]);
        if (normalizeHomeDirValue(selected.HOME) || normalizeHomeDirValue(selected.USERPROFILE)) {
          identityKeys.delete("PREFIX");
          identityKeys.delete("ANDROID_DATA");
        }
        const filenames = [
          ".env",
          ".env.local",
          ...["development", "production", "test"].flatMap((mode) => [
            `.env.${mode}`,
            `.env.${mode}.local`,
          ]),
        ];
        for (const filename of filenames) {
          const parsed = await readSelectors(path.join(workingDirectory, filename), identityKeys);
          if (parsed?.entries.some(({ key }) => identityKeys.has(key) && !selected[key]?.trim())) {
            throw new Error(failure);
          }
        }
      }
    }
    const normalizePaths = () => {
      for (const key of [
        "HOME",
        "USERPROFILE",
        "OPENCLAW_HOME",
        "OPENCLAW_STATE_DIR",
        "OPENCLAW_CONFIG_PATH",
      ]) {
        const value = selected[key]?.trim();
        if (value && !path.isAbsolute(value) && !/^~(?:$|\/)/u.test(value)) {
          selected[key] = withUserPathBaseDirectory(workingDirectory, () =>
            resolveUserPath(value, selected, () => os.userInfo().homedir),
          );
        }
      }
    };
    normalizePaths();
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
    const accountHome = () => os.userInfo().homedir;
    const resolveTrustedEnvPaths = (environment: GatewayServiceEnv) => {
      const stateEnvPath = path.join(resolveStateDir(environment, accountHome), ".env");
      return [
        stateEnvPath,
        path.join(resolveConfigDir(environment, accountHome), ".env"),
        resolveGatewayDotEnvPath(stateEnvPath, resolveRequiredHomeDir(environment, accountHome)),
      ] as const;
    };
    const trustedEnvPaths = resolveTrustedEnvPaths(selected);
    const sourcePlan = JSON.stringify(trustedEnvPaths);
    const beforeDotenv = { ...selected };
    const files: Array<NonNullable<Awaited<ReturnType<typeof readDotEnvFileAsyncCore>>>> = [];
    for (const filePath of new Set(trustedEnvPaths)) {
      const parsed = await readSelectors(filePath, GATEWAY_CONFIG_SELECTION_ENV_KEYS);
      if (parsed) {
        files.push(parsed);
      }
    }
    const appliedKeys = loadParsedDotEnvFiles(files, selected);
    normalizePaths();
    if (JSON.stringify(resolveTrustedEnvPaths(selected)) !== sourcePlan) {
      throw new Error(failure);
    }
    const [stateEnvPath, configEnvPath, fallbackEnvPath] = trustedEnvPaths;
    if (
      fallbackEnvPath &&
      [stateEnvPath, configEnvPath].some((filePath) => appliedKeys.get(filePath)?.length)
    ) {
      const withoutFallback = { ...selected };
      for (const key of appliedKeys.get(fallbackEnvPath) ?? []) {
        if (beforeDotenv[key] === undefined) {
          delete withoutFallback[key];
        } else {
          withoutFallback[key] = beforeDotenv[key];
        }
      }
      if (JSON.stringify(resolveTrustedEnvPaths(withoutFallback)) !== sourcePlan) {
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
      await verify(plist);
    } else if (await fs.lstat(plistPath).catch(ignoreMissingPath)) {
      throw new Error(failure);
    }
    const loaded = await readLoadedLaunchAgentState(env);
    const definition = loadedLaunchAgentDefinition(label, loaded.launchAgent);
    if (definition) {
      await verify(definition, loaded.command?.environment);
    }
    return { loaded, environmentFiles };
  } catch (error) {
    if (hasCommandProcessCleanupError(error)) {
      throw error;
    }
    throw new Error(failure, { cause: error });
  }
}
