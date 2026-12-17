import { isDeepStrictEqual } from "node:util";
import { measureGatewayBootstrapStep } from "../cli/startup-trace.js";
import type { DoctorMaintenancePending } from "../commands/doctor-maintenance-pending.js";
import { isLegacyParentWritableUpdateDoctorPass } from "../commands/doctor/shared/update-phase.js";
import { copyConfigResolutionFactsThroughRewrite } from "../config/resolution-facts.js";
import { writeConfigMachineState } from "../state/config-machine-state-write.js";
import type { DoctorHealthFlowContext } from "./doctor-health-contribution-types.js";
import { noteDoctorRepairResult } from "./doctor-health-contribution-utils.js";
import {
  recordDoctorHealthWarnings,
  renderStructuredHealthFindings,
} from "./doctor-health-contribution.js";

function createLazyStateContributionRunner<TModule, TResult>(
  load: () => Promise<TModule>,
  run: (mod: TModule, ctx: DoctorHealthFlowContext) => TResult | Promise<TResult>,
): (ctx: DoctorHealthFlowContext) => Promise<TResult> {
  return async (ctx) => await run(await load(), ctx);
}

async function decidePendingFromLiveStateDatabase<TModule>(
  load: () => Promise<TModule>,
  decide: (mod: TModule) => DoctorMaintenancePending | Promise<DoctorMaintenancePending>,
  env?: NodeJS.ProcessEnv,
): Promise<DoctorMaintenancePending> {
  const [mod, { decideDoctorPendingFromLiveStores }, { resolveOpenClawStateSqlitePath }] =
    await Promise.all([
      load(),
      import("../commands/doctor-live-store-pending.js"),
      import("../state/openclaw-state-db.paths.js"),
    ]);
  return decideDoctorPendingFromLiveStores([resolveOpenClawStateSqlitePath(env)], () =>
    decide(mod),
  );
}

export async function checkLegacyPluginManifestPending(
  ctx: DoctorHealthFlowContext,
): Promise<DoctorMaintenancePending> {
  return decidePendingFromLiveStateDatabase(
    () => import("../commands/doctor-plugin-manifests.js"),
    ({ collectLegacyPluginManifestContractMigrations }) =>
      collectLegacyPluginManifestContractMigrations({ config: ctx.cfg, env: process.env }).length >
      0
        ? "work"
        : "none",
  );
}

export async function runLegacyPluginManifestHealth(ctx: DoctorHealthFlowContext): Promise<void> {
  const { maybeRepairLegacyPluginManifestContracts } =
    await import("../commands/doctor-plugin-manifests.js");
  const pluginInventoryChanged = await maybeRepairLegacyPluginManifestContracts({
    config: ctx.cfg,
    env: process.env,
    runtime: ctx.runtime,
    prompter: ctx.prompter,
  });
  if (pluginInventoryChanged) {
    ctx.invalidatePluginMetadataSnapshot?.();
  }
}

function agentMemorySchemaInputs(ctx: DoctorHealthFlowContext) {
  return {
    env: ctx.env ?? process.env,
    shouldRepair: ctx.prompter.shouldRepair,
  };
}

export const checkAgentMemorySchemaPending = createLazyStateContributionRunner(
  () => import("../commands/doctor-agent-memory-schema.js"),
  ({ checkDoctorAgentMemorySchemaPending }, ctx) =>
    checkDoctorAgentMemorySchemaPending(agentMemorySchemaInputs(ctx)),
);

export const runAgentMemorySchemaHealth = createLazyStateContributionRunner(
  () => import("../commands/doctor-agent-memory-schema.js"),
  async ({ noteDoctorAgentMemorySchemaHealth }, ctx) => {
    await noteDoctorAgentMemorySchemaHealth(agentMemorySchemaInputs(ctx));
  },
);

export async function runCodexSessionRouteHealth(ctx: DoctorHealthFlowContext): Promise<void> {
  const { maybeRepairCodexSessionRoutes } =
    await import("../commands/doctor/shared/codex-route-warnings.js");
  const blockedModelIdentities = new Set(ctx.configResult.blockedCodexModelIdentities);
  if (ctx.prompter.shouldRepair && !ctx.configResultWriteCommitted) {
    const persisted = ctx.externalConfigRepairsPending
      ? ctx.cfg
      : (ctx.configResult.referenceSource?.resolved ?? ctx.cfg);
    const { legacyCodexProviderIdentityKey } =
      await import("../commands/doctor/shared/codex-route-model-ref.js");
    for (const provider of Object.keys(persisted.models?.providers ?? {})) {
      const identity = legacyCodexProviderIdentityKey(provider);
      if (identity) {
        blockedModelIdentities.add(identity);
      }
    }
  }
  const result = await maybeRepairCodexSessionRoutes({
    cfg: ctx.cfg,
    modelReplacements: ctx.options.modelReplacements,
    ...(ctx.configResult.retiredModelRefConfig
      ? { retiredModelRefConfig: ctx.configResult.retiredModelRefConfig }
      : {}),
    env: ctx.env ?? process.env,
    ...(!ctx.prompter.shouldRepair && ctx.configResult.providerRenames?.length
      ? { providerRenames: ctx.configResult.providerRenames }
      : {}),
    shouldRepair: ctx.prompter.shouldRepair,
    ...(blockedModelIdentities.size ? { blockedModelIdentities } : {}),
    ...(ctx.configResult.openAICodexAuthProfileIdMap?.size
      ? {
          authProfileIdMap: ctx.configResult.openAICodexAuthProfileIdMap,
          ...(!ctx.prompter.shouldRepair ? { authProfileOnly: true } : {}),
        }
      : {}),
  });
  if (result.requiresFullDoctor || result.warnings.length > 0) {
    ctx.retirementOnly = false;
  }
  noteDoctorRepairResult(result);
}

export async function runSessionTranscriptsHealth(ctx: DoctorHealthFlowContext): Promise<void> {
  const { noteSessionTranscriptHealth } = await import("../commands/doctor-session-transcripts.js");
  await noteSessionTranscriptHealth({
    cfg: ctx.cfg,
    env: ctx.env ?? process.env,
    shouldRepair: ctx.prompter.shouldRepair,
    integrityCheck: ctx.options.integrityCheck,
    onWarnings: (warnings) => recordDoctorHealthWarnings(ctx, [], warnings),
    onFindings: (findings) => renderStructuredHealthFindings(ctx, findings),
    ...(ctx.configResult.postSessionPluginMigration
      ? { postSessionPluginMigration: ctx.configResult.postSessionPluginMigration }
      : {}),
    ...(ctx.configResult.postSessionPluginMigrationPlanBound
      ? { postSessionPluginMigrationPlanBound: true }
      : {}),
    onStepReceipt: (receipt) => {
      ctx.configResult.stateMigrationStepReceipts ??= [];
      ctx.configResult.stateMigrationStepReceipts.push(receipt);
      if (receipt.outcome === "deferred" || receipt.warnings.length > 0) {
        ctx.retirementOnly = false;
      }
    },
  });
}

function sessionTranscriptRepairInputs(ctx: DoctorHealthFlowContext) {
  return {
    cfg: ctx.cfg,
    env: ctx.env ?? process.env,
    shouldRepair: ctx.prompter.shouldRepair,
    integrityCheck: ctx.options.integrityCheck,
  };
}

export const checkSessionTranscriptHeadersContributionPending = createLazyStateContributionRunner(
  () => import("../commands/doctor-session-transcript-headers.js"),
  ({ checkSessionTranscriptHeaderRepairPending }, ctx) =>
    checkSessionTranscriptHeaderRepairPending(sessionTranscriptRepairInputs(ctx)),
);

export const runSessionTranscriptHeadersHealth = createLazyStateContributionRunner(
  () => import("../commands/doctor-session-transcript-headers.js"),
  async ({ noteSessionTranscriptHeaderHealth }, ctx) => {
    await noteSessionTranscriptHeaderHealth(sessionTranscriptRepairInputs(ctx));
  },
);

export const checkSessionTranscriptLabelsContributionPending = createLazyStateContributionRunner(
  () => import("../commands/doctor-session-transcript-labels.js"),
  ({ checkSessionTranscriptLabelRepairPending }, ctx) =>
    checkSessionTranscriptLabelRepairPending(sessionTranscriptRepairInputs(ctx)),
);

export const runSessionTranscriptLabelsHealth = createLazyStateContributionRunner(
  () => import("../commands/doctor-session-transcript-labels.js"),
  async ({ noteSessionTranscriptLabelHealth }, ctx) => {
    await noteSessionTranscriptLabelHealth(sessionTranscriptRepairInputs(ctx));
  },
);

export async function runLegacyCronHealth(ctx: DoctorHealthFlowContext): Promise<void> {
  const { maybeRepairLegacyCronStore, noteLegacyWhatsAppCrontabHealthCheck } =
    await import("../commands/doctor/cron/index.js");
  await measureGatewayBootstrapStep("doctor.legacy-cron.crontab", () =>
    noteLegacyWhatsAppCrontabHealthCheck(),
  );
  await measureGatewayBootstrapStep("doctor.legacy-cron.store", () =>
    maybeRepairLegacyCronStore({
      cfg: ctx.cfg,
      options: ctx.options,
      prompter: ctx.prompter,
    }),
  );
  const { noteScheduledContextReport } =
    await import("../commands/doctor/cron/execution-context-check.js");
  await measureGatewayBootstrapStep("doctor.legacy-cron.execution-context", () =>
    noteScheduledContextReport({ cfg: ctx.cfg, env: ctx.env }),
  );
}

export async function checkLegacyStatePending(
  ctx: DoctorHealthFlowContext,
): Promise<DoctorMaintenancePending> {
  const { checkCoreContributionRepairsPending } =
    await import("./doctor-health-contribution-core.js");
  const core = await checkCoreContributionRepairsPending(ctx, [
    "core/doctor/removed-workspaces-state",
    "core/doctor/session-archive-read-cache",
  ]);
  if (core !== "none") {
    return core;
  }
  if (
    !(ctx.options.repair === true || ctx.options.yes === true) ||
    !isDeepStrictEqual(ctx.configResult.preflightLegacyStateConfig, ctx.cfg)
  ) {
    return "work";
  }
  return decidePendingFromLiveStateDatabase(
    () => import("../infra/exec-approvals-generated-migration.js"),
    ({ countStoredObsoleteGeneratedExecApprovals }) =>
      countStoredObsoleteGeneratedExecApprovals() > 0 ? "work" : "none",
  );
}

export async function checkPluginRegistryContributionPending(
  ctx: DoctorHealthFlowContext,
): Promise<DoctorMaintenancePending> {
  return decidePendingFromLiveStateDatabase(
    () => import("../commands/doctor-plugin-registry.js"),
    ({ checkPluginRegistryRepairPending }) =>
      checkPluginRegistryRepairPending({
        config: ctx.cfg,
        env: process.env,
        prompter: ctx.prompter,
      }),
  );
}

export async function checkTelegramGeneralTopicConversationsPending(
  ctx: DoctorHealthFlowContext,
): Promise<DoctorMaintenancePending> {
  if (!ctx.prompter.shouldRepair) {
    return "none";
  }
  const env = ctx.env ?? process.env;
  const [
    { checkCoreContributionRepairsPending },
    { listTelegramGeneralTopicConversationDatabasePaths },
    { decideDoctorPendingFromLiveStores },
    { resolveOpenClawStateSqlitePath },
  ] = await Promise.all([
    import("./doctor-health-contribution-core.js"),
    import("../commands/doctor-telegram-general-topic-conversations.js"),
    import("../commands/doctor-live-store-pending.js"),
    import("../state/openclaw-state-db.paths.js"),
  ]);
  return decideDoctorPendingFromLiveStores([resolveOpenClawStateSqlitePath(env)], () =>
    decideDoctorPendingFromLiveStores(
      listTelegramGeneralTopicConversationDatabasePaths(ctx.cfg, env),
      () =>
        checkCoreContributionRepairsPending(ctx, [
          "core/doctor/telegram-general-topic-conversations",
        ]),
    ),
  );
}

export async function checkLegacyRuntimeFilesContributionPending(
  ctx: DoctorHealthFlowContext,
): Promise<DoctorMaintenancePending> {
  if (!ctx.prompter.shouldRepair) {
    return "none";
  }
  const { checkLegacyRuntimeFilesPending } = await import("../commands/doctor-usage-cost-cache.js");
  return checkLegacyRuntimeFilesPending(ctx.env);
}

function configuredPluginInstallReleaseInputs(ctx: DoctorHealthFlowContext) {
  return {
    cfg: ctx.cfg,
    env: ctx.env ?? process.env,
    touchedVersion: ctx.configResult.sourceLastTouchedVersion ?? ctx.cfg.meta?.lastTouchedVersion,
  };
}

export async function checkConfiguredPluginInstallReleasePending(
  ctx: DoctorHealthFlowContext,
): Promise<DoctorMaintenancePending> {
  if (!ctx.sourceConfigValid || !ctx.prompter.shouldRepair) {
    return "none";
  }
  const inputs = configuredPluginInstallReleaseInputs(ctx);
  return decidePendingFromLiveStateDatabase(
    () => import("../commands/doctor/shared/release-configured-plugin-installs.js"),
    ({ checkConfiguredPluginInstallReleaseStepPending }) =>
      checkConfiguredPluginInstallReleaseStepPending(inputs),
    inputs.env,
  );
}

export async function checkLegacyPluginSourceCapturesContributionPending(
  ctx: DoctorHealthFlowContext,
): Promise<DoctorMaintenancePending> {
  if (!ctx.prompter.shouldRepair) {
    return "none";
  }
  const { checkLegacyPluginSourceCapturesPending } =
    await import("../commands/doctor-plugin-source-captures.js");
  return checkLegacyPluginSourceCapturesPending(ctx.env ?? process.env);
}

export async function runConfiguredPluginInstallReleaseHealth(
  ctx: DoctorHealthFlowContext,
): Promise<void> {
  if (!ctx.sourceConfigValid || !ctx.prompter.shouldRepair) {
    return;
  }
  const { maybeRunConfiguredPluginInstallReleaseStep } =
    await import("../commands/doctor/shared/release-configured-plugin-installs.js");
  const { VERSION } = await import("../version.js");
  const result = await maybeRunConfiguredPluginInstallReleaseStep(
    configuredPluginInstallReleaseInputs(ctx),
  );
  if (result.pluginInventoryChanged) {
    ctx.invalidatePluginMetadataSnapshot?.();
  }
  if (result.postInstallDoctorResult) {
    ctx.postInstallDoctorResult = result.postInstallDoctorResult;
  }
  noteDoctorRepairResult(result);
  if (!result.touchedConfig) {
    return;
  }
  const lastTouchedVersion = isLegacyParentWritableUpdateDoctorPass(ctx.env ?? process.env)
    ? ctx.configResult.sourceLastTouchedVersion?.trim() ||
      ctx.cfg.meta?.lastTouchedVersion ||
      VERSION
    : VERSION;
  const config = { ...ctx.cfg, meta: { ...ctx.cfg.meta, lastTouchedVersion } };
  copyConfigResolutionFactsThroughRewrite(ctx.cfg, config);
  ctx.cfg = config;
  writeConfigMachineState("config.lastTouchedAt", new Date().toISOString());
}
