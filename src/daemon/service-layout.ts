import fs from "node:fs/promises";
import path from "node:path";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { isStandaloneRuntimeExecutable } from "../../cli-invocation.mjs";
import { quoteCliArg } from "../cli/quote-cli-arg.js";
import { consumeRootCommandOptionToken, FLAG_TERMINATOR } from "../infra/cli-root-options.js";
import { pathExists } from "../infra/fs-safe.js";
import {
  resolveGitReleaseEntrypointForForwardingTree,
  resolveGitReleaseEntrypointForLauncher,
} from "../infra/git-release-paths.js";
import { readPackageName, readPackageVersion } from "../infra/package-json.js";
import { realpathOrResolve } from "../infra/path-existence.js";
import { hasNodeErrorCode, isPathInside } from "../infra/path-guards.js";
import {
  runtimeProcessExternalPackageEntrypoints,
  runtimeProcessGatewayEntrypointNames,
} from "../infra/runtime-process-manifest.js";
import { isBunRuntime, resolveRuntimeScriptPosition } from "./runtime-binary.js";
import {
  hasGatewayServiceLauncherOverride,
  resolveManagedGatewayServiceProcessEnv,
  type GatewayServiceCommandConfig,
  type GatewayServiceState,
} from "./service-types.js";
import { isSystemdManagerUid } from "./systemd-bus-query.js";

export type GatewayServiceLayoutSummary = {
  execStart: string;
  sourcePath?: string;
  sourcePathReal?: string;
  sourceScope?: "user" | "system";
  entrypoint?: string;
  entrypointReal?: string;
  packageRoot?: string;
  packageRootReal?: string;
  packageVersion?: string;
  entrypointSourceCheckout?: boolean;
};

export type GatewayServiceInstallationDrift = {
  serviceRoot: string;
  activeRoot: string;
  serviceVersion?: string;
  activeVersion?: string;
};

export async function resolveGatewayServiceInstallationRefreshRoot(params: {
  root: string | undefined;
  state: GatewayServiceState;
}): Promise<string | undefined> {
  const { root, state } = params;
  const { command } = state;
  const managerUid = state.runtime?.systemd?.managerUid;
  if (
    !root ||
    !command ||
    isBunRuntime(command.programArguments[0] ?? "") ||
    isStandaloneRuntimeExecutable(command.programArguments[0] ?? "") ||
    state.loadState.status === "unknown" ||
    (state.runtime?.status !== "running" && state.runtime?.status !== "stopped") ||
    (process.platform === "linux" && !isSystemdManagerUid(managerUid)) ||
    (state.definitionMutationCapability?.kind ?? "writable") !== "writable" ||
    hasGatewayServiceLauncherOverride(command) ||
    resolveManagedGatewayServiceProcessEnv(command, state.env) === null ||
    (await readPackageName(root)) !== "openclaw" ||
    (await isGatewayServiceSourceCheckoutRoot(root))
  ) {
    return undefined;
  }
  const layout = await summarizeGatewayServiceLayout(command);
  return layout?.entrypointSourceCheckout ? undefined : layout?.packageRootReal;
}

export function resolveManagedServiceNodeRunner(
  command: GatewayServiceCommandConfig | null,
): string | undefined {
  const args = command?.programArguments ?? [];
  const runner = args.indexOf("gateway") > 1 ? args[0] : undefined;
  const executable = normalizeOptionalString(runner ? path.basename(runner) : undefined);
  return ["node", "node.exe"].includes(executable?.toLowerCase() ?? "") ? runner : undefined;
}

async function haveSameDirectoryIdentity(leftPath: string, rightPath: string): Promise<boolean> {
  const [left, right] = await Promise.all(
    [leftPath, rightPath].map((directory) => fs.stat(directory).catch(() => null)),
  );
  return Boolean(left && right && left.dev === right.dev && left.ino === right.ino);
}

export async function inspectGatewayServiceInstallationDrift(
  layout: Pick<GatewayServiceLayoutSummary, "packageRootReal" | "packageVersion"> | undefined,
  activeRoot: string,
  checkDeadline?: () => void,
): Promise<GatewayServiceInstallationDrift | undefined> {
  const serviceRoot = layout?.packageRootReal;
  if (!serviceRoot) {
    return undefined;
  }
  const activeRootReal = await tryRealpath(activeRoot);
  if (!activeRootReal || serviceRoot === activeRootReal) {
    return undefined;
  }
  checkDeadline?.();
  if (await haveSameDirectoryIdentity(serviceRoot, activeRootReal)) {
    return undefined;
  }
  checkDeadline?.();
  const activeVersion = (await readPackageVersion(activeRootReal)) ?? undefined;
  checkDeadline?.();
  const serviceVersion =
    layout.packageVersion ?? (await readPackageVersion(serviceRoot)) ?? undefined;
  return { serviceRoot, activeRoot: activeRootReal, serviceVersion, activeVersion };
}

function resolveSystemdScopeFromServicePath(
  sourcePath: string | undefined,
): "user" | "system" | undefined {
  const normalized = sourcePath?.replaceAll("\\", "/") ?? "";
  if (!normalized.endsWith(".service")) {
    return undefined;
  }
  if (
    normalized.startsWith("/etc/systemd/") ||
    normalized.startsWith("/usr/lib/systemd/") ||
    normalized.startsWith("/lib/systemd/")
  ) {
    return "system";
  }
  return "user";
}

export function isInaccessibleServiceProbeError(err: unknown): boolean {
  return hasNodeErrorCode(err, "EACCES") || hasNodeErrorCode(err, "EPERM");
}

function probeStandaloneRuntimeExecutable(executable: string): boolean | null {
  try {
    return isStandaloneRuntimeExecutable(executable);
  } catch (err) {
    if (isInaccessibleServiceProbeError(err)) {
      return null;
    }
    throw err;
  }
}

function resolveEntrypointIndexWithScript(
  args: readonly string[],
  script: number | { kind: string },
): number | undefined {
  if (typeof script !== "number" && script.kind === "other") {
    return undefined;
  }
  const first = typeof script === "number" ? script : 0;
  const last = typeof script === "number" ? script : args.length - 1;
  for (let entrypoint = first; entrypoint <= last; entrypoint++) {
    const argument = args[entrypoint];
    if (!argument || argument.startsWith("-")) {
      continue;
    }
    let command = entrypoint + 1;
    while (command < args.length) {
      if (args[command] === FLAG_TERMINATOR) {
        command++;
        break;
      }
      const consumed = consumeRootCommandOptionToken(args, command);
      if (!consumed) {
        break;
      }
      command += consumed;
    }
    if (args[command] === "gateway" || (args[command] === "node" && args[command + 1] === "run")) {
      return entrypoint;
    }
  }
  return undefined;
}

export function resolveServiceEntrypointIndex(args: readonly string[]): number | undefined {
  const { position: script } = isStandaloneRuntimeExecutable(args[0] ?? "")
    ? { position: { kind: "not-runtime" } }
    : resolveRuntimeScriptPosition(args);
  return resolveEntrypointIndexWithScript(args, script);
}

export function resolveServiceEntrypoint(
  command: Pick<GatewayServiceCommandConfig, "programArguments" | "workingDirectory">,
  checkDeadline?: () => void,
): string | undefined {
  return resolveServiceEntrypointWithIndex(
    command,
    resolveServiceEntrypointIndex(command.programArguments),
    checkDeadline,
  );
}

function resolveServiceEntrypointWithIndex(
  command: Pick<GatewayServiceCommandConfig, "programArguments" | "workingDirectory">,
  entrypointIndex: number | undefined,
  checkDeadline?: () => void,
): string | undefined {
  if (entrypointIndex === undefined) {
    return undefined;
  }
  let entrypoint = command.programArguments[entrypointIndex];
  if (!entrypoint) {
    return undefined;
  }
  if (!path.isAbsolute(entrypoint) && !path.win32.isAbsolute(entrypoint)) {
    const cwd = command.workingDirectory?.trim();
    if (cwd && path.isAbsolute(cwd)) {
      entrypoint = path.resolve(cwd, entrypoint);
    } else if (cwd && path.win32.isAbsolute(cwd)) {
      entrypoint = path.win32.resolve(cwd, entrypoint);
    } else {
      return undefined;
    }
  }
  checkDeadline?.();
  return (
    resolveGitReleaseEntrypointForLauncher(entrypoint, checkDeadline) ??
    resolveGitReleaseEntrypointForForwardingTree(entrypoint, checkDeadline) ??
    entrypoint
  );
}

export function resolveServiceRuntimeArguments(programArguments: string[]): string[] {
  const index = resolveServiceEntrypointIndex(programArguments);
  const entrypoint = resolveServiceEntrypointWithIndex({ programArguments }, index);
  return index !== undefined && entrypoint
    ? programArguments.with(index, entrypoint)
    : programArguments;
}

export async function findPinnedGatewayReleaseEntry(
  command: Pick<GatewayServiceCommandConfig, "programArguments" | "workingDirectory">,
  releasesDirectory: string,
): Promise<string | undefined> {
  const { position } = resolveRuntimeScriptPosition(command.programArguments);
  const entry =
    typeof position === "number"
      ? command.programArguments[position]
      : position.kind === "not-runtime"
        ? command.programArguments[0]
        : undefined;
  if (!entry) {
    return undefined;
  }
  const workingDirectory = command.workingDirectory;
  const absolute = path.isAbsolute(entry)
    ? entry
    : workingDirectory && path.isAbsolute(workingDirectory)
      ? `${workingDirectory}/${entry}`
      : undefined;
  if (!absolute) {
    return undefined;
  }
  const [program, releases] = await Promise.all(
    [absolute, releasesDirectory].map((file) => fs.realpath(file).catch(() => undefined)),
  );
  if (!program || !releases) {
    return undefined;
  }
  const [id, name, ...parts] = path.relative(releases, program).split(path.sep);
  if (!id || id === ".." || name !== "openclaw") {
    return undefined;
  }
  const file = parts.join("/");
  return file === runtimeProcessExternalPackageEntrypoints.cliLauncher ||
    runtimeProcessGatewayEntrypointNames.some(
      (key) => runtimeProcessExternalPackageEntrypoints[key] === file,
    )
    ? program
    : undefined;
}

function tryRealpath(value: string): Promise<string>;
function tryRealpath(value: string | undefined): Promise<string | undefined>;
async function tryRealpath(value: string | undefined): Promise<string | undefined> {
  return value ? realpathOrResolve(path.resolve(value)) : undefined;
}

async function isGatewayServiceSourceCheckoutRoot(candidate: string): Promise<boolean> {
  const hasRepoMarker =
    (await pathExists(path.join(candidate, ".git"))) ||
    (await pathExists(path.join(candidate, "pnpm-workspace.yaml")));
  if (!hasRepoMarker) {
    return false;
  }
  return (
    (await pathExists(path.join(candidate, "src"))) &&
    (await pathExists(path.join(candidate, "extensions")))
  );
}

async function resolveOpenClawPackageRoot(entrypoint: string, checkDeadline?: () => void) {
  let current = path.dirname(path.resolve(entrypoint));
  for (let depth = 0; depth < 8; depth += 1) {
    const name = await readPackageName(current);
    checkDeadline?.();
    if (name === "openclaw") {
      return current;
    }
    const next = path.dirname(current);
    if (next === current) {
      return undefined;
    }
    current = next;
  }
  return undefined;
}

export async function resolveGatewayServicePackage(
  command: Pick<GatewayServiceCommandConfig, "programArguments" | "workingDirectory">,
  checkDeadline?: () => void,
) {
  const rawIndex = resolveServiceEntrypointIndex(command.programArguments);
  checkDeadline?.();
  const rawEntry = rawIndex === undefined ? undefined : command.programArguments[rawIndex];
  const cwd = command.workingDirectory?.trim();
  let resolvedCommand = command;
  if (
    rawEntry &&
    !path.isAbsolute(rawEntry) &&
    !path.win32.isAbsolute(rawEntry) &&
    cwd &&
    path.isAbsolute(cwd)
  ) {
    const realCwd = await tryRealpath(cwd);
    checkDeadline?.();
    resolvedCommand = { ...command, workingDirectory: realCwd };
  }
  const entrypoint = resolveServiceEntrypointWithIndex(resolvedCommand, rawIndex, checkDeadline);
  checkDeadline?.();
  const entrypointReal = await tryRealpath(entrypoint);
  checkDeadline?.();
  const packageRoot = entrypointReal
    ? await resolveOpenClawPackageRoot(entrypointReal, checkDeadline)
    : undefined;
  checkDeadline?.();
  const packageRootReal = await tryRealpath(packageRoot);
  checkDeadline?.();
  return { entrypoint, entrypointReal, packageRoot, packageRootReal };
}

export async function summarizeGatewayServiceLayout(
  command: Pick<
    GatewayServiceCommandConfig,
    "programArguments" | "workingDirectory" | "sourcePath"
  > | null,
): Promise<GatewayServiceLayoutSummary | undefined> {
  if (!command) {
    return undefined;
  }
  const sourcePath = command.sourcePath?.trim() || undefined;
  const [sourcePathReal, installation] = await Promise.all([
    tryRealpath(sourcePath),
    resolveGatewayServicePackage(command),
  ]);
  const { entrypoint, entrypointReal, packageRoot, packageRootReal } = installation;
  const packageVersion = packageRoot
    ? ((await readPackageVersion(packageRoot)) ?? undefined)
    : undefined;
  const entrypointSourceCheckout = packageRootReal
    ? await isGatewayServiceSourceCheckoutRoot(packageRootReal)
    : undefined;

  return {
    execStart: command.programArguments.map(quoteCliArg).join(" "),
    ...(sourcePath ? { sourcePath } : {}),
    ...(sourcePathReal ? { sourcePathReal } : {}),
    ...(sourcePath ? { sourceScope: resolveSystemdScopeFromServicePath(sourcePath) } : {}),
    ...(entrypoint ? { entrypoint } : {}),
    ...(entrypointReal ? { entrypointReal } : {}),
    ...(packageRoot ? { packageRoot } : {}),
    ...(packageRootReal ? { packageRootReal } : {}),
    ...(packageVersion ? { packageVersion } : {}),
    ...(entrypointSourceCheckout !== undefined ? { entrypointSourceCheckout } : {}),
  };
}

export async function gatewayServiceCommandOverlapsPhysicalInstallation(
  root: string,
  command: GatewayServiceCommandConfig | null,
): Promise<boolean | null> {
  const layout = await summarizeGatewayServiceLayout(command);
  if (!layout?.packageRootReal || !layout.entrypointReal) {
    return null;
  }
  const [destination, serving] = await Promise.all(
    [root, layout.packageRootReal].map((directory) => fs.realpath(directory).catch(() => null)),
  );
  if (!destination || !serving) {
    return null;
  }
  if (isPathInside(destination, serving) || isPathInside(serving, destination)) {
    return true;
  }
  return haveSameDirectoryIdentity(destination, serving);
}

function isPosixInside(parent: string, child: string): boolean {
  const rel = path.posix.relative(parent, child);
  return rel !== ".." && !rel.startsWith("../");
}

export async function gatewayServiceCommandUsesTree(
  root: string,
  command: Pick<GatewayServiceCommandConfig, "programArguments" | "workingDirectory">,
): Promise<boolean> {
  const index = resolveServiceEntrypointIndex(command.programArguments);
  const raw = index === undefined ? undefined : command.programArguments[index];
  const cwd = command.workingDirectory;
  const entry =
    raw &&
    (path.isAbsolute(raw)
      ? raw
      : cwd && path.isAbsolute(cwd)
        ? path.resolve(await tryRealpath(cwd), raw)
        : undefined);
  if (!entry) {
    return true;
  }
  const [rootReal, entryReal] = await Promise.all([tryRealpath(root), tryRealpath(entry)]);
  return (
    isPathInside(rootReal, entryReal) ||
    (await haveSameDirectoryIdentity(rootReal, path.dirname(entryReal)))
  );
}

export async function gatewayServiceCommandHasSeparateInaccessibleRoot(
  root: string,
  command: Pick<GatewayServiceCommandConfig, "programArguments" | "workingDirectory"> & {
    serviceUser: string;
  },
): Promise<boolean> {
  if (process.platform !== "linux") {
    return false;
  }
  const uid = process.geteuid?.();
  const serviceUser = command.serviceUser.trim();
  if (
    !(typeof uid === "number" && uid > 0) ||
    !serviceUser ||
    serviceUser === "root" ||
    serviceUser === "0"
  ) {
    return false;
  }

  const args = command.programArguments;
  const { position: script } =
    probeStandaloneRuntimeExecutable(args[0] ?? "") === true
      ? { position: { kind: "not-runtime" } }
      : resolveRuntimeScriptPosition(args);
  const idx = resolveEntrypointIndexWithScript(args, script);
  const raw = idx === undefined ? undefined : args[idx]?.trim();
  if (!raw) {
    return false;
  }
  let unnormalized = raw;
  if (!path.posix.isAbsolute(raw)) {
    const cwd = command.workingDirectory?.trim();
    if (!cwd || !path.posix.isAbsolute(cwd)) {
      return false;
    }
    unnormalized = `${cwd.replace(/\/+$/u, "")}/${raw}`;
  }
  const parts = unnormalized.split("/").filter(Boolean);
  if (parts.length === 0 || parts.includes(".") || parts.includes("..")) {
    return false;
  }

  const rootReal = await fs.realpath(root).catch(() => null);
  if (!rootReal || !path.posix.isAbsolute(rootReal)) {
    return false;
  }
  try {
    await fs.realpath(unnormalized);
    return false;
  } catch (err) {
    if (!isInaccessibleServiceProbeError(err)) {
      return false;
    }
  }

  let current = "/";
  let lastStat = await fs.lstat("/").catch(() => null);
  if (!lastStat?.isDirectory()) {
    return false;
  }
  let separate = false;
  for (const part of parts) {
    const next = path.posix.join(current, part);
    let st;
    try {
      st = await fs.lstat(next);
    } catch (err) {
      separate =
        isInaccessibleServiceProbeError(err) &&
        lastStat.uid !== uid &&
        !isPosixInside(current, rootReal) &&
        !isPosixInside(rootReal, current);
      break;
    }
    if (!st.isDirectory()) {
      return false;
    }
    current = next;
    lastStat = st;
  }
  if (!separate) {
    return false;
  }

  let hasPrivate = false;
  for (let dir = rootReal; ; dir = path.posix.dirname(dir)) {
    const st = await fs.lstat(dir).catch(() => null);
    if (!st?.isDirectory()) {
      return false;
    }
    hasPrivate ||= st.uid === uid && (st.mode & 0o077) === 0;
    if (dir === "/") {
      return hasPrivate;
    }
  }
}

export async function gatewayServiceCommandMatchesRoot(
  root: string | undefined,
  command: GatewayServiceCommandConfig | null,
): Promise<boolean | null> {
  const expectedRoot = normalizeOptionalString(root);
  if (!expectedRoot) {
    return null;
  }
  const layout = await summarizeGatewayServiceLayout(command);
  const serviceRoot = layout?.packageRoot;
  const serviceEntrypoint = layout?.entrypoint;
  if (
    !serviceRoot ||
    !serviceEntrypoint ||
    (!path.isAbsolute(serviceEntrypoint) && !path.win32.isAbsolute(serviceEntrypoint))
  ) {
    return null;
  }
  const [expectedRootReal, serviceRootReal] = await Promise.all([
    tryRealpath(expectedRoot),
    tryRealpath(serviceRoot),
  ]);
  if (expectedRootReal === serviceRootReal) {
    return true;
  }
  const [expected, actual] = await Promise.all(
    [expectedRootReal, serviceRootReal].map((directory) => fs.stat(directory).catch(() => null)),
  );
  if (expected && actual && expected.dev === actual.dev && expected.ino === actual.ino) {
    return true;
  }
  const managed = command?.managedDefinition;
  if (!managed || (await gatewayServiceCommandMatchesRoot(expectedRoot, managed)) !== true) {
    return false;
  }
  const namespace = path.dirname(expectedRootReal);
  const managedLayout = await summarizeGatewayServiceLayout(managed);
  const stableEntry = path.join(
    namespace,
    "current",
    "dist",
    path.basename(managedLayout?.entrypoint ?? ""),
  );
  if (serviceEntrypoint !== stableEntry) {
    return false;
  }
  const releases = path.join(namespace, "releases");
  if (serviceRootReal.startsWith(`${releases}${path.sep}`)) {
    return true;
  }
  try {
    for await (const entry of await fs.opendir(releases)) {
      const candidate = await fs.lstat(path.join(releases, entry.name));
      if (actual && candidate.dev === actual.dev && candidate.ino === actual.ino) {
        return true;
      }
    }
  } catch {}
  return false;
}
