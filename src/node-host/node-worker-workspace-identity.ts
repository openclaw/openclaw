/** Validates node-owned placement workspace identities and canonical paths. */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { extractErrorCode } from "@openclaw/normalization-core/error-coercion";
import { resolveRuntimeScriptPosition } from "../daemon/runtime-binary.js";
import { normalizeExecutableToken } from "../infra/exec-wrapper-tokens.js";
import { hasNodeErrorCode, isPathInside } from "../infra/path-guards.js";
import { tightenPrivateDirRootSync } from "../infra/private-dir-mode.js";
import {
  POSIX_INLINE_COMMAND_FLAGS,
  resolveInlineCommandMatch,
} from "../infra/shell-inline-command.js";
import { POSIX_SHELLS_WITH_PLUS_OPTIONS } from "../infra/shell-wrapper-resolution.js";
import type { OpenClawPluginNodeWorkspaceLease } from "../plugins/types.node-host.js";
import type { NodeWorkerWorkspaceRetainInput } from "../worker/node-workspace-retain-protocol.js";
import type { NodeWorkerPreparedWorkspaceRow } from "./node-worker-prepared-workspace-store.js";

const GATEWAY_NAMESPACE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

export function assertNodePreparedWorkspacePaths(
  root: string,
  request: {
    gatewayNamespace: string;
    cacheKey: string;
    workspaceDir: string;
    homeDir: string;
  },
): void {
  const ownerRoot = path.join(root, request.gatewayNamespace, request.cacheKey);
  if (
    !GATEWAY_NAMESPACE_PATTERN.test(request.gatewayNamespace) ||
    !/^[a-f0-9]{64}$/u.test(request.cacheKey)
  ) {
    throw new Error("INVALID_REQUEST: invalid prepared workspace identity");
  }
  for (const [name, target] of [
    ["workspace", request.workspaceDir],
    ["home", request.homeDir],
  ] as const) {
    const expected = path.join(ownerRoot, name);
    const stats = fs.lstatSync(target);
    if (
      target !== expected ||
      !stats.isDirectory() ||
      fs.realpathSync.native(target) !== expected
    ) {
      throw new Error("INVALID_REQUEST: prepared workspace path escaped its owner root");
    }
  }
}

export function resolveNodePreparedWorkspaceIdentity(
  root: string,
  row: NodeWorkerPreparedWorkspaceRow,
  request: NodeWorkerManagedWorkspaceRequest,
) {
  if (
    row.state !== "bound" ||
    row.workspace_dir !== request.workspaceDir ||
    row.environment_id !== request.environmentId ||
    row.session_id !== request.sessionId ||
    row.session_key !== request.sessionKey ||
    row.owner_epoch !== request.ownerEpoch ||
    row.bound_at_ms === null ||
    row.retired_at_ms !== null
  ) {
    throw new Error("INVALID_REQUEST: node placement does not own the prepared workspace");
  }
  assertNodePreparedWorkspacePaths(root, {
    gatewayNamespace: row.gateway_namespace,
    cacheKey: row.cache_key,
    workspaceDir: row.workspace_dir,
    homeDir: row.home_dir,
  });
  return {
    workspaceDir: row.workspace_dir,
    homeDir: row.home_dir,
    gatewayNamespace: row.gateway_namespace,
    generationKey: nodeWorkerWorkspaceLaunchGenerationKey({
      gatewayNamespace: row.gateway_namespace,
      environmentId: row.environment_id,
      sessionId: request.sessionId,
      ownerEpoch: request.ownerEpoch,
    }),
  };
}

export type NodeWorkerManagedWorkspaceRequest = {
  /** Required for device folders; managed paths already carry their gateway namespace. */
  gatewayNamespace?: string;
  workspaceDir: string;
  environmentId: string;
  sessionId: string;
  ownerEpoch: number;
  sessionKey: string;
};

export type NodeWorkerWorkspaceLaunchReference = {
  gatewayNamespace: string;
  environmentId: string;
  sessionId: string;
  ownerEpoch: number;
};

export type NodeWorkerWorkspaceSession = {
  gatewayNamespace: string;
  environmentHash: string;
  sessionHash: string;
  workspacesRoot: string;
  environmentRoot: string;
  sessionRoot: string;
};

export function hashNodeWorkerWorkspaceComponent(value: string, length: number): string {
  return createHash("sha256").update(value).digest("hex").slice(0, length);
}

export function nodeWorkerWorkspaceGenerationKey(params: {
  gatewayNamespace: string;
  environmentHash: string;
  sessionHash: string;
  generation: number;
}): string {
  return [
    params.gatewayNamespace,
    params.environmentHash,
    params.sessionHash,
    params.generation,
  ].join("/");
}

export function nodeWorkerWorkspaceLaunchGenerationKey(
  reference: NodeWorkerWorkspaceLaunchReference,
): string {
  return nodeWorkerWorkspaceGenerationKey({
    gatewayNamespace: reference.gatewayNamespace,
    environmentHash: hashNodeWorkerWorkspaceComponent(reference.environmentId, 16),
    sessionHash: hashNodeWorkerWorkspaceComponent(reference.sessionId, 32),
    generation: reference.ownerEpoch,
  });
}

export function nodeWorkerManagedWorkspacePath(
  root: string,
  placement: NodeWorkerWorkspaceLaunchReference,
): string {
  return path.join(
    root,
    placement.gatewayNamespace,
    "workspaces",
    hashNodeWorkerWorkspaceComponent(placement.environmentId, 16),
    hashNodeWorkerWorkspaceComponent(placement.sessionId, 32),
    String(placement.ownerEpoch),
  );
}

export function nodeWorkerWorkspaceSessionKey(
  environmentHash: string,
  sessionHash: string,
): string {
  return `${environmentHash}/${sessionHash}`;
}

export function parseNodeWorkerWorkspaceGeneration(name: string): number | undefined {
  const generation = Number(name);
  return Number.isSafeInteger(generation) && generation >= 0 && String(generation) === name
    ? generation
    : undefined;
}

export function parseNodeWorkerWorkspaceTransferGeneration(name: string): number | undefined {
  const staging = /^\.([0-9]+)\.workspace-transfer-.+$/u.exec(name)?.[1];
  const backup = /^([0-9]+)\.previous-.+$/u.exec(name)?.[1];
  const generation = staging ?? backup;
  return generation === undefined ? undefined : parseNodeWorkerWorkspaceGeneration(generation);
}

/** Proves an existing workspace was derived from its exact node-owned placement identity. */
export function resolveNodeManagedWorkspaceIdentity(
  root: string,
  request: NodeWorkerManagedWorkspaceRequest,
): { workspaceDir: string; homeDir: string; gatewayNamespace: string; generationKey: string } {
  const fail = () => {
    throw new Error("INVALID_REQUEST: node placement does not own the requested workspace");
  };
  if (
    typeof request.workspaceDir !== "string" ||
    !path.isAbsolute(request.workspaceDir) ||
    typeof request.environmentId !== "string" ||
    !request.environmentId ||
    typeof request.sessionId !== "string" ||
    !request.sessionId ||
    typeof request.sessionKey !== "string" ||
    !request.sessionKey ||
    !Number.isSafeInteger(request.ownerEpoch) ||
    request.ownerEpoch < 1
  ) {
    return fail();
  }

  let stats: fs.Stats;
  let workspaceDir: string;
  try {
    stats = fs.lstatSync(request.workspaceDir);
    workspaceDir = fs.realpathSync.native(request.workspaceDir);
  } catch {
    return fail();
  }
  const components = path.relative(root, workspaceDir).split(path.sep);
  const gatewayNamespace = components[0];
  if (!gatewayNamespace || !GATEWAY_NAMESPACE_PATTERN.test(gatewayNamespace)) {
    return fail();
  }
  const placement = { ...request, gatewayNamespace };
  const expected = nodeWorkerManagedWorkspacePath(root, placement);
  if (
    !stats.isDirectory() ||
    !isPathInside(root, workspaceDir) ||
    components.length !== 5 ||
    components[1] !== "workspaces" ||
    request.workspaceDir !== workspaceDir ||
    workspaceDir !== expected
  ) {
    return fail();
  }
  return {
    workspaceDir,
    // Workspace commands already use the session root as their retained HOME.
    homeDir: path.dirname(workspaceDir),
    gatewayNamespace,
    generationKey: nodeWorkerWorkspaceLaunchGenerationKey(placement),
  };
}

export function ensureNodeWorkerWorkspaceSessionRoot(
  root: string,
  gatewayNamespace: string,
  environmentId: string,
  sessionId: string,
) {
  if (!GATEWAY_NAMESPACE_PATTERN.test(gatewayNamespace)) {
    throw new Error("INVALID_REQUEST: invalid node workspace gateway namespace");
  }
  const gatewayRoot = ensureContainedDirectory(root, gatewayNamespace);
  const workspacesRoot = ensureContainedDirectory(gatewayRoot, "workspaces");
  const environmentRoot = ensureContainedDirectory(
    workspacesRoot,
    hashNodeWorkerWorkspaceComponent(environmentId, 16),
  );
  return ensureContainedDirectory(environmentRoot, hashNodeWorkerWorkspaceComponent(sessionId, 32));
}

export function ensureContainedDirectory(parent: string, name: string): string {
  const candidate = path.join(parent, name);
  fs.mkdirSync(candidate, { recursive: true, mode: 0o700 });
  const stats = fs.lstatSync(candidate);
  const resolved = fs.realpathSync.native(candidate);
  if (!stats.isDirectory() || !isPathInside(parent, resolved)) {
    throw new Error("INVALID_REQUEST: node worker workspace path escaped its owner root");
  }
  tightenPrivateDirRootSync(resolved, 0o700);
  return resolved;
}

function resolveArgumentPath(workspaceDir: string, arg: string): string | undefined {
  if (path.isAbsolute(arg)) {
    return arg;
  }
  if (arg.startsWith(".") || arg.includes("/") || (path.sep === "\\" && arg.includes("\\"))) {
    return path.resolve(workspaceDir, arg);
  }
  return undefined;
}

export function assertWorkspaceArgv(workspaceDir: string, argv: readonly string[]): void {
  // This private transport owns cwd and direct path operands, separate from system.run policy.
  const { sourceIndices } = resolveRuntimeScriptPosition(argv);
  const shellSourceIndex = POSIX_SHELLS_WITH_PLUS_OPTIONS.has(
    normalizeExecutableToken(argv[0] ?? ""),
  )
    ? resolveInlineCommandMatch(argv, POSIX_INLINE_COMMAND_FLAGS, { allowCombinedC: true })
        .valueTokenIndex
    : null;
  for (const [index, arg] of argv.entries()) {
    // Inline source can contain slashes without representing a host path.
    if (sourceIndices.includes(index) || index === shellSourceIndex) {
      continue;
    }
    const candidate = resolveArgumentPath(workspaceDir, arg);
    if (!candidate) {
      continue;
    }
    let resolved = candidate;
    try {
      resolved = fs.realpathSync.native(candidate);
    } catch (error) {
      if (extractErrorCode(error) !== "ENOENT") {
        throw error;
      }
    }
    if (resolved !== workspaceDir && !isPathInside(workspaceDir, resolved)) {
      throw new Error("INVALID_REQUEST: workspace command argv resolves outside its workspace");
    }
  }
}

export async function removeNodeWorkerWorkspaceEntry(
  root: string,
  target: string,
  kind: "directory" | "file",
  canDelete: () => boolean = () => true,
  prepareDelete?: () => Promise<void>,
): Promise<boolean> {
  try {
    const [stats, parent, resolved] = await Promise.all([
      fs.promises.lstat(target),
      fs.promises.realpath(path.dirname(target)),
      fs.promises.realpath(target),
    ]);
    if (
      !(kind === "directory" ? stats.isDirectory() : stats.isFile()) ||
      path.dirname(resolved) !== parent ||
      !isPathInside(root, resolved)
    ) {
      return false;
    }
    await prepareDelete?.();
    if (!canDelete()) {
      return false;
    }
    await fs.promises.rm(target, { recursive: kind === "directory", force: true });
    return true;
  } catch (error) {
    if (hasNodeErrorCode(error, "ENOENT")) {
      return false;
    }
    throw error;
  }
}

export type NodeWorkerWorkspaceRetainSnapshot = ReturnType<
  typeof buildNodeWorkerWorkspaceRetainSnapshot
>;

export function buildNodeWorkerWorkspaceRetainSnapshot(input: NodeWorkerWorkspaceRetainInput) {
  const retainedGenerations = new Set<string>();
  const manifestsBySession = new Map<string, Set<string> | null>();
  for (const entry of input.retain) {
    const environmentHash = hashNodeWorkerWorkspaceComponent(entry.environmentId, 16);
    const sessionHash = hashNodeWorkerWorkspaceComponent(entry.sessionId, 32);
    retainedGenerations.add(
      nodeWorkerWorkspaceGenerationKey({
        gatewayNamespace: input.gatewayNamespace,
        environmentHash,
        sessionHash,
        generation: entry.generation,
      }),
    );
    const sessionKey = nodeWorkerWorkspaceSessionKey(environmentHash, sessionHash);
    const current = manifestsBySession.get(sessionKey);
    if (current === null || entry.manifestRefs === null) {
      manifestsBySession.set(sessionKey, null);
      continue;
    }
    const refs = current ?? new Set<string>();
    for (const manifestRef of entry.manifestRefs) {
      refs.add(manifestRef);
    }
    manifestsBySession.set(sessionKey, refs);
  }
  return {
    controllerId: input.controllerId,
    sequence: input.sequence,
    signature: JSON.stringify(input.retain),
    retainedGenerations,
    manifestsBySession,
  };
}

export type NodeWorkerWorkspaceAcquisition = OpenClawPluginNodeWorkspaceLease & {
  assertCurrent?: () => void;
};
