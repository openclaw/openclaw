import { isDeepStrictEqual } from "node:util";
import type { ConfigSnapshotReadMeasure } from "../../../config/io.js";
import { copyConfigResolutionFactsThroughRewrite } from "../../../config/resolution-facts.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../../../config/types.openclaw.js";
import type { DeferredPluginMigration } from "../../../infra/deferred-plugin-migrations.js";
import type { PreparedAgentDatabaseMigrationDiscovery } from "../../../infra/state-migrations.media-persistence-targets.js";
import type {
  LegacyStateMigrationInvocationPurpose,
  LegacyStateMigrationStepReceipt,
  MigrationMessages,
  PreparedPostSessionPluginMigration,
} from "../../../infra/state-migrations.types.js";
import type { PluginCache } from "../../../plugins/plugin-cache.js";
import type { PluginMetadataSnapshot } from "../../../plugins/plugin-metadata-snapshot.types.js";
import type { AutomaticHeartbeatRepairAdmission } from "../../doctor-automatic-heartbeat-repair.js";
import type { DoctorOptions, DoctorPrompter } from "../../doctor-prompter.js";
import type { CronCodexRuntimePolicyTarget } from "../cron/store-migration.js";

export type DoctorConfigPreflightOptions = {
  retiredStateAdmitted?: boolean;
  stateSchemaPreparation?: LegacyStateMigrationStepReceipt;
  automaticHeartbeatRepair?: AutomaticHeartbeatRepairAdmission;
  agentDatabaseMigrationDiscovery?: PreparedAgentDatabaseMigrationDiscovery;
  integrityCheck?: "quick" | "full";
  migrateState?: boolean;
  invocationPurpose?: LegacyStateMigrationInvocationPurpose;
  migrateLegacyConfig?: boolean;
  repairPrefixedConfig?: boolean;
  invalidConfigNote?: string | false;
  observe?: boolean;
  measure?: ConfigSnapshotReadMeasure;
  beforeWorkspaceStateMigration?: (config: OpenClawConfig) => Promise<void>;
  cronStoreSelection?: { options: DoctorOptions; prompter?: DoctorPrompter };
  preparePluginMetadataSnapshot?: boolean;
  doctorOnlyStateMigrations?: boolean;
  onStateMigrationMessage?: (stepId: string, result: MigrationMessages) => void;
  deferPluginPackageRepair?: boolean;
};

export type DoctorConfigPreflightResult = {
  pluginCache?: PluginCache;
  snapshot: ConfigFileSnapshot;
  baseConfig: OpenClawConfig;
  warnings?: string[];
  rosterMigrationSource?: OpenClawConfig;
  rosterMigrationOwnerId?: string;
  deferredPluginMigrations?: readonly DeferredPluginMigration[];
  modelBillingRouteMigrationSource?: OpenClawConfig;
  heartbeatMigrationSource?: OpenClawConfig;
  heartbeatMigrationDeferred?: true;
  cronStoreSelectionUnresolved?: true;
  pluginMetadataSnapshot?: PluginMetadataSnapshot;
  cronCodexRuntimePolicyTargets?: CronCodexRuntimePolicyTarget[];
  stateMigrationStepReceipts?: LegacyStateMigrationStepReceipt[];
  postSessionPluginMigration?: PreparedPostSessionPluginMigration;
  postSessionPluginMigrationPlanBound?: boolean;
  preflightLegacyStateConfig?: OpenClawConfig;
  configChanged?: boolean;
  stateMigrationUnsettled?: boolean;
};

export async function retainHeartbeatMigrationInput(
  config: OpenClawConfig,
  source: OpenClawConfig | undefined,
): Promise<OpenClawConfig> {
  const candidate = structuredClone(config);
  if (source?.agents?.defaults?.heartbeat && candidate.agents) {
    candidate.agents.defaults ??= {};
    candidate.agents.defaults.heartbeat = structuredClone(source.agents.defaults.heartbeat);
  }
  for (const [agentId, entry] of Object.entries(candidate.agents?.entries ?? {})) {
    const heartbeat = source?.agents?.entries?.[agentId]?.heartbeat;
    if (heartbeat) {
      entry.heartbeat = structuredClone(heartbeat);
    }
  }
  if (source) {
    const { resolveLegacyHeartbeatAgents } = await import("../../doctor-heartbeat-legacy.js");
    const { resolveHeartbeatAutomationModel } = await import("../../doctor-heartbeat-model.js");
    const { prepareProviderModelPolicySurfaces } =
      await import("../../../plugins/provider-model-routes.js");
    await prepareProviderModelPolicySurfaces();
    for (const { agentId, heartbeat } of resolveLegacyHeartbeatAgents(candidate)) {
      const entry = candidate.agents?.entries?.[agentId];
      const fallback = resolveHeartbeatAutomationModel(candidate, agentId).fallback;
      if (entry && heartbeat) {
        const { agentId: _agentId, ...perAgentHeartbeat } = heartbeat;
        entry.heartbeat = {
          ...perAgentHeartbeat,
          ...(fallback ? { model: fallback.defaultModel } : {}),
        };
      }
    }
  }
  copyConfigResolutionFactsThroughRewrite(config, candidate);
  return candidate;
}

export function prepareDoctorConfigMigrationResult(
  preflight: DoctorConfigPreflightResult,
  snapshot: ConfigFileSnapshot,
) {
  const sourceVersion = snapshot.sourceConfig.meta?.lastTouchedVersion;
  const sourceLastTouchedVersion = typeof sourceVersion === "string" ? sourceVersion : undefined;
  const billingRouteSource =
    preflight.modelBillingRouteMigrationSource ??
    snapshot.sourceConfigBeforeMigrations ??
    snapshot.sourceConfig;
  return async (params: {
    cfg: OpenClawConfig;
    modelBillingRouteConfig?: OpenClawConfig;
    shouldWriteConfig: boolean;
    metadataSnapshot?: PluginMetadataSnapshot;
    pluginInventoryChanged?: boolean;
    runWithCurrentPluginMetadata: <T>(config: OpenClawConfig, run: () => T) => T;
  }) => {
    let modelBillingRouteWarnings: string[] = [];
    const billingRouteConfig = params.modelBillingRouteConfig ?? params.cfg;
    if (
      (params.shouldWriteConfig || preflight.modelBillingRouteMigrationSource) &&
      (!isDeepStrictEqual(billingRouteSource.agents, billingRouteConfig.agents) ||
        !isDeepStrictEqual(billingRouteSource.models, billingRouteConfig.models))
    ) {
      const { collectModelBillingRouteMigrationWarnings } =
        await import("./model-billing-route-migration.js");
      modelBillingRouteWarnings = await params.runWithCurrentPluginMetadata(params.cfg, () =>
        collectModelBillingRouteMigrationWarnings({
          before: billingRouteSource,
          after: billingRouteConfig,
          metadataSnapshot: params.metadataSnapshot,
        }),
      );
    }
    let receipts = preflight.stateMigrationStepReceipts;
    let postSession = preflight.postSessionPluginMigration;
    const planBound = preflight.postSessionPluginMigrationPlanBound;
    if (planBound && params.pluginInventoryChanged && postSession) {
      const { preparePostSessionPluginMigration } =
        await import("../../../infra/state-migrations.plugin-plan.js");
      const { prepareLivePluginDoctorStateMigrationInventory } =
        await import("../../../plugins/doctor-contract-preparation.js");
      postSession = await params.runWithCurrentPluginMetadata(params.cfg, async () =>
        preparePostSessionPluginMigration({
          mode: "doctor",
          inventory: await prepareLivePluginDoctorStateMigrationInventory({
            config: params.cfg,
            env: process.env,
          }),
        }),
      );
      if (postSession.step.refusal) {
        const { createLegacyStateMigrationStepReceipt } =
          await import("../../../infra/state-migrations.messages.js");
        receipts = [
          ...(receipts ?? []),
          createLegacyStateMigrationStepReceipt(postSession.step, {
            changes: [],
            warnings: [postSession.step.refusal.message],
          }),
        ];
        postSession = undefined;
      }
    }
    return {
      ...(sourceLastTouchedVersion ? { sourceLastTouchedVersion } : {}),
      ...(modelBillingRouteWarnings.length > 0 ? { modelBillingRouteWarnings } : {}),
      ...(params.metadataSnapshot ? { pluginMetadataSnapshot: params.metadataSnapshot } : {}),
      ...(receipts ? { stateMigrationStepReceipts: receipts } : {}),
      ...(postSession ? { postSessionPluginMigration: postSession } : {}),
      ...(planBound ? { postSessionPluginMigrationPlanBound: true } : {}),
      ...(!params.shouldWriteConfig &&
      !params.pluginInventoryChanged &&
      isDeepStrictEqual(preflight.preflightLegacyStateConfig, params.cfg)
        ? { preflightLegacyStateConfig: preflight.preflightLegacyStateConfig }
        : {}),
    };
  };
}
