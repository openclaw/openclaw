import path from "node:path";
import { listAgentEntriesWithSource, listAgentIds } from "../agents/agent-roster.js";
import { resolveCommandSecretRefsViaGateway } from "../cli/command-secret-gateway.js";
import { getMemoryEmbeddingCommandSecretTargetIds } from "../cli/command-secret-targets.js";
import { runWithLocalStateOwner } from "../cli/local-state-owner.js";
import { createConfigIO } from "../config/io.js";
import { resolveConfiguredAgentDatabaseTargets } from "../config/sessions/targets.js";
import { getScopedDatabaseEngineSelection } from "../infra/database-engine/context.js";
import { runDatabasePortTask } from "../infra/database-engine/port-command.worker.js";
import type { PostgresPlannerStatistics } from "../infra/database-engine/postgres-planner-statistics.js";
import { readMemorySearchManagerStatus } from "../memory-host-sdk/host/types.js";
import { getActiveMemorySearchManagerCore } from "../plugins/memory-runtime.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { discoverConfigSecretTargetsByIds } from "../secrets/target-registry.js";
import {
  createAgentDatabaseOwnerLookup,
  listDefaultAgentDatabasePaths,
} from "../state/agent-database-path-discovery.js";
import { inspectOpenClawRegisteredAgentDatabases } from "../state/openclaw-agent-db-registry-listing.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { isReservedSystemAgentId } from "../system-agent/agent-id.js";
import { runTasksWithConcurrency } from "../utils/run-with-concurrency.js";
import { resolveMemoryRebuildConcurrency } from "./doctor-database-port-memory-concurrency.js";

type MemoryRebuildTarget = { agentId: string; path: string };
export type MemoryRebuildResult = MemoryRebuildTarget & {
  status: "rebuilt" | "disabled" | "failed";
  retained?: true;
  ownershipUnresolved?: true;
  elapsedMs?: number;
  files?: number;
  chunks?: number;
  warning?: string;
  plannerStatistics?: PostgresPlannerStatistics;
};

function failed(target: MemoryRebuildTarget, reason: string): MemoryRebuildResult {
  return {
    ...target,
    status: "failed",
    warning: `${reason} Run: openclaw memory index --agent ${target.agentId}`,
  };
}

export async function rebuildPortedAgentMemory(params: {
  stateDir: string;
  stores: readonly string[];
}): Promise<MemoryRebuildResult[]> {
  const ported = new Set(params.stores.map((file) => path.resolve(file)));
  let targets: MemoryRebuildTarget[] = [];
  try {
    targets = (await listDefaultAgentDatabasePaths(params.stateDir)).filter((target) =>
      ported.has(target.path),
    );
    return await runWithLocalStateOwner({
      method: "memory.cli",
      params: {},
      target: "ported memory stores",
      databaseEngine: "configured",
      onForeignOwner: "refuse",
      runLocal: async ({ env, assertCurrent }) => {
        const config = await createConfigIO({
          env,
          configPath: env.OPENCLAW_CONFIG_PATH,
          observe: false,
          pluginValidation: "skip",
        }).loadConfigAsync({ assertCurrent });
        const registered = await inspectOpenClawRegisteredAgentDatabases({ env });
        const claims = [
          ...registered,
          ...resolveConfiguredAgentDatabaseTargets(config, {
            env,
            registeredDatabases: registered,
          }),
        ];
        const ownerForPath = createAgentDatabaseOwnerLookup(claims);
        const known = new Map<string, MemoryRebuildTarget>();
        for (const target of [...targets, ...claims]) {
          const file = path.resolve(target.path);
          if (!ported.has(file) || known.has(file)) {
            continue;
          }
          known.set(file, { agentId: target.agentId, path: file });
        }
        targets = [...known.values()];
        const configured = new Set(listAgentIds(config));
        const agents = listAgentEntriesWithSource(config);
        const targetIds = getMemoryEmbeddingCommandSecretTargetIds(config);
        const secretTargets = discoverConfigSecretTargetsByIds(config, targetIds);
        const rebuild = async (candidate: MemoryRebuildTarget): Promise<MemoryRebuildResult> => {
          let target: MemoryRebuildTarget;
          try {
            const agentId = ownerForPath(candidate.path) ?? candidate.agentId;
            if (agentId !== candidate.agentId && isReservedSystemAgentId(candidate.agentId)) {
              throw new Error("Cannot replace a reserved system database owner");
            }
            target = { agentId, path: candidate.path };
          } catch {
            return {
              ...candidate,
              ownershipUnresolved: true,
              status: "failed",
              warning:
                "Cannot verify memory store ownership. Check database registrations and configured agent paths before rebuilding.",
            };
          }
          if (
            !configured.has(target.agentId) ||
            path.resolve(target.path) !==
              resolveOpenClawAgentSqlitePath({
                agentId: target.agentId,
                env,
              })
          ) {
            // An agent-only retry would target the active store, not this historical file.
            return {
              ...target,
              status: "failed",
              retained: true,
              warning:
                "Retained store was not indexed. Verify its original agent configuration before rebuilding.",
            };
          }
          const started = performance.now();
          try {
            const source = agents.find(
              ({ entry }) => normalizeAgentId(entry.id) === target.agentId,
            )?.source;
            const allowedPaths = new Set(
              secretTargets
                .filter(({ pathSegments: [root, kind, key] }) =>
                  root !== "agents" || (kind !== "entries" && kind !== "list")
                    ? true
                    : source?.kind === kind &&
                      key === (source.kind === "entries" ? source.key : source.index),
                )
                .map(({ path: secretPath }) => secretPath),
            );
            const { resolvedConfig } = await resolveCommandSecretRefsViaGateway({
              config,
              commandName: "memory index",
              targetIds,
              allowedPaths,
              agentId: target.agentId,
              mode: "enforce_resolved",
            });
            assertCurrent();
            const { manager, error } = await getActiveMemorySearchManagerCore({
              cfg: resolvedConfig,
              agentId: target.agentId,
              purpose: "cli",
              inspectSources: true,
            });
            if (!manager) {
              return error?.trim()
                ? failed(target, "The selected memory plugin is unavailable.")
                : { ...target, status: "disabled" };
            }
            let outcome: MemoryRebuildResult;
            try {
              if (!manager.sync) {
                outcome = failed(target, "The selected memory plugin does not support indexing.");
              } else {
                assertCurrent();
                await manager.sync({ reason: "cli", force: true });
                const status = await readMemorySearchManagerStatus(manager);
                outcome =
                  status.lastSyncError || status.dirty
                    ? failed(target, "The memory index rebuild did not complete.")
                    : {
                        ...target,
                        status: "rebuilt",
                        elapsedMs: Math.round(performance.now() - started),
                        files: status.files,
                        chunks: status.chunks,
                      };
              }
            } finally {
              await manager.close?.();
            }
            if (getScopedDatabaseEngineSelection()?.effectiveEngines.agent === "postgres") {
              try {
                outcome.plannerStatistics = await runDatabasePortTask(
                  { operation: "analyze", sourcePath: target.path, config },
                  { assertCurrent },
                );
              } catch {
                outcome.plannerStatistics = {
                  status: "warning",
                  warning:
                    "Post-port memory planner statistics could not be refreshed; autovacuum can refresh them later.",
                };
              }
            }
            return outcome;
          } catch {
            return failed(target, "Memory rebuild failed after the database port completed.");
          }
        };
        const { results } = await runTasksWithConcurrency({
          tasks: targets.map((target) => () => rebuild(target)),
          limit: resolveMemoryRebuildConcurrency(),
        });
        return targets.map(
          (target, index) =>
            results[index] ??
            failed(target, "Memory rebuild failed after the database port completed."),
        );
      },
    });
  } catch {
    return targets.map((target) => ({
      agentId: target.agentId,
      path: target.path,
      status: "failed",
      ownershipUnresolved: true,
      warning:
        "Memory rebuild could not acquire or finish offline ownership. Wait for other local commands to finish and stop the Gateway through its service owner. Check the original agent configuration and run openclaw memory status. Use openclaw memory index with the agent ID only after confirming this file is its active store.",
    }));
  }
}
