import path from "node:path";
import { isMainThread } from "node:worker_threads";
import { observeOwnedDirectory } from "../infra/owned-directory-observation.js";
import {
  resolveIdentityPathViaExistingAncestor,
  resolveIdentityPathViaExistingAncestorSync,
} from "../infra/path-existence.js";
import { isPathInside } from "../infra/path-guards.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { resolveGlobalMap } from "../shared/global-singleton.js";
import { getOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-maintenance-context.js";
import { resolveUserPath } from "../utils.js";

const agentIdsByDir = new Map<string, Set<string>>();
const preparedPaths = resolveGlobalMap<string, { key: string; close(): void }>(
  Symbol.for("openclaw.agentDirPreparedPaths"),
  (paths) => {
    for (const prepared of paths.values()) {
      prepared.close();
    }
    paths.clear();
  },
  "shared-state",
);

function forgetPreparedPaths(key: string) {
  for (const [pathname, prepared] of preparedPaths) {
    if (prepared.key === key) {
      preparedPaths.delete(pathname);
      prepared.close();
    }
  }
}

function registryPath(
  agentDir: string,
  env?: NodeJS.ProcessEnv,
  registering = false,
  preparedKey?: string,
): string {
  const pathname = path.resolve(resolveUserPath(agentDir, env));
  const maintenance = getOpenClawDatabaseMaintenanceScope()?.ownsSchemaMaintenance === true;
  const cached = maintenance ? undefined : preparedPaths.get(pathname);
  if (cached) {
    return cached.key;
  }
  const key = preparedKey ?? normalizeAgentDirRegistryPath(pathname, env);
  if (maintenance || !isMainThread || (!registering && !agentIdsByDir.has(key))) {
    return key;
  }
  const observations: Array<{ close(): void }> = [];
  const prepared = {
    key,
    close: () => observations.forEach((observation) => observation.close()),
  };
  preparedPaths.set(pathname, prepared);
  let observedThisTurn = false;
  for (let child = pathname; path.dirname(child) !== child; child = path.dirname(child)) {
    const basename = path.basename(child);
    observations.push(
      observeOwnedDirectory(path.dirname(child), (filename) => {
        if (!observedThisTurn && (filename === undefined || filename === basename)) {
          observedThisTurn = true;
          void resolveIdentityPathViaExistingAncestor(pathname)
            .then((resolved) => {
              if (preparedPaths.get(pathname) === prepared && resolved !== key) {
                preparedPaths.delete(pathname);
                prepared.close();
              }
            })
            .catch(() => {})
            .finally(() => {
              observedThisTurn = false;
            });
        }
      }),
    );
  }
  const capacity = Math.max(256, agentIdsByDir.size + 1);
  for (const [oldestPath, oldest] of preparedPaths) {
    if (preparedPaths.size <= capacity) {
      break;
    }
    preparedPaths.delete(oldestPath);
    oldest.close();
  }
  return key;
}

export function normalizeAgentDirRegistryPath(
  agentDir: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return resolveIdentityPathViaExistingAncestorSync(resolveUserPath(agentDir, env));
}

export function registerResolvedAgentDir(params: {
  agentId: string;
  agentDir: string;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const key = registryPath(params.agentDir, params.env, true);
  const agentIds = agentIdsByDir.get(key) ?? new Set<string>();
  const agentId = normalizeAgentId(params.agentId);
  if (agentIds.has(agentId)) {
    return false;
  }
  agentIds.add(agentId);
  agentIdsByDir.set(key, agentIds);
  return true;
}

export function unregisterResolvedAgentDir(params: {
  agentId: string;
  agentDir: string;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const key = normalizeAgentDirRegistryPath(params.agentDir, params.env);
  const agentIds = agentIdsByDir.get(key);
  if (!agentIds?.delete(normalizeAgentId(params.agentId))) {
    return false;
  }
  if (agentIds.size === 0) {
    agentIdsByDir.delete(key);
    forgetPreparedPaths(key);
  }
  return true;
}

export function resolveRegisteredAgentIdForDir(
  agentDir: string,
  env?: NodeJS.ProcessEnv,
): string | undefined {
  const agentIds = agentIdsByDir.get(registryPath(agentDir, env));
  return agentIds?.size === 1 ? agentIds.values().next().value : undefined;
}

export async function resolveRegisteredAgentIdForDirAsync(
  agentDir: string,
  env?: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const pathname = path.resolve(resolveUserPath(agentDir, env));
  const cached =
    getOpenClawDatabaseMaintenanceScope()?.ownsSchemaMaintenance === true
      ? undefined
      : preparedPaths.get(pathname);
  const key = cached?.key ?? (await resolveIdentityPathViaExistingAncestor(pathname));
  const agentIds = agentIdsByDir.get(registryPath(pathname, env, false, key));
  return agentIds?.size === 1 ? agentIds.values().next().value : undefined;
}

export function isPathOwnedByAnotherRegisteredAgent(params: {
  agentId: string;
  pathname: string;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const pathname = normalizeAgentDirRegistryPath(params.pathname, params.env);
  const agentId = normalizeAgentId(params.agentId);
  for (const [registeredDir, ownerIds] of agentIdsByDir) {
    if (
      [...ownerIds].some((ownerId) => ownerId !== agentId) &&
      (registeredDir === pathname ||
        isPathInside(registeredDir, pathname) ||
        isPathInside(pathname, registeredDir))
    ) {
      return true;
    }
  }
  return false;
}
