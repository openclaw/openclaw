import type { AgentDatabaseDeletionSnapshot } from "../../state/agent-deletion-journal.types.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import { createHeldFormerDatabaseMatcher } from "./held-former-database.js";
import { resolveUnsuffixedSqliteTargetFromSessionStorePath } from "./session-sqlite-target-paths.js";
import type { SessionStoreRegistryRead } from "./session-sqlite-target.js";
import {
  prepareSessionStoreTargetInventory,
  type SessionStoreRetention,
} from "./session-store-target-inventory.js";
import { captureSessionStoreTargetInventory } from "./session-store-target-routing.js";
import { prepareSessionStoreTargetInventoryRead } from "./session-store-target-runtime.js";
import { prepareSessionStoreCandidatesInWorker } from "./session-transcript-worker-resources.js";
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
    maintenance?: {
      snapshot: AgentDatabaseDeletionSnapshot | undefined;
      include: (target: SessionStoreTarget, retained?: SessionStoreRetention) => boolean;
    };
  } = {},
): Promise<Readonly<SessionStoreTarget>[]> {
  const exclusions =
    options.excludeAgentIds?.size || options.excludeDatabasePaths?.size
      ? {
          agentIds: options.excludeAgentIds,
          databasePaths: options.excludeDatabasePaths,
        }
      : undefined;
  const args = [
    cfg,
    listConfiguredSessionStoreAgentIds(cfg),
    options.env,
    "recovery",
    "write",
    exclusions,
  ] as const;
  let request;
  if (options.requireComplete) {
    const captured = captureSessionStoreTargetInventory(...args);
    const { inventory } = await prepareSessionStoreCandidatesInWorker({
      inventory: true,
      ...captured,
      requireComplete: true,
    });
    if (!inventory) {
      throw new Error("Session discovery worker did not return its prepared inventory");
    }
    request = { ...inventory, config: captured.config, env: captured.env };
  } else {
    request = prepareSessionStoreTargetInventory(...args);
  }
  const { maintenance } = options;
  return prepareSessionStoreTargetInventoryRead(
    maintenance && maintenance.snapshot?.retainedDeletions.status !== "empty"
      ? { ...request, maintenanceSnapshot: maintenance.snapshot ?? null }
      : request,
    undefined,
    options.registeredDatabases,
  ).withRead(async (inventory) => {
    const isHeldFormer = createHeldFormerDatabaseMatcher(
      cfg,
      options.env ?? process.env,
      options.registeredDatabases,
    );
    return inventory.agents.flatMap(({ result, retained }) => {
      if (!result.available) {
        return [];
      }
      const targets = result.targets.filter(
        (target) =>
          !isHeldFormer(resolveUnsuffixedSqliteTargetFromSessionStorePath(target.storePath).path),
      );
      return maintenance
        ? targets.filter((target) => maintenance.include(target, retained))
        : targets;
    });
  }, options.assertCurrent);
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
