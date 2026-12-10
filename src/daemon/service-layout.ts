import fs from "node:fs/promises";
import path from "node:path";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { isStandaloneRuntimeExecutable } from "../../cli-invocation.mjs";
import { quoteCliArg } from "../cli/quote-cli-arg.js";
import { consumeRootCommandOptionToken, FLAG_TERMINATOR } from "../infra/cli-root-options.js";
import { pathExists } from "../infra/fs-safe.js";
import {
  resolveGitReleaseEntrypointForForwardingTree,
  resolveGitReleaseEntrypointForLauncher,
} from "../infra/git-release-paths.js";
import { tryReadJson } from "../infra/json-files.js";
import { readPackageName, readPackageVersion } from "../infra/package-json.js";
import { realpathOrResolve } from "../infra/path-existence.js";
import { isPathInside } from "../infra/path-guards.js";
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
  /** Build id recorded in the install's dist/build-info.json right now, not the one a
   * running Gateway loaded. A rebuild replaces this while the process keeps the old one. */
  packageBuildId?: string;
  entrypointSourceCheckout?: boolean;
};

export type GatewayServiceInstallationDrift = {
  serviceRoot: string;
  activeRoot: string;
  serviceVersion?: string;
  activeVersion?: string;
};

/** Shared admission for moving a verified packaged launcher onto the active CLI. */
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
  // Native heap flags and dev loaders separate the executable from the entrypoint.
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

/** Local package evidence remains available when the Gateway cannot answer a probe. */
export async function inspectGatewayServiceInstallationDrift(
  layout: Pick<GatewayServiceLayoutSummary, "packageRootReal" | "packageVersion"> | undefined,
  activeRoot: string,
): Promise<GatewayServiceInstallationDrift | undefined> {
  const serviceRoot = layout?.packageRootReal;
  const activeRootReal = await tryRealpath(activeRoot);
  if (!serviceRoot || !activeRootReal || serviceRoot === activeRootReal) {
    return undefined;
  }
  // A deployment can expose the same package through two bind mounts.
  if (await haveSameDirectoryIdentity(serviceRoot, activeRootReal)) {
    return undefined;
  }
  const activeVersion = (await readPackageVersion(activeRootReal)) ?? undefined;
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

export function resolveServiceEntrypointIndex(args: readonly string[]): number | undefined {
  const { position: script } = isStandaloneRuntimeExecutable(args[0] ?? "")
    ? { position: { kind: "not-runtime" } }
    : resolveRuntimeScriptPosition(args);
  if (typeof script !== "number" && script.kind === "other") {
    return undefined;
  }
  // Runtime flags belong before the script; CLI root options belong after it.
  // File launchers and custom runtimes retain their original argv indices.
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

export function resolveServiceEntrypoint(
  command: Pick<GatewayServiceCommandConfig, "programArguments" | "workingDirectory">,
): string | undefined {
  const entrypointIndex = resolveServiceEntrypointIndex(command.programArguments);
  if (entrypointIndex === undefined) {
    return undefined;
  }
  const entrypoint = command.programArguments[entrypointIndex];
  if (!entrypoint) {
    return undefined;
  }
  if (path.isAbsolute(entrypoint) || path.win32.isAbsolute(entrypoint)) {
    // The release launcher starts the release its link selects, and so does a converted
    // tree's entry, which forwards to that launcher.
    return (
      resolveGitReleaseEntrypointForLauncher(entrypoint) ??
      resolveGitReleaseEntrypointForForwardingTree(entrypoint) ??
      entrypoint
    );
  }
  // Service managers resolve relative commands against their configured
  // working directory; without an absolute base, ownership is ambiguous.
  const workingDirectory = command.workingDirectory?.trim();
  if (!workingDirectory) {
    return undefined;
  }
  if (path.isAbsolute(workingDirectory)) {
    return path.resolve(workingDirectory, entrypoint);
  }
  if (path.win32.isAbsolute(workingDirectory)) {
    return path.win32.resolve(workingDirectory, entrypoint);
  }
  return undefined;
}

/** The physical program a service starts, not the release a resident launcher would select. */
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

async function resolveOpenClawPackageRoot(entrypoint: string): Promise<string | undefined> {
  let current = path.dirname(path.resolve(entrypoint));
  // Installed dist entrypoints can sit several levels below package root in
  // pnpm layouts; bound the walk to avoid scanning arbitrary filesystem depth.
  for (let depth = 0; depth < 8; depth += 1) {
    if ((await readPackageName(current)) === "openclaw") {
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

/** Reads the build id currently on disk. A build rewrites this under a running Gateway,
 * so it is only comparable against the build id that Gateway reports having loaded. */
async function readPackageBuildId(packageRoot: string): Promise<string | undefined> {
  const info = asNullableRecord(
    await tryReadJson(path.join(packageRoot, "dist", "build-info.json"), { maxBytes: 16 * 1024 }),
  );
  const buildId = normalizeOptionalString(info?.buildId);
  // Matches the gateway-protocol bound on hello.server.buildId, so a corrupt or
  // partially written build-info cannot widen what status reports.
  return buildId && buildId.length <= 96 ? buildId : undefined;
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
  const entrypoint = resolveServiceEntrypoint(command);
  const [sourcePathReal, entrypointReal] = await Promise.all([
    tryRealpath(sourcePath),
    tryRealpath(entrypoint),
  ]);
  const packageRoot = entrypointReal ? await resolveOpenClawPackageRoot(entrypointReal) : undefined;
  const packageRootReal = await tryRealpath(packageRoot);
  const packageVersion = packageRoot
    ? ((await readPackageVersion(packageRoot)) ?? undefined)
    : undefined;
  const packageBuildId = packageRoot ? await readPackageBuildId(packageRoot) : undefined;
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
    ...(packageBuildId ? { packageBuildId } : {}),
    ...(entrypointSourceCheckout !== undefined ? { entrypointSourceCheckout } : {}),
  };
}

/** Physical installation overlap only; deployment current/releases names are not evidence. */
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

/** Compare an already inspected launcher with one installation; no service discovery or effects. */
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
  // Paired read-only release mounts have different paths but the same directory
  // identity. Copies of another release must remain foreign.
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
  // Deployment-owned current points into this installation's releases, either
  // by symlink or by a paired bind mount. Unrelated namespaces remain foreign.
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
  } catch {
    // Without directory identity proof, the override cannot authorize lifecycle actions.
  }
  return false;
}
