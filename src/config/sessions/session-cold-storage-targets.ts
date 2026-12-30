import { resolve } from "node:path";
import {
  isAgentDatabaseRegistryChangedError,
  prepareOpenClawAgentDatabaseRegistrySnapshotRead,
} from "../../state/openclaw-agent-db-registry-listing.js";
import { captureOpenClawStateReadWorkerContext } from "../../state/openclaw-state-worker-context.js";
import type { OpenClawConfig } from "../types.js";
import { resolveUnsuffixedSqliteTargetFromSessionStorePath } from "./session-sqlite-target-paths.js";
import type { SessionStoreTargetInventoryResult } from "./session-store-target-inventory.js";
import { captureSessionStoreTargetInventory } from "./session-store-target-routing.js";
import {
  prepareSessionStoreCandidatesInWorker,
  withSessionHistoryWorkerReadCandidates,
} from "./session-transcript-worker-resources.js";
import { listConfiguredSessionStoreAgentIds } from "./targets.js";

export async function withSessionColdStorageInventory<T>(
  config: OpenClawConfig,
  kind: "status" | "maintenance",
  operation: (
    inventory: Extract<SessionStoreTargetInventoryResult, { kind: "session-target-inventory" }>,
    env: NodeJS.ProcessEnv,
    assertCurrent: () => void,
  ) => T | Promise<T>,
  assertCallerCurrent?: () => void,
) {
  const capture = (agentIds: readonly string[]) =>
    captureSessionStoreTargetInventory(config, agentIds, process.env, "configured");
  let captured = capture(listConfiguredSessionStoreAgentIds(config));
  const { env } = captured;
  const context = captureOpenClawStateReadWorkerContext({ env });
  const registryRead = prepareOpenClawAgentDatabaseRegistrySnapshotRead({ env });
  const assertCurrent = () => {
    assertCallerCurrent?.();
    context.maintenanceScope?.assertAdmission();
    context.admission.assertCurrent();
  };
  assertCurrent();
  // SAFETY: the inventory request always returns its captured selection with qualified candidates.
  let prepared = (await prepareSessionStoreCandidatesInWorker({ inventory: true, ...captured }))
    .inventory!;
  if (kind === "maintenance") {
    // First use creates an absent agent database; a captured absence would refuse that file, so
    // maintenance leaves such an agent to the next pass. Only an agent-owned locator is decided
    // here: shared and custom stores can own a persisted suffixed database instead.
    const absent = new Set(
      prepared.candidates.flatMap((candidate) =>
        candidate.identity && !candidate.identity.key.startsWith("file:")
          ? [resolve(candidate.path)]
          : [],
      ),
    );
    const present = captured.agentIds.filter((agentId) => {
      const target = resolveUnsuffixedSqliteTargetFromSessionStorePath(
        captured.paths.get(agentId)!.configured,
      );
      return !(target.agentId && absent.has(target.path));
    });
    if (present.length < captured.agentIds.length) {
      captured = capture(present);
      // SAFETY: the inventory request always returns its captured selection with qualified candidates.
      prepared = (await prepareSessionStoreCandidatesInWorker({ inventory: true, ...captured }))
        .inventory!;
    }
  }
  assertCurrent();
  registryRead.assertCurrent();
  const { candidates } = prepared;
  const result = await withSessionHistoryWorkerReadCandidates(candidates, async (discovery) => {
    const assertDiscoveryCurrent = () => {
      assertCurrent();
      registryRead.assertCurrent();
      discovery.assertCurrent();
    };
    const registry = await registryRead.read();
    assertDiscoveryCurrent();
    const inventory = await discovery.readTargetInventory({
      ...prepared,
      registeredDatabases:
        registry.result.status === "available"
          ? registry.result.entries
          : { status: "unavailable" },
    });
    assertDiscoveryCurrent();
    if (inventory.kind === "session-target-registry-required") {
      throw new Error(
        kind === "status"
          ? "Cold storage inventory did not receive its registry snapshot"
          : "Cold maintenance did not receive its registry snapshot",
      );
    }
    return operation(inventory, env, assertDiscoveryCurrent);
  });
  try {
    await prepareSessionStoreCandidatesInWorker({
      validate: {
        candidates,
        sources: candidates.flatMap(({ path, identity }) => (identity ? [{ path, identity }] : [])),
      },
    });
  } catch (error) {
    throw new Error(
      kind === "status"
        ? "Session store changed while reading cold storage status. Retry the request."
        : "Session store changed during cold maintenance",
      { cause: error },
    );
  }
  assertCurrent();
  registryRead.assertCurrent();
  return { result, assertCurrent };
}

async function prepareSessionColdStorageTargetsOnce(
  config: OpenClawConfig,
  assertCallerCurrent?: () => void,
) {
  const { result: stores, assertCurrent } = await withSessionColdStorageInventory(
    config,
    "maintenance",
    (inventory, env) =>
      inventory.agents.flatMap(({ result, reads }) =>
        result.available
          ? result.targets.flatMap((target, index) => {
              const read = reads[index]!;
              // First use creates an absent database; its path identity would refuse that file.
              if (!read.readIdentity.key.startsWith("file:")) {
                return [];
              }
              return [
                {
                  databaseOptions: {
                    ...read.database,
                    // Archive paths and restore cooldowns retain the configured SQLite locator.
                    path: read.target.storePath,
                    env,
                  },
                  ownerStorePath: target.storePath,
                  readIdentity: read.readIdentity,
                  readCustody: read.readCustody,
                },
              ];
            })
          : [],
      ),
    assertCallerCurrent,
  );
  return { stores, assertCurrent };
}

export async function prepareSessionColdStorageTargets(
  ...args: Parameters<typeof prepareSessionColdStorageTargetsOnce>
) {
  const [, assertCallerCurrent] = args;
  for (let attempt = 1; ; attempt++) {
    try {
      return await prepareSessionColdStorageTargetsOnce(...args);
    } catch (error) {
      if (!isAgentDatabaseRegistryChangedError(error)) {
        throw error;
      }
      assertCallerCurrent?.();
      if (attempt === 2) {
        throw new Error(
          "Cold maintenance deferred after two agent database registry changes during target discovery",
          { cause: error },
        );
      }
    }
  }
}
