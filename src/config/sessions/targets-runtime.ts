import type { OpenClawConfig } from "../types.openclaw.js";
import type { SessionStoreRegistryRead } from "./session-sqlite-target.js";
import { prepareSessionStoreTargetInventory } from "./session-store-target-inventory.js";
import { prepareSessionStoreTargetInventoryRead } from "./session-store-target-runtime.js";
import type { SessionStoreTarget } from "./targets-collision.js";
import { listConfiguredSessionStoreAgentIds } from "./targets-configured-agents.js";

export async function resolveAllAgentSessionStoreTargetsAsync(
  cfg: OpenClawConfig,
  options: {
    env?: NodeJS.ProcessEnv;
    registeredDatabases?: SessionStoreRegistryRead;
    excludeAgentIds?: ReadonlySet<string>;
    excludeDatabasePaths?: ReadonlySet<string>;
    assertCurrent?: () => void;
    requireComplete?: boolean;
  } = {},
): Promise<Readonly<SessionStoreTarget>[]> {
  const exclusions =
    options.excludeAgentIds?.size || options.excludeDatabasePaths?.size
      ? {
          agentIds: options.excludeAgentIds,
          databasePaths: options.excludeDatabasePaths,
        }
      : undefined;
  const request = prepareSessionStoreTargetInventory(
    cfg,
    listConfiguredSessionStoreAgentIds(cfg),
    options.env,
    "recovery",
    "write",
    exclusions,
    options.requireComplete,
  );
  return prepareSessionStoreTargetInventoryRead(
    request,
    undefined,
    options.registeredDatabases,
  ).withRead(
    async (inventory) =>
      inventory.agents.flatMap(({ result }) => (result.available ? result.targets : [])),
    options.assertCurrent,
  );
}

export async function listKnownSessionStoreAgentIdsAsync(
  cfg: OpenClawConfig,
  options: { env?: NodeJS.ProcessEnv } = {},
): Promise<string[]> {
  const request = prepareSessionStoreTargetInventory(
    cfg,
    listConfiguredSessionStoreAgentIds(cfg),
    options.env,
    "known-owners",
  );
  return prepareSessionStoreTargetInventoryRead(request).withRead(async (inventory) =>
    inventory.agents.map(({ agentId }) => agentId),
  );
}

export async function resolveExistingAgentSessionStoreTargetsAsync(
  cfg: OpenClawConfig,
  agentId: string,
  env?: NodeJS.ProcessEnv,
): Promise<readonly Readonly<SessionStoreTarget>[]> {
  const request = prepareSessionStoreTargetInventory(cfg, [agentId], env);
  return prepareSessionStoreTargetInventoryRead(request).withRead(async (inventory) => {
    const selected = inventory.agents[0];
    if (
      !selected ||
      (!selected.result.available && selected.result.reason === "database-missing")
    ) {
      return [];
    }
    if (!selected.result.available) {
      throw new Error(`Session store discovery failed (${selected.result.reason})`);
    }
    return selected.result.targets;
  });
}
