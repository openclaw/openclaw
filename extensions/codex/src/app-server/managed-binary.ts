import {
  closeSync,
  constants as fsConstants,
  existsSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { embeddedAgentLog } from "openclaw/plugin-sdk/agent-harness-registration";
import { coerceErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { resolveGlobalSingleton } from "openclaw/plugin-sdk/global-singleton";
import { resolveNodeHostExecutable } from "openclaw/plugin-sdk/node-host";
import { canAccess } from "openclaw/plugin-sdk/path-existence-runtime";
import {
  resolveNodeRuntimeExecutableAsync,
  resolveRuntimeWorkerEnv,
  runUtf8CommandWithTimeout,
} from "openclaw/plugin-sdk/process-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { parse as parseSemver } from "semver";
import type { CodexTimeoutConfig } from "./config-contracts.shared.js";
import type { CodexAppServerStartOptions, CodexManagedCommandOrder } from "./config.js";
import { resolveMacOSDesktopCodexAppServerCommandCandidates } from "./desktop-app-paths.js";
import { CODEX_APP_SERVER_VERSION, MANAGED_CODEX_APP_SERVER_PACKAGE } from "./version.js";

export const CODEX_VERSION_TIMEOUT_MS = 5_000;
const CODEX_VERSION_MAX_OUTPUT_BYTES = 64 * 1024;
export const INSTALLED_CODEX_PROBE_TIMEOUT_MS = 4_000;
export const INSTALLED_CODEX_START_TIMEOUT_MS = 4_000;

const NATIVE_TARGET_TRIPLES = new Map([
  ["linux-x64", "x86_64-unknown-linux-musl"],
  ["linux-arm64", "aarch64-unknown-linux-musl"],
  ["darwin-x64", "x86_64-apple-darwin"],
  ["darwin-arm64", "aarch64-apple-darwin"],
  ["win32-x64", "x86_64-pc-windows-msvc"],
  ["win32-arm64", "aarch64-pc-windows-msvc"],
]);

const registeredCodexPlugin = resolveGlobalSingleton<{ root?: string }>(
  Symbol.for("openclaw.codexManagedPluginRoot"),
  () => ({}),
);

type ResolveManagedCodexAppServerOptions = {
  platform?: NodeJS.Platform;
  pluginRoot?: string;
  preferInstalled?: boolean;
  selectionTimeoutMs?: number;
  config?: CodexTimeoutConfig;
};

type InstalledCodexAppServer = {
  command: string;
  nativeCommand: string;
  version: string;
};

export type SkippedInstalledCodexAppServer = {
  version?: string;
  reason:
    | "not-newer"
    | "prerelease"
    | "different-major"
    | "managed-requirements"
    | "timed-out"
    | "unknown";
};

export class InstalledCodexProbeError extends Error {
  constructor(
    readonly reason: "managed-requirements" | "timed-out",
    message: string,
  ) {
    super(message);
  }
}

type InstalledCodexAppServerState = {
  selection?: Promise<InstalledCodexAppServer | undefined>;
  pending?: boolean;
  selected?: InstalledCodexAppServer;
  rejected?: string;
  skipped?: SkippedInstalledCodexAppServer;
};

const installedCodex = resolveGlobalSingleton<InstalledCodexAppServerState>(
  Symbol.for("openclaw.codexInstalledAppServer"),
  () => ({}),
  (state) => {
    delete state.selection;
    delete state.selected;
    delete state.pending;
    delete state.rejected;
    delete state.skipped;
  },
);

type ResolveManagedCodexNativeCommandOptions = {
  platform?: NodeJS.Platform;
  arch?: NodeJS.Architecture;
  pathExists?: (filePath: string) => boolean;
  resolvePackageJson?: (packageName: string, root: string) => string | undefined;
};

export function setManagedCodexPluginRoot(pluginRoot: string | undefined): void {
  registeredCodexPlugin.root = pluginRoot;
}

async function resolveInstalledCodexForOrder(
  order: CodexManagedCommandOrder,
  options: Pick<ResolveManagedCodexAppServerOptions, "platform" | "selectionTimeoutMs" | "config">,
): Promise<InstalledCodexAppServer | undefined> {
  const platform = options.platform ?? process.platform;
  if (order === "desktop-first") {
    for (const command of resolveMacOSDesktopCodexAppServerCommandCandidates(platform)) {
      if (await commandPathExists(command, platform)) {
        return undefined;
      }
    }
  }
  const probeTimeoutMs = resolveTimeoutMs(
    "plugin.codex.installed.probe",
    INSTALLED_CODEX_PROBE_TIMEOUT_MS,
    options.config,
  );
  return resolveInstalledCodexAppServer(
    Math.min(options.selectionTimeoutMs ?? probeTimeoutMs, probeTimeoutMs),
    options.config,
  );
}

async function resolveInstalledCodexAppServer(
  timeoutMs: number,
  config?: CodexTimeoutConfig,
): Promise<InstalledCodexAppServer | undefined> {
  if (!installedCodex.selection) {
    installedCodex.pending = true;
    const selection = decideInstalledCodexAppServer(timeoutMs, config).then((decision) => {
      if (installedCodex.selection !== selection) {
        return undefined;
      }
      delete installedCodex.pending;
      embeddedAgentLog.info(
        "selected" in decision
          ? `Codex app-server: using installed ${decision.found} ${decision.selected.version} (newer than bundled ${CODEX_APP_SERVER_VERSION})`
          : `Codex app-server: using bundled ${CODEX_APP_SERVER_VERSION} (${decision.reason})`,
      );
      if ("selected" in decision) {
        installedCodex.selected = decision.selected;
        return decision.selected;
      }
      if (decision.skipped) {
        installedCodex.skipped = decision.skipped;
      }
      return undefined;
    });
    installedCodex.selection = selection;
  }
  const selection = installedCodex.selection;
  if (!installedCodex.pending) {
    return selection;
  }
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      if (installedCodex.selection === selection) {
        installedCodex.selection = Promise.resolve(undefined);
        installedCodex.skipped = { reason: "timed-out" };
        delete installedCodex.pending;
        embeddedAgentLog.info(
          `Codex app-server: using bundled ${CODEX_APP_SERVER_VERSION} (installed Codex selection exceeded its startup budget)`,
        );
      }
      resolve(undefined);
    }, timeoutMs);
  });
  try {
    return await Promise.race([selection, expired]);
  } finally {
    clearTimeout(timer);
  }
}

export function rejectInstalledCodexAppServer(
  command: string,
  error: unknown,
  reason: "timed-out" | "unknown" = "unknown",
): boolean {
  const selected = installedCodex.selected;
  if (selected?.command !== command) {
    return installedCodex.rejected === command;
  }
  installedCodex.rejected = command;
  installedCodex.selection = Promise.resolve(undefined);
  installedCodex.skipped = { version: selected.version, reason };
  delete installedCodex.selected;
  embeddedAgentLog.warn(
    `Codex app-server: installed ${command} ${selected.version} failed to start (${coerceErrorMessage(error)}); using bundled ${CODEX_APP_SERVER_VERSION} until the Gateway restarts`,
  );
  return true;
}

export function assertInstalledCodexAppServerVersion(
  command: string,
  serverVersion: string | undefined,
): void {
  const selected = installedCodex.selected;
  if (selected?.command === command && serverVersion !== selected.version) {
    throw new Error(`app-server reported ${serverVersion ?? "no version"}`);
  }
  if (selected?.command !== command && installedCodex.rejected === command) {
    throw new Error("another start already rejected this installed Codex");
  }
}

export function readSkippedInstalledCodexAppServer(): SkippedInstalledCodexAppServer | undefined {
  return installedCodex.skipped;
}

export function readInstalledCodexAppServerStatus(
  command: string,
): "selected" | "rejected" | undefined {
  if (installedCodex.selected?.command === command) {
    return "selected";
  }
  return installedCodex.rejected === command ? "rejected" : undefined;
}

async function decideInstalledCodexAppServer(
  timeoutMs: number,
  config?: CodexTimeoutConfig,
): Promise<
  | { found: string; selected: InstalledCodexAppServer }
  | { reason: string; skipped?: SkippedInstalledCodexAppServer }
> {
  const env = process.env;
  const selectionDeadline = performance.now() + timeoutMs;
  const found = resolveNodeHostExecutable("codex", { env, strategy: "direct" })?.executable;
  if (!found) {
    return { reason: "no codex on PATH" };
  }
  const launcher = resolveInstalledCodexLauncher(found, process.platform);
  if (!launcher) {
    return skipInstalled(
      `installed ${found} is not a native Codex executable or the official ${MANAGED_CODEX_APP_SERVER_PACKAGE} launcher`,
      "unknown",
    );
  }
  if (isManagedCodexDesktopCommand(launcher.command, process.platform)) {
    return skipInstalled(`installed ${found} belongs to a macOS desktop app`, "unknown");
  }
  let output: string;
  const versionTimeoutMs = Math.max(0, selectionDeadline - performance.now());
  if (versionTimeoutMs <= 0) {
    return skipInstalled(
      `installed ${found} selection timed out before the version check`,
      "timed-out",
    );
  }
  try {
    output = await runCodexVersionCommand(launcher.nativeCommand, process.env, versionTimeoutMs);
  } catch (error) {
    return skipInstalled(
      `installed ${found} --version failed: ${coerceErrorMessage(error)}`,
      "unknown",
    );
  }
  const version = parseCodexVersion(output);
  const parsed = version ? parseSemver(version) : null;
  if (!version || !parsed) {
    return skipInstalled(`installed ${found} did not report a parseable version`, "unknown");
  }
  const bundled = parseSemver(CODEX_APP_SERVER_VERSION)!;
  if (parsed.compare(bundled) <= 0) {
    return skipInstalled(`installed ${found} ${version} is not newer`, "not-newer", version);
  }
  if (parsed.prerelease.length > 0) {
    return skipInstalled(`installed ${found} ${version} is a prerelease`, "prerelease", version);
  }
  if (parsed.major !== bundled.major) {
    return skipInstalled(
      `installed ${found} ${version} is a different major version`,
      "different-major",
      version,
    );
  }
  const handshakeTimeoutMs = Math.max(0, selectionDeadline - performance.now());
  if (handshakeTimeoutMs <= 0) {
    return skipInstalled(
      `installed ${found} selection timed out before the app-server handshake`,
      "timed-out",
    );
  }
  let handshakeVersion: string | undefined;
  try {
    handshakeVersion = await (
      await import("./installed-probe.js")
    ).probeCodexAppServerHandshake(launcher.command, handshakeTimeoutMs, config);
  } catch (error) {
    return skipInstalled(
      `installed ${found} ${version} failed the app-server handshake: ${coerceErrorMessage(error)}`,
      error instanceof InstalledCodexProbeError ? error.reason : "unknown",
      version,
    );
  }
  if (handshakeVersion !== version) {
    return skipInstalled(
      `installed ${found} ${version} reported ${handshakeVersion ?? "no version"} from app-server`,
      "unknown",
      version,
    );
  }
  return { found, selected: { ...launcher, version } };
}

function skipInstalled(
  reason: string,
  skipReason: SkippedInstalledCodexAppServer["reason"],
  version?: string,
): { reason: string; skipped: SkippedInstalledCodexAppServer } {
  return { reason, skipped: { ...(version ? { version } : {}), reason: skipReason } };
}

function resolveInstalledCodexLauncher(
  found: string,
  platform: NodeJS.Platform,
): { command: string; nativeCommand: string } | undefined {
  let command: string;
  try {
    command = realpathSync(found);
    if (platform === "win32" && /\.(?:cmd|bat|ps1)$/iu.test(command)) {
      command = realpathSync(
        path.join(path.dirname(command), "node_modules", "@openai", "codex", "bin", "codex.js"),
      );
    }
  } catch {
    return undefined;
  }
  const packagedNative = resolvePackagedCodexNativeCommand(command);
  if (packagedNative) {
    return { command, nativeCommand: packagedNative };
  }
  if (/\.(?:[cm]?js|cmd|bat|ps1)$/iu.test(command) || startsWithShebang(command)) {
    return undefined;
  }
  return { command, nativeCommand: command };
}

function startsWithShebang(filePath: string): boolean {
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch {
    return true;
  }
  try {
    const buffer = Buffer.alloc(2);
    return readSync(fd, buffer, 0, 2, 0) === 2 && buffer.toString("latin1") === "#!";
  } finally {
    closeSync(fd);
  }
}

export function parseCodexVersion(output: string): string | undefined {
  return /(?:^|\s)(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(?:\s|$)/u.exec(
    output,
  )?.[1];
}

export async function runCodexVersionCommand(
  nativeCommand: string,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs: number = resolveTimeoutMs("plugin.codex.binary.version", CODEX_VERSION_TIMEOUT_MS),
): Promise<string> {
  const result = await runUtf8CommandWithTimeout([nativeCommand, "--version"], {
    baseEnv: env,
    timeoutMs,
    maxOutputBytes: CODEX_VERSION_MAX_OUTPUT_BYTES,
    outputCapture: "head",
    terminateOnOutputLimit: true,
    killProcessTree: true,
    killSignal: "SIGKILL",
    killGraceMs: 0,
  });
  if (result.termination !== "exit" || result.code !== 0 || result.outputLimitExceeded) {
    throw new Error(
      result.outputLimitExceeded
        ? "Version output exceeded its capture limit"
        : result.termination === "timeout"
          ? `Version check timed out after ${timeoutMs} ms`
          : `Version check failed (${result.signal ?? result.code ?? result.termination})`,
    );
  }
  return `${result.stdout}\n${result.stderr}`;
}

export function isManagedCodexScript(command: string): boolean {
  return /\.[cm]?js$/iu.test(command);
}

export function needsHostNode(command: string): boolean {
  return (
    isManagedCodexScript(command) &&
    resolveRuntimeWorkerEnv(pathToFileURL(command), {}).BUN_BE_BUN === "1"
  );
}

export async function resolveManagedCodexInterpreter(
  commands: readonly string[],
  timeoutMs?: number,
) {
  if (!commands.some(needsHostNode)) {
    return {};
  }
  const managedNodePath = await resolveNodeRuntimeExecutableAsync({
    deadline: timeoutMs === undefined ? undefined : Date.now() + timeoutMs,
  });
  return managedNodePath ? { managedNodePath } : {};
}

export async function resolveManagedCodexAppServerStartOptions(
  startOptions: CodexAppServerStartOptions,
  options: ResolveManagedCodexAppServerOptions = {},
): Promise<CodexAppServerStartOptions> {
  if (startOptions.transport !== "stdio" || startOptions.commandSource !== "managed") {
    return startOptions;
  }

  const pluginRoot = options.pluginRoot ?? registeredCodexPlugin.root;
  if (!pluginRoot) {
    throw new Error(
      "Codex plugin root is unavailable. Load the Codex plugin before starting its managed app-server.",
    );
  }
  const platform = options.platform ?? process.platform;
  const managedCommandOrder = startOptions.managedCommandOrder ?? "package-first";
  const installed =
    options.preferInstalled === false
      ? undefined
      : await resolveInstalledCodexForOrder(managedCommandOrder, {
          platform,
          selectionTimeoutMs: options.selectionTimeoutMs,
          config: options.config,
        });
  const candidateCommandPaths = resolveManagedCodexAppServerCommandCandidates(
    pluginRoot,
    platform,
    managedCommandOrder,
    installed?.command,
  );
  const commandPaths: string[] = [];
  for (const commandPath of candidateCommandPaths) {
    const isInstalled = commandPath === installed?.command;
    if (
      (await commandPathExists(commandPath, platform)) &&
      (!isInstalled || (await commandPathExists(installed.nativeCommand, platform)))
    ) {
      commandPaths.push(commandPath);
    } else if (isInstalled) {
      rejectInstalledCodexAppServer(commandPath, new Error("executable is no longer available"));
    }
  }
  const [commandPath, ...managedFallbackCommandPaths] = commandPaths;
  if (commandPath === undefined) {
    throw new Error(
      [
        `Managed Codex app-server binary was not found for ${MANAGED_CODEX_APP_SERVER_PACKAGE}.`,
        "Reinstall or update OpenClaw, or run pnpm install in a source checkout.",
        "Set plugins.entries.codex.config.appServer.command or OPENCLAW_CODEX_APP_SERVER_BIN to use a custom Codex binary.",
      ].join(" "),
    );
  }

  return {
    ...startOptions,
    command: commandPath,
    commandSource: "resolved-managed",
    ...(await resolveManagedCodexInterpreter(commandPaths)),
    ...(managedFallbackCommandPaths.length > 0 ? { managedFallbackCommandPaths } : {}),
  };
}

export function resolveManagedCodexNativeCommand(
  command: string,
  options: ResolveManagedCodexNativeCommandOptions = {},
): string | undefined {
  const platform = options.platform ?? process.platform;
  const installedNative = installedCodex.selected;
  if (installedNative?.command === command) {
    return installedNative.nativeCommand;
  }
  if (isManagedCodexDesktopCommand(command, platform)) {
    return command;
  }
  const target = `${platform === "android" ? "linux" : platform}-${options.arch ?? process.arch}`;
  const triple = NATIVE_TARGET_TRIPLES.get(target);
  if (!triple) {
    return undefined;
  }
  const packageRoot = resolveManagedCodexPackageRootForCommand(command, platform);
  if (!packageRoot) {
    return undefined;
  }
  const resolvePackageJson = options.resolvePackageJson ?? resolvePackageJsonFromRoot;
  const pathExists = options.pathExists ?? existsSync;
  const packageJsonPath =
    resolvePackageJson(`@openai/codex-${target}`, packageRoot) ??
    resolvePackageJson(MANAGED_CODEX_APP_SERVER_PACKAGE, packageRoot);
  if (!packageJsonPath) {
    return undefined;
  }
  const candidate = path.join(
    path.dirname(packageJsonPath),
    "vendor",
    triple,
    "bin",
    platform === "win32" ? "codex.exe" : "codex",
  );
  return pathExists(candidate) ? candidate : undefined;
}

export function resolvePackagedCodexNativeCommand(entrypoint: string): string | undefined {
  const packageRoot = path.dirname(path.dirname(entrypoint));
  if (
    path.basename(packageRoot) !== "codex" ||
    path.basename(path.dirname(packageRoot)) !== "@openai" ||
    path.relative(packageRoot, entrypoint) !== path.join("bin", "codex.js")
  ) {
    return undefined;
  }
  return resolveManagedCodexNativeCommand(entrypoint);
}

export function isManagedCodexDesktopCommand(
  command: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return (
    platform === "darwin" &&
    resolveMacOSDesktopCodexAppServerCommandCandidates(platform).includes(command)
  );
}

function resolveManagedCodexPackageRootForCommand(
  command: string,
  platform: NodeJS.Platform,
): string | undefined {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const commandPaths = [command];
  try {
    commandPaths.unshift(realpathSync(command));
  } catch {}
  for (const commandPath of commandPaths) {
    let current = pathApi.dirname(commandPath);
    while (true) {
      if (
        pathApi.basename(current) === "codex" &&
        pathApi.basename(pathApi.dirname(current)) === "@openai"
      ) {
        return current;
      }
      if (pathApi.basename(current) === ".bin") {
        return pathApi.join(pathApi.dirname(current), "@openai", "codex");
      }
      const parent = pathApi.dirname(current);
      if (parent === current) {
        break;
      }
      current = parent;
    }
  }
  return undefined;
}

function resolvePackageJsonFromRoot(packageName: string, root: string): string | undefined {
  try {
    const manifestPath = realpathSync(path.join(root, "package.json"));
    return createRequire(manifestPath).resolve(`${packageName}/package.json`);
  } catch {
    return undefined;
  }
}

function resolveManagedCodexAppServerCommandCandidates(
  pluginRoot: string,
  platform: NodeJS.Platform,
  managedCommandOrder: CodexManagedCommandOrder,
  installedCommand: string | undefined,
): string[] {
  const packageCommand = resolveManagedCodexPackageEntrypoint(pluginRoot);
  const packageCommandPaths = [installedCommand, packageCommand].filter(
    (command): command is string => command !== undefined,
  );
  if (managedCommandOrder === "package-only") {
    return packageCommandPaths;
  }
  const desktopCommandPaths = resolveMacOSDesktopCodexAppServerCommandCandidates(platform);
  return managedCommandOrder === "desktop-first"
    ? [...desktopCommandPaths, ...packageCommandPaths]
    : [...packageCommandPaths, ...desktopCommandPaths];
}

export function resolveManagedCodexPackageEntrypoint(pluginRoot: string): string | undefined {
  try {
    return createRequire(path.join(pluginRoot, "package.json")).resolve(
      `${MANAGED_CODEX_APP_SERVER_PACKAGE}/bin/codex.js`,
    );
  } catch {
    return undefined;
  }
}

export function hasManagedCodexAppServerBinary(): boolean {
  const root = registeredCodexPlugin.root;
  if (
    root &&
    resolveManagedCodexAppServerCommandCandidates(
      root,
      process.platform,
      "package-first",
      installedCodex.selected?.command,
    ).some((command) => existsSync(command) && resolveManagedCodexNativeCommand(command))
  ) {
    return true;
  }
  const found = resolveNodeHostExecutable("codex", {
    strategy: "direct",
    useCache: false,
  })?.executable;
  return (
    found !== undefined && resolveInstalledCodexLauncher(found, process.platform) !== undefined
  );
}

async function commandPathExists(filePath: string, platform: NodeJS.Platform): Promise<boolean> {
  return canAccess(filePath, platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
}
