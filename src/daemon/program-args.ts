import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveOpenClawCliInvocation } from "../../cli-invocation.mjs";
import { SUPPORTED_NODE_VERSIONS } from "../../node-version.mjs";
import type { GatewayDaemonRuntime } from "../commands/daemon-runtime.js";
import { resolveBrewOpenClawPath } from "../infra/brew.js";
import {
  GIT_RELEASE_LAUNCHER,
  resolveGitReleaseEntrypointForLauncher,
  resolveGitReleaseLauncherForEntrypoint,
  resolveGitReleasePrefix,
  servingGitReleaseSlot,
} from "../infra/git-release-paths.js";
import { resolveRuntimeInstallPolicyArgs } from "../infra/runtime-worker-url.js";
import { hasReleaseUpdateOwner } from "../update/store.js";
import {
  buildGatewayDistEntrypointCandidates,
  buildGatewayInstallEntrypointCandidates,
  findFirstAccessibleGatewayEntrypoint,
  isGatewayDistEntrypointPath,
} from "./gateway-entrypoint.js";
import { resolveGatewayHeapExecArgv } from "./gateway-heap.js";
import type { GatewayServiceCommandConfig } from "./service-types.js";

type GatewayProgramArgs = {
  programArguments: string[];
  workingDirectory?: string;
};

export const OPENCLAW_WRAPPER_ENV_KEY = "OPENCLAW_WRAPPER";

/**
 * A same-version service entry, either a checked durable copy or one the install will
 * publish. Use it without probing, while still allowing the resident launcher to own it.
 */
export type PlannedCliEntrypoint = { planned: string };

/**
 * Plans the entrypoint inside `packageRoot`, a copy of the same version as the running CLI
 * that is not installed yet: the entry this CLI's own files resolve to, at the same relative path.
 */
export async function planCliEntrypoint(params: {
  sourceEntrypoint: string;
  sourceRoot: string;
  packageRoot: string;
  service: "gateway" | "node";
}): Promise<PlannedCliEntrypoint> {
  const source = await resolveCliEntrypointPathForService(params.sourceEntrypoint, params.service);
  const relative = path.relative(
    await fs.realpath(params.sourceRoot),
    await fs.realpath(source).catch(() => source),
  );
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Cannot plan the service CLI: ${source} is outside ${params.sourceRoot}.`);
  }
  return { planned: path.join(params.packageRoot, relative) };
}

const canAccessEntrypoint = (candidate: string) =>
  fs.access(candidate).then(
    () => true,
    () => false,
  );

function buildNodeInstallEntrypointCandidates(root: string): string[] {
  return ["openclaw.mjs", "dist/entry.js", "dist/entry.mjs"].map((entry) => path.join(root, entry));
}

/** Node services must enter through the supervisor, including when repairing old definitions. */
export function resolveNodeServiceEntrypoint(argv1 = process.argv[1]): Promise<string> {
  return resolveCliEntrypointPathForService(argv1, "node");
}

async function resolveCliEntrypointPathForService(
  argv1 = process.argv[1],
  service: "gateway" | "node" = "gateway",
): Promise<string> {
  if (!argv1) {
    throw new Error("Unable to resolve CLI entrypoint path");
  }

  const installCandidates =
    service === "node"
      ? buildNodeInstallEntrypointCandidates
      : buildGatewayInstallEntrypointCandidates;
  const normalized = path.resolve(argv1);
  const resolvedPath = await fs.realpath(normalized).catch(() => normalized);
  if (resolvedPath.includes(`${path.sep}.pnpm${path.sep}`)) {
    const { resolveOpenClawPackageRoot } = await import("../infra/openclaw-root.js");
    const { resolvePnpmGlobalInstallOwner } = await import("../infra/update-global.js");
    const packageRoot = await resolveOpenClawPackageRoot({ argv1: normalized });
    const owner = packageRoot ? await resolvePnpmGlobalInstallOwner(packageRoot) : null;
    if (
      packageRoot &&
      owner &&
      (await fs.realpath(owner.packageRoot).catch(() => null)) ===
        (await fs.realpath(packageRoot).catch(() => undefined))
    ) {
      // Persist the verified package link, never the replaceable store generation.
      const stableEntrypoint = await findFirstAccessibleGatewayEntrypoint(
        installCandidates(owner.packageRoot),
        canAccessEntrypoint,
      );
      if (stableEntrypoint) {
        return stableEntrypoint;
      }
    }
  }
  const looksLikeDist = isGatewayDistEntrypointPath(resolvedPath);
  if (looksLikeDist) {
    // Existing installed command lines may point at versioned pnpm realpaths.
    // Repair prefers stable package symlink paths when they still exist.
    const preferredDistEntrypoint = await findFirstAccessibleGatewayEntrypoint(
      service === "node"
        ? [
            ...new Set(
              [normalized, resolvedPath].flatMap((entry) =>
                installCandidates(path.dirname(path.dirname(entry))),
              ),
            ),
          ]
        : buildGatewayDistEntrypointCandidates(normalized, resolvedPath),
      canAccessEntrypoint,
    );
    if (preferredDistEntrypoint) {
      return preferredDistEntrypoint;
    }
    if (service === "node") {
      throw new Error(
        `Cannot find built CLI launcher beside ${normalized}. Reinstall OpenClaw and retry.`,
      );
    }
    // Prefer the original (possibly symlinked) path over the resolved realpath.
    // This keeps LaunchAgent/systemd paths stable across package version updates,
    // since symlinks like node_modules/openclaw -> .pnpm/openclaw@X.Y.Z/...
    // are automatically updated by pnpm, while the resolved path contains
    // version-specific directories that break after updates.
    if (
      isGatewayDistEntrypointPath(normalized) &&
      normalized !== resolvedPath &&
      (await canAccessEntrypoint(normalized))
    ) {
      return normalized;
    }
    return resolvedPath;
  }

  const distCandidates = buildDistCandidates(
    service === "node" ? [normalized, resolvedPath] : [resolvedPath, normalized],
    installCandidates,
  );

  const entrypoint = await findFirstAccessibleGatewayEntrypoint(
    distCandidates,
    canAccessEntrypoint,
  );
  if (entrypoint) {
    return entrypoint;
  }

  throw new Error(
    `Cannot find built CLI at ${distCandidates.join(" or ")}. Run "pnpm build" first, or use dev mode.`,
  );
}

function buildDistCandidates(
  inputs: string[],
  installCandidates: (root: string) => string[],
): string[] {
  const roots: string[] = [];
  for (const inputPath of inputs) {
    const baseDir = path.dirname(inputPath);
    roots.push(path.resolve(baseDir, ".."), baseDir);
    const parts = inputPath.split(path.sep);
    const binIndex = parts.lastIndexOf(".bin");
    if (binIndex > 0 && parts[binIndex - 1] === "node_modules") {
      // node_modules/.bin commands select the package root sibling.
      roots.push(path.join(parts.slice(0, binIndex).join(path.sep), path.basename(inputPath)));
    }
  }
  return [...new Set(roots.flatMap(installCandidates))];
}

function resolveRepoRootForDev(): string {
  const argv1 = process.argv[1];
  if (!argv1) {
    throw new Error("Unable to resolve repo root");
  }
  const normalized = path.resolve(argv1);
  const parts = normalized.split(path.sep);
  const srcIndex = parts.lastIndexOf("src");
  if (srcIndex === -1) {
    throw new Error("Dev mode requires running from repo (src/entry.ts)");
  }
  return parts.slice(0, srcIndex).join(path.sep);
}

export async function resolveOpenClawWrapperPath(
  inputPath: string | undefined,
): Promise<string | undefined> {
  const trimmed = inputPath?.trim();
  if (!trimmed) {
    return undefined;
  }
  const resolved = path.resolve(trimmed);
  try {
    const stat = await fs.stat(resolved);
    if (!stat.isFile()) {
      throw new Error("not a regular file");
    }
    // Wrappers replace the runtime executable, so require execute permission up
    // front rather than generating a service that fails at boot.
    await fs.access(resolved, fsConstants.X_OK);
  } catch (error) {
    const detail = error instanceof Error ? ` (${error.message})` : "";
    throw new Error(
      `${OPENCLAW_WRAPPER_ENV_KEY} must point to an executable file: ${resolved}${detail}`,
      { cause: error },
    );
  }
  return resolved;
}

async function resolveCliProgramArguments(params: {
  cliEntrypoint?: string | PlannedCliEntrypoint;
  env?: NodeJS.ProcessEnv;
  service?: "gateway" | "node";
  args: string[];
  dev?: boolean;
  runtime: GatewayDaemonRuntime;
  runtimePath?: string;
  wrapperPath?: string;
}): Promise<GatewayProgramArgs> {
  const wrapperPath = await resolveOpenClawWrapperPath(params.wrapperPath);
  if (wrapperPath) {
    return { programArguments: [wrapperPath, ...params.args] };
  }

  if (!params.runtimePath?.trim()) {
    throw new Error(
      params.runtime === "bun"
        ? "No supported Bun runtime was selected for the daemon. Install Bun 1.4.4 or newer with WAL-reset-safe node:sqlite, then retry."
        : `No supported Node runtime was selected for the daemon. Install Node ${SUPPORTED_NODE_VERSIONS}, then retry.`,
    );
  }
  const runtimePath = params.runtimePath;

  if (params.runtime === "standalone") {
    const invocation = resolveOpenClawCliInvocation({
      execPath: runtimePath,
      entryPath: null,
      args: params.args,
      execArgv: [],
    });
    return { programArguments: [invocation.command, ...invocation.args] };
  }

  if (params.dev) {
    const repoRoot = resolveRepoRootForDev();
    const devCliPath = path.join(repoRoot, "src", "entry.ts");
    await fs.access(devCliPath);
    return {
      programArguments:
        params.runtime === "bun"
          ? [
              runtimePath,
              ...resolveRuntimeInstallPolicyArgs(params.runtime),
              devCliPath,
              ...params.args,
            ]
          : [runtimePath, "--import", "tsx", devCliPath, ...params.args],
      workingDirectory: repoRoot,
    };
  }

  // The selected state's launcher owns ordinary installs; retained recovery entries stay explicit.
  const launcher =
    params.service === "node"
      ? null
      : typeof params.cliEntrypoint === "string"
        ? resolveGitReleaseEntrypointForLauncher(params.cliEntrypoint)
          ? params.cliEntrypoint
          : null
        : (await hasReleaseUpdateOwner(params.env))
          ? path.join(resolveGitReleasePrefix(params.env), GIT_RELEASE_LAUNCHER)
          : resolveGitReleaseLauncherForEntrypoint(
              path.join(
                servingGitReleaseSlot(resolveGitReleasePrefix(params.env)),
                "dist",
                "index.js",
              ),
            );
  const cliEntrypointPath =
    launcher && (await canAccessEntrypoint(launcher))
      ? launcher
      : typeof params.cliEntrypoint === "object"
        ? params.cliEntrypoint.planned
        : await resolveCliEntrypointPathForService(params.cliEntrypoint, params.service);
  return {
    programArguments: [
      runtimePath,
      ...resolveRuntimeInstallPolicyArgs(params.runtime),
      typeof params.cliEntrypoint === "object"
        ? cliEntrypointPath
        : ((await resolveBrewOpenClawPath(cliEntrypointPath)) ?? cliEntrypointPath),
      ...params.args,
    ],
  };
}

export async function resolveGatewayProgramArguments(params: {
  /** Retained or planned CLI entrypoint to use instead of this process's argv[1]. */
  cliEntrypoint?: string | PlannedCliEntrypoint;
  /** Captured install environment selecting the service's state directory. */
  env?: NodeJS.ProcessEnv;
  port: number;
  allowUnconfigured?: boolean;
  dev?: boolean;
  runtime: GatewayDaemonRuntime;
  runtimePath?: string;
  wrapperPath?: string;
  existingCommand?: GatewayServiceCommandConfig | null;
}): Promise<GatewayProgramArgs> {
  const gatewayArgs = ["gateway", "--port", String(params.port)];
  if (params.allowUnconfigured) {
    gatewayArgs.push("--allow-unconfigured");
  }
  const result = await resolveCliProgramArguments({
    ...params,
    args: gatewayArgs,
  });
  if (params.runtime === "node" && !params.wrapperPath?.trim()) {
    // Size only the managed Gateway, before Node loads its entrypoint. Keeping
    // automatic flags out of NODE_OPTIONS leaves ordinary spawned Node children alone.
    result.programArguments.splice(1, 0, ...resolveGatewayHeapExecArgv(params.existingCommand));
  }
  return result;
}

export async function resolveNodeProgramArguments(params: {
  resumeSavedTarget?: boolean;
  cliEntrypoint?: string | PlannedCliEntrypoint;
  host: string;
  port: number;
  contextPath?: string;
  tls?: boolean;
  tlsFingerprint?: string;
  nodeId?: string;
  displayName?: string;
  installedAppsSharing?: boolean;
  commands?: string[];
  allCommands?: boolean;
  dev?: boolean;
  runtime: GatewayDaemonRuntime;
  runtimePath?: string;
  wrapperPath?: string;
}): Promise<GatewayProgramArgs> {
  const args = ["node", "run"];
  if (!params.resumeSavedTarget) {
    args.push("--host", params.host, "--port", String(params.port));
    if (params.tls === false && !params.tlsFingerprint) {
      // Managed services must carry plaintext explicitly; omission would let the
      // node runtime re-inherit TLS from the operator's global Gateway config.
      args.push("--no-tls");
    } else if (params.tls || params.tlsFingerprint) {
      args.push("--tls");
    }
    if (params.tlsFingerprint) {
      args.push("--tls-fingerprint", params.tlsFingerprint);
    }
    if (params.contextPath) {
      args.push("--context-path", params.contextPath);
    }
  }
  if (params.nodeId) {
    args.push("--node-id", params.nodeId);
  }
  if (params.displayName) {
    args.push("--display-name", params.displayName);
  }
  if (params.installedAppsSharing !== undefined) {
    args.push(params.installedAppsSharing ? "--share-installed-apps" : "--no-share-installed-apps");
  }
  if (params.allCommands) {
    args.push("--all-commands");
  } else if (params.commands !== undefined) {
    args.push("--commands", params.commands.join(","));
  }
  return resolveCliProgramArguments({ ...params, service: "node", args });
}
