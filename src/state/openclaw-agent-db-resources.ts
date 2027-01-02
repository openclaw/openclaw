import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { threadId } from "node:worker_threads";
import { normalizeAgentId } from "@openclaw/normalization-core/agent-id";
import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import {
  matchesAgentDatabaseReadCandidatePath,
  registerAgentDatabaseReaderCloser,
} from "../infra/agent-database-readers.js";
import { isPathInside } from "../infra/path-guards.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getGatewayShutdownCleanupSignal } from "../process/gateway-work-admission.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { reserveAgentCreationClaimAdmission } from "./agent-creation-claim.js";
import { AgentDatabaseExecutionAdmissionClosedError } from "./agent-database-admission-error.js";
import { captureAgentDeletionResourceOwner } from "./agent-deletion-cleanup.js";
import type { OpenClawAgentDatabaseOptions } from "./openclaw-agent-db-contract.js";
import type { AgentDatabaseExecutionFileIdentity } from "./openclaw-agent-execution-identity.types.js";
import { getOpenClawDatabaseMaintenanceScope } from "./openclaw-state-db-async-lifecycle.js";

export type OpenClawAgentDatabaseAsyncResource = {
  agentId: string;
  path: string;
  revoke: () => void;
  close: () => Promise<void>;
  retireBeforeIdleWriter?: true;
  retireAfterResources?: true;
};
export type OpenClawAgentDatabaseReadCandidateResource = Omit<
  OpenClawAgentDatabaseAsyncResource,
  "agentId"
> & { scope?: "sibling-family" };
type AgentDatabaseResource = (
  | (OpenClawAgentDatabaseAsyncResource & { ownership: "known"; closeSync?: () => void })
  | (OpenClawAgentDatabaseReadCandidateResource & {
      ownership: "unresolved";
      agentId?: never;
    })
) & { cleanupOwner?: object };
export type AgentDatabaseCloseSelection = {
  path?: string;
  rootPath?: string;
  agentId?: string;
};

const resources = resolveGlobalSingleton<{
  active: Set<AgentDatabaseResource>;
  closing: Map<AgentDatabaseResource, Promise<void> | undefined>;
  selections: Map<AgentDatabaseCloseSelection, Promise<unknown> | undefined>;
  shutdowns?: WeakMap<AbortSignal, Map<string, PendingCheckpoint>>;
  onRelease?: (resource: AgentDatabaseResource) => void;
}>(Symbol.for("openclaw.agentDatabaseAsyncResources"), () => ({
  active: new Set<AgentDatabaseResource>(),
  closing: new Map<AgentDatabaseResource, Promise<void> | undefined>(),
  selections: new Map<AgentDatabaseCloseSelection, Promise<unknown> | undefined>(),
}));

export function hasOpenClawAgentDatabaseAsyncResources(
  selection?: AgentDatabaseCloseSelection,
  options?: { beforeIdleWriter: true },
): boolean {
  return selection
    ? [...resources.active, ...resources.closing.keys()].some(
        (resource) =>
          (!options?.beforeIdleWriter || resource.retireBeforeIdleWriter) &&
          matchesAgentDatabaseClose(selection, resource),
      )
    : resources.active.size > 0 || resources.closing.size > 0;
}

export function registerAgentDatabaseResourceReleaseHandler(
  onRelease: (resource: AgentDatabaseResource) => void,
): void {
  resources.onRelease = onRelease;
}

export function isAgentDatabaseClosing(
  target: Pick<OpenClawAgentDatabaseAsyncResource, "agentId" | "path">,
): boolean {
  const owned = { agentId: normalizeAgentId(target.agentId), path: path.resolve(target.path) };
  return [...resources.selections.keys()].some((selection) =>
    matchesAgentDatabaseClose(selection, owned),
  );
}

export function listClosingAgentDatabaseTargets(): {
  hasGlobalFence: boolean;
  agentIds: ReadonlySet<string>;
  paths: ReadonlySet<string>;
  pathOnlyPaths: ReadonlySet<string>;
  rootPaths: ReadonlySet<string>;
} {
  let hasGlobalFence = false;
  const agentIds = new Set<string>();
  const paths = new Set<string>();
  const pathOnlyPaths = new Set<string>();
  const rootPaths = new Set<string>();
  for (const selection of resources.selections.keys()) {
    if (
      selection.agentId === undefined &&
      selection.path === undefined &&
      selection.rootPath === undefined
    ) {
      hasGlobalFence = true;
      continue;
    }
    if (selection.agentId !== undefined) {
      agentIds.add(normalizeAgentId(selection.agentId));
    }
    if (selection.path !== undefined) {
      const resolvedPath = path.resolve(selection.path);
      paths.add(resolvedPath);
      if (selection.agentId === undefined) {
        pathOnlyPaths.add(resolvedPath);
      }
    }
    if (selection.rootPath !== undefined) {
      rootPaths.add(path.resolve(selection.rootPath));
    }
  }
  return { hasGlobalFence, agentIds, paths, pathOnlyPaths, rootPaths };
}

export { matchesAgentDatabaseReadCandidatePath };

registerAgentDatabaseReaderCloser(async (candidates, retainedPaths) => {
  const results = await Promise.allSettled(
    [...new Set([...resources.active, ...resources.closing.keys()])]
      .filter(
        (resource) =>
          !retainedPaths?.has(path.resolve(resource.path)) &&
          candidates.some((candidate) =>
            matchesAgentDatabaseReadCandidatePath(candidate, resource.path),
          ),
      )
      .map((resource) => closeAgentDatabaseResource(resource)),
  );
  const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
  if (errors.length > 0) {
    throw new AggregateError(errors, "Agent database resource cleanup failed");
  }
});

function tryRealpath(pathname: string): string {
  const resolved = path.resolve(pathname);
  try {
    return fs.realpathSync(resolved);
  } catch {
    const parent = path.dirname(resolved);
    if (parent !== resolved) {
      try {
        return path.join(fs.realpathSync(parent), path.basename(resolved));
      } catch {
        return resolved;
      }
    }
    return resolved;
  }
}

function sameAgentDbPath(a: string, b: string): boolean {
  return a === b || tryRealpath(a) === tryRealpath(b);
}

function isInsideAgentDbRoot(rootPath: string, targetPath: string): boolean {
  return (
    isPathInside(rootPath, targetPath) ||
    isPathInside(tryRealpath(rootPath), tryRealpath(targetPath))
  );
}

export function matchesAgentDatabaseClose(
  selection: AgentDatabaseCloseSelection,
  resource:
    | { agentId: string; path: string; ownership?: "known" }
    | (Pick<OpenClawAgentDatabaseReadCandidateResource, "path" | "scope"> & {
        agentId?: never;
        ownership: "unresolved";
      }),
): boolean {
  return (
    (selection.path === undefined ||
      sameAgentDbPath(selection.path, resource.path) ||
      (resource.ownership === "unresolved" &&
        matchesAgentDatabaseReadCandidatePath(resource, selection.path))) &&
    (selection.rootPath === undefined ||
      isInsideAgentDbRoot(selection.rootPath, resource.path) ||
      (resource.ownership === "unresolved" &&
        matchesAgentDatabaseReadCandidatePath(resource, selection.rootPath))) &&
    (selection.agentId === undefined ||
      resource.ownership === "unresolved" ||
      selection.agentId === resource.agentId)
  );
}

export function registerOpenClawAgentDatabaseAsyncResource(
  resource: OpenClawAgentDatabaseAsyncResource,
  creationOptions?: OpenClawAgentDatabaseOptions,
): () => void {
  return registerAgentDatabaseResource(
    { ...resource, ownership: "known", agentId: normalizeAgentId(resource.agentId) },
    creationOptions,
  );
}

export function registerOpenClawAgentDatabaseSyncResource(
  resource: Omit<OpenClawAgentDatabaseAsyncResource, "close"> & { close: () => void },
): () => void {
  return registerAgentDatabaseResource({
    ...resource,
    ownership: "known",
    agentId: normalizeAgentId(resource.agentId),
    close: async () => resource.close(),
    closeSync: resource.close,
  });
}

export function registerOpenClawAgentDatabaseReadCandidateResource(
  resource: OpenClawAgentDatabaseReadCandidateResource,
): () => void {
  return registerAgentDatabaseResource({ ...resource, ownership: "unresolved" });
}

function registerAgentDatabaseResource(
  resource: AgentDatabaseResource,
  creationOptions?: OpenClawAgentDatabaseOptions,
): () => void {
  const owned: AgentDatabaseResource = {
    ...resource,
    path: path.resolve(resource.path),
  };
  owned.cleanupOwner = captureAgentDeletionResourceOwner((target) =>
    matchesAgentDatabaseClose(target, owned),
  );
  assertAgentDatabaseResourceAdmission(owned);
  const releaseCreation =
    creationOptions && owned.ownership === "known"
      ? reserveAgentCreationClaimAdmission(owned, creationOptions, () =>
          closeAgentDatabaseResource(owned),
        )
      : undefined;
  const unregister = () => {
    resources.active.delete(owned);
    releaseCreation?.();
    resources.onRelease?.(owned);
  };
  getOpenClawDatabaseMaintenanceScope()?.own(unregister, "agent-resources", () =>
    closeAgentDatabaseResource(owned),
  );
  resources.active.add(owned);
  return unregister;
}

export function assertAgentDatabaseResourceAdmission(
  owned: Parameters<typeof matchesAgentDatabaseClose>[1],
): void {
  if (
    [...resources.selections.keys()].some((selection) =>
      matchesAgentDatabaseClose(selection, owned),
    ) ||
    [...resources.closing.keys()].some(
      (closing) =>
        (closing.path === owned.path ||
          (closing.ownership === "unresolved" &&
            matchesAgentDatabaseReadCandidatePath(closing, owned.path)) ||
          (owned.ownership === "unresolved" &&
            matchesAgentDatabaseReadCandidatePath(owned, closing.path))) &&
        (closing.ownership === "unresolved" ||
          owned.ownership === "unresolved" ||
          closing.agentId === owned.agentId),
    )
  ) {
    throw new AgentDatabaseExecutionAdmissionClosedError(
      `Agent database resources are closing: ${owned.path}`,
    );
  }
}

function closeAgentDatabaseResource(
  resource: AgentDatabaseResource,
  onCloseError?: (pathname: string, error: unknown) => void,
): Promise<void> {
  if (resource.ownership === "known" && resource.closeSync) {
    resources.closing.set(resource, undefined);
    try {
      resource.revoke();
      resource.closeSync();
      resources.active.delete(resource);
      resources.closing.delete(resource);
      resources.onRelease?.(resource);
      return Promise.resolve();
    } catch (error) {
      if (onCloseError) {
        onCloseError(resource.path, error);
      }
      const failed = Promise.reject<void>(toErrorObject(error, "Agent database cleanup failed"));
      void failed.catch(() => {});
      return failed;
    }
  }
  let operation = resources.closing.get(resource);
  if (!operation) {
    operation = Promise.resolve().then(() => resource.close());
    resources.closing.set(resource, operation);
    void operation
      .then(
        () => {
          resources.active.delete(resource);
          resources.closing.delete(resource);
          resources.onRelease?.(resource);
        },
        () => {
          resources.closing.set(resource, undefined);
        },
      )
      .catch(() => {});
  }
  if (onCloseError) {
    void operation.catch((error: unknown) => onCloseError(resource.path, error)).catch(() => {});
  }
  resource.revoke();
  return operation;
}

export function revokeAgentDatabaseResources(
  selection: AgentDatabaseCloseSelection,
  onCloseError?: (pathname: string, error: unknown) => void,
): Promise<void>[] {
  discardAgentShutdownCheckpoint(selection);
  const closing = new Set([...resources.active, ...resources.closing.keys()]);
  const pending: Promise<void>[] = [];
  for (const resource of closing) {
    if (!matchesAgentDatabaseClose(selection, resource)) {
      continue;
    }
    pending.push(closeAgentDatabaseResource(resource, onCloseError));
  }
  return pending;
}

type PendingCheckpoint = {
  agentId: string;
  path: string;
  aliases: readonly string[];
  finish?: () => Promise<void>;
};

export function discardAgentShutdownCheckpoint(selection: AgentDatabaseCloseSelection) {
  const pending = resources.shutdowns?.get(getGatewayShutdownCleanupSignal());
  if (!pending) {
    return;
  }
  for (const entry of pending.values()) {
    if (
      entry.aliases.some((alias) =>
        matchesAgentDatabaseClose(selection, { agentId: entry.agentId, path: alias }),
      )
    ) {
      pending.delete(entry.path);
    }
  }
}

export function trackAgentShutdownCheckpoint(
  agentId: string,
  pathname: string,
  aliases: readonly string[],
  finish: (identity: AgentDatabaseExecutionFileIdentity) => Promise<void>,
) {
  const shutdown = getGatewayShutdownCleanupSignal();
  if (!shutdown.aborted) {
    return undefined;
  }
  resources.shutdowns ??= new WeakMap();
  const pending = resources.shutdowns.get(shutdown) ?? new Map<string, PendingCheckpoint>();
  resources.shutdowns.set(shutdown, pending);
  const entry: PendingCheckpoint = { agentId, path: pathname, aliases };
  pending.set(pathname, entry);
  return (identity?: AgentDatabaseExecutionFileIdentity) => {
    if (identity) {
      entry.finish = finish.bind(undefined, identity);
    } else if (pending.get(pathname) === entry) {
      pending.delete(pathname);
    }
  };
}

export async function finishAgentShutdownCheckpoints(
  selection: AgentDatabaseCloseSelection,
): Promise<void> {
  const pending = resources.shutdowns?.get(getGatewayShutdownCleanupSignal());
  if (!pending) {
    return;
  }
  const results = await Promise.allSettled(
    [...pending.values()]
      .filter((entry) => matchesAgentDatabaseClose(selection, entry))
      .map(async (entry) => {
        pending.delete(entry.path);
        await entry.finish?.();
      }),
  );
  const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
  if (errors.length) {
    throw new AggregateError(errors, "Agent database final checkpoint failed");
  }
}

export function closeDrainedAgentCheckpointWorker(
  agentId: string,
  pathname: string,
  close: () => Promise<void>,
): Promise<void> {
  return closeAgentDatabaseResource({
    agentId,
    path: pathname,
    ownership: "known",
    retireAfterResources: true,
    revoke() {},
    close,
  });
}

export async function drainAgentDatabaseResources<T>(
  selection: AgentDatabaseCloseSelection,
  closeNative: () => Promise<T>,
  cleanupOwner?: object,
): Promise<T> {
  return withAgentDatabaseCloseFence(selection, async () => {
    const startedAt = performance.now();
    const selected = [...new Set([...resources.active, ...resources.closing.keys()])].filter(
      (resource) =>
        matchesAgentDatabaseClose(selection, resource) &&
        (!cleanupOwner || resource.cleanupOwner === cleanupOwner),
    );
    const nativeOwners = selected.filter((resource) => resource.retireAfterResources);
    for (const resource of nativeOwners) {
      if (!resources.closing.has(resource)) {
        resources.closing.set(resource, undefined);
      }
      resource.revoke();
    }
    const results = await Promise.allSettled(
      selected
        .filter((resource) => !resource.retireAfterResources)
        .map((resource) => closeAgentDatabaseResource(resource)),
    );
    const resourcesDoneAt = performance.now();
    const errors = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (errors.length > 0) {
      throw new AggregateError(errors, "Agent database resource drainage failed");
    }
    const nativeResults = await Promise.allSettled(
      nativeOwners.map((resource) => closeAgentDatabaseResource(resource)),
    );
    const workersDoneAt = performance.now();
    const nativeErrors = nativeResults.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (nativeErrors.length > 0) {
      throw new AggregateError(nativeErrors, "Agent database native retirement failed");
    }
    const result = await closeNative();
    const totalMs = performance.now() - startedAt;
    if (totalMs >= 500 && selection.path) {
      const db = createHash("sha256").update(selection.path).digest("hex").slice(0, 16);
      const phases = {
        totalMs: Math.round(totalMs),
        resourceJoinMs: Math.round(resourcesDoneAt - startedAt),
        workerJoinMs: Math.round(workersDoneAt - resourcesDoneAt),
        nativeOwnerMs: Math.round(totalMs - (workersDoneAt - startedAt)),
      };
      createSubsystemLogger("state/agent-db").info(
        `agent database close settled: agent=${selection.agentId ?? selected.find((resource) => resource.ownership === "known")?.agentId ?? "unknown"}; db=${db}; thread=${threadId}; close=${JSON.stringify(phases)}`,
      );
    }
    return result;
  });
}

export async function withAgentDatabaseCloseFence<T>(
  selection: AgentDatabaseCloseSelection,
  close: (resourcePaths: readonly string[]) => Promise<T>,
): Promise<T> {
  const ownedSelection = { ...selection };
  resources.selections.set(ownedSelection, undefined);
  try {
    const resourcePaths = [...new Set([...resources.active, ...resources.closing.keys()])]
      .filter((resource) => matchesAgentDatabaseClose(ownedSelection, resource))
      .map((resource) => resource.path);
    const operation = close(resourcePaths);
    resources.selections.set(ownedSelection, operation);
    return await operation;
  } finally {
    resources.selections.delete(ownedSelection);
  }
}
