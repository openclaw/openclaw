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
import { listDefaultAgentDatabasePaths } from "../state/agent-database-path-discovery.js";
import { inspectFreshAgentDatabaseOwner } from "../state/openclaw-agent-db-owner-read.js";
import { inspectOpenClawRegisteredAgentDatabases } from "../state/openclaw-agent-db-registry-listing.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { runTasksWithConcurrency } from "../utils/run-with-concurrency.js";
import { resolveMemoryRebuildConcurrency } from "./doctor-database-port-memory-concurrency.js";

type MemoryRebuildTarget = { agentId: string; path: string };
type MemoryRebuildResult = MemoryRebuildTarget & {
  status: "rebuilt" | "disabled" | "failed";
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

function isCurrentStore(target: MemoryRebuildTarget, env: NodeJS.ProcessEnv): boolean {
  return (
    path.resolve(target.path) === resolveOpenClawAgentSqlitePath({ agentId: target.agentId, env })
  );
}

export async function rebuildPortedAgentMemory(params: {
  stateDir: string;
  stores: readonly string[];
}): Promise<MemoryRebuildResult[]> {
  const ported = new Set(params.stores.map((file) => path.resolve(file)));
  let targets: MemoryRebuildTarget[] = [];
  let ownerEnv: NodeJS.ProcessEnv = { ...process.env, OPENCLAW_STATE_DIR: params.stateDir };
  let configured: Set<string> | undefined;
  let reported: MemoryRebuildResult[] = [];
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
        ownerEnv = env;
        const config = await createConfigIO({
          env,
          configPath: env.OPENCLAW_CONFIG_PATH,
          observe: false,
          pluginValidation: "skip",
        }).loadConfigAsync({ assertCurrent });
        const registered = await inspectOpenClawRegisteredAgentDatabases({
          env,
          includeIncompatibleSchemaVersions: true,
        });
        const known = new Map(
          [
            ...registered,
            ...targets,
            ...resolveConfiguredAgentDatabaseTargets(config, {
              env,
              registeredDatabases: registered,
            }),
          ].map((target) => [
            path.resolve(target.path),
            { agentId: target.agentId, path: path.resolve(target.path) },
          ]),
        );
        const owned: MemoryRebuildTarget[] = [];
        for (const target of known.values()) {
          if (ported.has(target.path)) {
            const owner = await inspectFreshAgentDatabaseOwner(target.path);
            owned.push(owner.status === "owned" ? { ...target, agentId: owner.agentId } : target);
          }
        }
        assertCurrent();
        targets = owned;
        const agentIds = new Set(listAgentIds(config));
        configured = agentIds;
        const agents = listAgentEntriesWithSource(config);
        const targetIds = getMemoryEmbeddingCommandSecretTargetIds(config);
        const secretTargets = discoverConfigSecretTargetsByIds(config, targetIds);
        const rebuild = async (target: MemoryRebuildTarget): Promise<MemoryRebuildResult> => {
          if (!isCurrentStore(target, env)) {
            return {
              ...target,
              status: "failed",
              warning: `Store ${target.path} belongs to agent ${target.agentId}, but openclaw memory index cannot reach it, so it was not indexed.`,
            };
          }
          if (!agentIds.has(target.agentId)) {
            return {
              ...target,
              status: "failed",
              warning: `Agent ${target.agentId} is not configured, so its store was not indexed. To index it, configure ${target.agentId} again, then run openclaw memory index --agent ${target.agentId}.`,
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
        reported = targets.map(
          (target, index) =>
            results[index] ??
            failed(target, "Memory rebuild failed after the database port completed."),
        );
        return reported;
      },
    });
  } catch {
    const reason = "Memory rebuild could not acquire or finish offline ownership.";
    return targets.map((target, index) => {
      const earlier = reported[index];
      if (earlier?.status === "failed") {
        return earlier;
      }
      return configured?.has(target.agentId) && isCurrentStore(target, ownerEnv)
        ? failed(target, reason)
        : {
            agentId: target.agentId,
            path: target.path,
            status: "failed",
            warning: `${reason} Store ${target.path} was not confirmed as a configured agent's current store, so it was not indexed. Release offline ownership by stopping the Gateway or other OpenClaw command using this state directory, then check the active index with openclaw memory status before retrying.`,
          };
    });
  }
}
