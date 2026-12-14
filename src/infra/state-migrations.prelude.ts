import path from "node:path";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { resolveAllAgentSessionStoreCandidateTargetsSync } from "../config/sessions/targets.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PreparedLegacySessionSurfaces } from "../plugins/legacy-session-surfaces.types.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { normalizeDatabasePath } from "./sqlite-worker-identity.js";
import type {
  AgentDatabaseMigrationTarget,
  PreparedAgentDatabaseMigrationDiscovery,
} from "./state-migrations.media-persistence-targets.js";
import { migrateLegacyMediaPersistence } from "./state-migrations.media-persistence.js";
import type { PreparedLegacyStateMigrationStep } from "./state-migrations.plan.js";
import { migrateOrphanedSessionKeys } from "./state-migrations.session-store.js";
import {
  migrateLegacyProfileWorkspace,
  resolveLegacyProfileWorkspaceMigrationPaths,
  resolvePendingLegacyProfileWorkspaceMigrationPaths,
} from "./state-migrations.state-dir.js";
import type {
  LegacyStateMigrationEndpoint,
  LegacyStateMigrationInvocationPurpose,
  LegacyStateMigrationMode,
  LegacyStateMigrationStep,
} from "./state-migrations.types.js";

export function buildUnresolvedBlockedPreludeSteps(
  mode: LegacyStateMigrationMode,
  invocationPurpose: LegacyStateMigrationInvocationPurpose,
): LegacyStateMigrationStep[] {
  const ids = [
    ...(mode === "doctor" && invocationPurpose === "doctor"
      ? [
          "session-entry-state-preparation",
          "media-persistence",
          "session-entry-state",
          "cold-navigation",
        ]
      : []),
    ...(invocationPurpose === "doctor" ? ["transcript-directives"] : []),
    ...(mode === "doctor" && invocationPurpose === "doctor"
      ? ["worker-placement-execution-mode"]
      : []),
    ...(mode === "doctor"
      ? ["profile-workspace", "plugin-migration-preparation", "orphan-session-keys"]
      : []),
  ];
  return ids.map((id) => ({
    id,
    phase: "shared",
    source: [],
    target: [],
    requiredness: id.startsWith("session-entry-state") ? "required" : "conditional",
    reversibility: "checkpoint-required",
    run: () => ({ changes: [], warnings: [] }),
  }));
}

export function uniqueMigrationEndpoints(
  endpoints: readonly LegacyStateMigrationEndpoint[],
): LegacyStateMigrationEndpoint[] {
  const seen = new Set<string>();
  return endpoints.filter((endpoint) => {
    const key =
      endpoint.kind === "owner" ? `owner\0${endpoint.id}` : `${endpoint.kind}\0${endpoint.path}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

export function createDeferredPluginSessionStoreRefusal(
  endpoints: readonly LegacyStateMigrationEndpoint[],
): PreparedLegacyStateMigrationStep["refusal"] | undefined {
  return endpoints.length > 0
    ? {
        code: "plugin-planning-deferred",
        message: "Plugin session migrations will be checked with the update.",
      }
    : undefined;
}

export function createConfigMigrationSources(
  configPath: string,
  includedPaths: readonly string[],
): LegacyStateMigrationEndpoint[] {
  return uniqueMigrationEndpoints(
    [configPath, ...includedPaths].map((inputPath) => ({
      kind: "path" as const,
      path: path.resolve(inputPath),
    })),
  );
}

export function createMigrationDetectionStep(params: {
  configPath: string;
  configIncludedPaths: readonly string[];
  stateDir: string;
  run: LegacyStateMigrationStep["run"];
  refusal?: PreparedLegacyStateMigrationStep["refusal"];
}): LegacyStateMigrationStep {
  return {
    id: "migration-detection",
    phase: "shared",
    source: [
      ...createConfigMigrationSources(params.configPath, params.configIncludedPaths),
      { kind: "path", path: params.stateDir },
    ],
    target: [],
    requiredness: "required",
    reversibility: "not-applicable",
    ...(params.refusal ? { refusal: params.refusal } : {}),
    run: params.run,
  };
}

export function createAgentTargetDiscoveryStep(params: {
  configPath: string;
  configIncludedPaths: readonly string[];
  stateDir: string;
  env: NodeJS.ProcessEnv;
  run: LegacyStateMigrationStep["run"];
  refusal?: PreparedLegacyStateMigrationStep["refusal"];
}): LegacyStateMigrationStep {
  return {
    id: "agent-migration-targets",
    phase: "shared",
    source: [
      ...createConfigMigrationSources(params.configPath, params.configIncludedPaths),
      {
        kind: "sqlite",
        path: resolveOpenClawStateSqlitePath({
          ...params.env,
          OPENCLAW_STATE_DIR: params.stateDir,
        }),
      },
      { kind: "path", path: path.join(params.stateDir, "agents") },
    ],
    target: [],
    requiredness: "required",
    reversibility: "not-applicable",
    ...(params.refusal ? { refusal: params.refusal } : {}),
    run: params.run,
  };
}

export function inspectOrphanSessionStoreEndpoints(params: {
  config: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  pluginSessionStoreAgentIds: readonly string[];
  registeredDatabases?: readonly { agentId: string; path: string }[];
}): { endpoints: LegacyStateMigrationEndpoint[]; warnings: string[] } {
  try {
    const paths = resolveAllAgentSessionStoreCandidateTargetsSync(params.config, {
      env: params.env,
      registeredDatabases: params.registeredDatabases,
    }).map((target) => target.storePath);
    for (const agentId of params.pluginSessionStoreAgentIds) {
      paths.push(
        resolveSessionStorePathCore(params.config.session?.store, {
          agentId,
          env: params.env,
        }),
      );
    }
    return {
      endpoints: uniqueMigrationEndpoints(
        paths
          .filter((storePath) => !storePath.endsWith(".sqlite"))
          .map((storePath) => ({ kind: "path" as const, path: storePath })),
      ),
      warnings: [],
    };
  } catch (error) {
    return {
      endpoints: [{ kind: "owner", id: "core:session-store-targets" }],
      warnings: [`Could not inspect session migration targets: ${String(error)}`],
    };
  }
}

export function buildLegacyStateMigrationPreludeSteps(params: {
  mode: LegacyStateMigrationMode;
  invocationPurpose: LegacyStateMigrationInvocationPurpose;
  config: OpenClawConfig;
  configPath: string;
  configIncludedPaths: readonly string[];
  stateDir: string;
  env: NodeJS.ProcessEnv;
  homedir: () => string;
  agentDatabaseTargets: readonly { agentId: string; path: string }[];
  agentDatabaseMigrationDiscovery?: PreparedAgentDatabaseMigrationDiscovery;
  integrityCheck?: "quick" | "full";
  reuseCleanCloseIntegrity?: boolean;
  inspectedSessionEntryPaths?: readonly string[];
  orphanSessionStores?: ReturnType<typeof inspectOrphanSessionStoreEndpoints>;
  pluginSessionStoreAgentIds: readonly string[];
  legacySessionSurfaces: PreparedLegacySessionSurfaces;
  deferredPluginSessionStoreEndpoints?: readonly LegacyStateMigrationEndpoint[];
  readOnlyPlanning?: boolean;
  pluginPreparation?: LegacyStateMigrationStep;
}): LegacyStateMigrationStep[] {
  const stateEnv = { ...params.env, OPENCLAW_STATE_DIR: params.stateDir };
  const stateDatabase: LegacyStateMigrationEndpoint = {
    kind: "sqlite",
    path: resolveOpenClawStateSqlitePath(stateEnv),
  };
  const configSources = createConfigMigrationSources(params.configPath, params.configIncludedPaths);
  const agentPersistence = uniqueMigrationEndpoints([
    stateDatabase,
    { kind: "path", path: path.join(params.stateDir, "agents") },
    ...params.agentDatabaseTargets.map(({ path: databasePath }): LegacyStateMigrationEndpoint => ({
      kind: "sqlite",
      path: databasePath,
    })),
  ]);
  const entryStateChanges = (repaired: number) =>
    repaired > 0 ? [`Canonicalized entry state for ${repaired} durable session row(s).`] : [];
  const entryStateResult = (report: { repaired: number; warnings?: string[] }) => ({
    changes: entryStateChanges(report.repaired),
    warnings: report.warnings ?? [],
    ...(report.warnings
      ? { warningDisposition: "recoverable" as const, outcome: "deferred" as const }
      : {}),
  });

  const sharedStep = (
    id: string,
    source: LegacyStateMigrationEndpoint[],
    target: LegacyStateMigrationEndpoint[],
    run: LegacyStateMigrationStep["run"],
    refusal?: PreparedLegacyStateMigrationStep["refusal"],
    requiredness: PreparedLegacyStateMigrationStep["requiredness"] = "conditional",
  ): LegacyStateMigrationStep => ({
    id,
    phase: "shared",
    source,
    target,
    requiredness,
    reversibility: "checkpoint-required",
    collectNotices: id === "profile-workspace",
    ...(refusal ? { refusal } : {}),
    run,
  });
  const agentMigrationOptions = {
    configuredAgentDatabaseTargets: params.agentDatabaseTargets,
    env: stateEnv,
    preparedDiscovery: params.agentDatabaseMigrationDiscovery,
    integrityCheck: params.integrityCheck,
  };
  let preparedRepairTargets: readonly AgentDatabaseMigrationTarget[] | undefined =
    params.mode === "doctor" ? [] : undefined;
  let admittedAgentTargets: readonly AgentDatabaseMigrationTarget[] = [];
  let inspectedEntryStatePaths = new Set<string>();
  let mediaEntryStatePreparationError: Error | undefined;
  const versionMigrationPaths = new Set(
    params.agentDatabaseMigrationDiscovery?.versionMigrations?.map((migration) => migration.path),
  );
  inspectedEntryStatePaths = new Set(
    params.inspectedSessionEntryPaths?.filter((pathname) => !versionMigrationPaths.has(pathname)),
  );
  const steps: LegacyStateMigrationStep[] = [];
  if (params.mode === "doctor" && params.invocationPurpose === "doctor") {
    steps.push(
      sharedStep(
        "session-entry-state-preparation",
        agentPersistence,
        agentPersistence,
        async () => {
          const { repairLegacySessionEntryStates } =
            await import("../commands/doctor-session-delivery-state.js");
          const report = await repairLegacySessionEntryStates({
            apply: true,
            cfg: params.config,
            env: stateEnv,
            deferToMediaPreparation: true,
            excludedDatabasePaths: new Set([...versionMigrationPaths, ...inspectedEntryStatePaths]),
            integrityCheck: params.integrityCheck,
            ...(params.agentDatabaseMigrationDiscovery
              ? {
                  registeredDatabases:
                    params.agentDatabaseMigrationDiscovery.registeredAgentDatabases,
                }
              : {}),
            onInspectedTargets: (targets) => {
              for (const target of targets) {
                inspectedEntryStatePaths.add(target.canonicalPath);
              }
            },
          });
          return entryStateResult(report);
        },
        undefined,
        "required",
      ),
      sharedStep("media-persistence", agentPersistence, agentPersistence, () =>
        migrateLegacyMediaPersistence({
          ...agentMigrationOptions,
          reuseCleanCloseIntegrity: params.reuseCleanCloseIntegrity,
          isSessionEntryStatePrepared: (target) =>
            inspectedEntryStatePaths.has(normalizeDatabasePath(target.realPath)),
          prepareSessionEntryState: async (target) => {
            try {
              const { repairLegacySessionEntryStates } =
                await import("../commands/doctor-session-delivery-state.js");
              const report = await repairLegacySessionEntryStates({
                apply: true,
                cfg: params.config,
                env: stateEnv,
                integrityCheck: params.integrityCheck,
                targets: [
                  { agentId: target.agentId, storePath: target.path, sqlitePath: target.path },
                ],
                onInspectedTargets: (targets) => {
                  for (const inspected of targets) {
                    inspectedEntryStatePaths.add(inspected.canonicalPath);
                  }
                },
              });
              return {
                completed: !report.warnings,
                changes: entryStateChanges(report.repaired),
              };
            } catch (error) {
              mediaEntryStatePreparationError ??=
                error instanceof Error ? error : new Error(String(error));
              return { completed: false, changes: [] };
            }
          },
          onAdmittedTargets: (targets) => {
            admittedAgentTargets = targets;
          },
          onPreparedRepairTargets: (targets) => {
            preparedRepairTargets = targets;
          },
        }),
      ),
      sharedStep(
        "session-entry-state",
        agentPersistence,
        agentPersistence,
        async () => {
          if (mediaEntryStatePreparationError) {
            throw mediaEntryStatePreparationError;
          }
          const { repairLegacySessionEntryStates } =
            await import("../commands/doctor-session-delivery-state.js");
          const report = await repairLegacySessionEntryStates({
            apply: true,
            cfg: params.config,
            env: stateEnv,
            integrityCheck: params.integrityCheck,
            targets: admittedAgentTargets
              .filter(
                (target) => !inspectedEntryStatePaths.has(normalizeDatabasePath(target.realPath)),
              )
              .map((target) => ({
                agentId: target.agentId,
                storePath: target.path,
                sqlitePath: target.path,
              })),
          });
          return entryStateResult(report);
        },
        undefined,
        "required",
      ),
      sharedStep("cold-navigation", agentPersistence, agentPersistence, async () => {
        const { migrateSessionColdNavigation } =
          await import("./state-migrations.cold-navigation.js");
        return await migrateSessionColdNavigation({
          ...agentMigrationOptions,
          preparedTargets: admittedAgentTargets,
        });
      }),
    );
  }
  if (params.invocationPurpose === "doctor") {
    steps.push(
      sharedStep("transcript-directives", agentPersistence, agentPersistence, async () => {
        const { migrateHistoricalTranscriptDirectives } =
          await import("./state-migrations.transcript-directives.js");
        return await migrateHistoricalTranscriptDirectives({
          ...agentMigrationOptions,
          preparedTargets: preparedRepairTargets,
        });
      }),
    );
  }
  if (params.mode !== "doctor") {
    return steps;
  }
  if (params.invocationPurpose === "doctor") {
    steps.push(
      sharedStep("worker-placement-execution-mode", [stateDatabase], [stateDatabase], async () => {
        const { migrateWorkerPlacementExecutionMode } =
          await import("../commands/doctor-worker-placement-execution-mode.js");
        return await migrateWorkerPlacementExecutionMode(stateEnv);
      }),
    );
  }
  const profileParams = { config: params.config, env: params.env, homedir: params.homedir };
  const profileWorkspace = (
    params.readOnlyPlanning
      ? resolveLegacyProfileWorkspaceMigrationPaths
      : resolvePendingLegacyProfileWorkspaceMigrationPaths
  )(profileParams);
  const profileRefusal =
    profileWorkspace && params.readOnlyPlanning
      ? {
          code: "profile-workspace-snapshot-deferred",
          message:
            "Profile workspace migration is outside the bound state root and requires a separately bound snapshot.",
        }
      : undefined;
  steps.push(
    sharedStep(
      "profile-workspace",
      profileWorkspace ? [{ kind: "path", path: profileWorkspace.source }] : [],
      profileWorkspace ? [{ kind: "path", path: profileWorkspace.target }] : [],
      () => migrateLegacyProfileWorkspace(profileParams),
      profileRefusal,
      profileWorkspace ? "conditional" : "not-required",
    ),
  );
  if (params.pluginPreparation) {
    steps.push(params.pluginPreparation);
  }
  const orphanSessionStores = params.orphanSessionStores;
  if (!orphanSessionStores) {
    steps.push(
      ...buildUnresolvedBlockedPreludeSteps(params.mode, params.invocationPurpose).filter(
        (step) => step.id === "orphan-session-keys",
      ),
    );
    return steps;
  }
  const deferredPluginOwners = params.deferredPluginSessionStoreEndpoints ?? [];
  const orphanTargets = uniqueMigrationEndpoints([
    ...orphanSessionStores.endpoints,
    ...deferredPluginOwners,
  ]);
  const pluginRefusal =
    orphanSessionStores.warnings.length > 0
      ? {
          code: "session-target-discovery-failed",
          message: orphanSessionStores.warnings.join("\n"),
        }
      : createDeferredPluginSessionStoreRefusal(deferredPluginOwners);
  steps.push(
    sharedStep(
      "orphan-session-keys",
      uniqueMigrationEndpoints([...configSources, ...orphanTargets]),
      orphanTargets,
      () =>
        orphanSessionStores.warnings.length > 0
          ? { changes: [], warnings: orphanSessionStores.warnings }
          : migrateOrphanedSessionKeys({
              cfg: params.config,
              env: stateEnv,
              additionalAgentIds: params.pluginSessionStoreAgentIds,
              legacySessionSurfaces: params.legacySessionSurfaces,
            }),
      pluginRefusal,
    ),
  );
  return steps;
}
