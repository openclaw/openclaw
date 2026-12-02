import { isDeepStrictEqual } from "node:util";
import { emitDoctorNotes } from "../commands/doctor/emit-notes.js";
import type { DoctorHealthFlowContext } from "./doctor-health-contribution-types.js";
import {
  recordDoctorHealthWarnings,
  renderStructuredHealthFindings,
} from "./doctor-health-contribution.js";
import type { HealthFinding } from "./health-checks.js";

export async function runAuthProfileMigration(ctx: DoctorHealthFlowContext): Promise<void> {
  ctx.authProfileHealthReady = false;
  // Auth repair depends on the shared-store owner; its receipt records the held-store guidance.
  const sharedAuth = ctx.configResult.stateMigrationStepReceipts?.find(
    (receipt) => receipt.id === "shared-auth-store",
  );
  if (sharedAuth?.outcome === "skipped" && sharedAuth.warnings.length > 0) {
    ctx.retirementOnly = false;
    return;
  }
  const { repairAuthProfileMigration } = await import("../commands/doctor/auth-profile-repair.js");
  const { maybeRepairLegacyOAuthProfileIds } =
    await import("../commands/doctor-auth-legacy-oauth.js");
  const { maybeMigrateLegacyPluginModelCatalogs } =
    await import("../commands/doctor-plugin-model-catalog.js");
  const { buildGatewayConnectionDetails } = await import("../gateway/call.js");
  const { note } = await import("../../packages/terminal-core/src/note.js");
  if (ctx.configResult.openAICodexAuthProfileIdMap === undefined) {
    const authRepair = await repairAuthProfileMigration({
      cfg: ctx.cfg,
      env: ctx.env,
      prompter: ctx.prompter,
    });
    if (
      authRepair.config !== ctx.cfg ||
      authRepair.storeChanges.length > 0 ||
      authRepair.warnings.length > 0 ||
      authRepair.findings.length > 0
    ) {
      ctx.retirementOnly = false;
    }
    emitDoctorNotes({
      note,
      changeNotes: authRepair.storeChanges,
      warningNotes: [],
    });
    recordDoctorHealthWarnings(ctx, [], authRepair.warnings);
    renderStructuredHealthFindings(ctx, authRepair.findings);
    ctx.cfg = authRepair.config;
    ctx.configResult.openAICodexAuthProfileIdMap = authRepair.profileIdMap;
    ctx.configResult.cronBindingRenameProofs = authRepair.cronBindingRenameProofs;
    if (authRepair.changes.length > 0) {
      ctx.configResult.pendingChangePanels = [
        ...(ctx.configResult.pendingChangePanels ?? []),
        authRepair.changes.join("\n"),
      ];
    }
  }
  const migrationContext = () => ({
    cfg: ctx.cfg,
    ...(ctx.env ? { env: ctx.env } : {}),
    prompter: ctx.prompter,
    runtime: ctx.runtime,
    reportFindings: (findings: readonly HealthFinding[], warnings?: readonly string[]) => {
      if (findings.length > 0 || warnings?.length) {
        ctx.retirementOnly = false;
      }
      recordDoctorHealthWarnings(ctx, warnings ? [] : findings, warnings);
      renderStructuredHealthFindings(ctx, findings);
    },
  });
  if (await maybeMigrateLegacyPluginModelCatalogs(migrationContext())) {
    ctx.retirementOnly = false;
  }
  const modelsBeforeRepair = ctx.cfg.agents?.defaults?.models;
  const legacyOAuthRepair = await maybeRepairLegacyOAuthProfileIds(ctx.cfg, ctx.prompter);
  if (
    legacyOAuthRepair.config !== ctx.cfg ||
    legacyOAuthRepair.retiredProfileCleanupPlans.length > 0 ||
    legacyOAuthRepair.findings.length > 0
  ) {
    ctx.retirementOnly = false;
  }
  recordDoctorHealthWarnings(ctx, legacyOAuthRepair.findings);
  renderStructuredHealthFindings(ctx, legacyOAuthRepair.findings);
  ctx.cfg = legacyOAuthRepair.config;
  if (legacyOAuthRepair.retiredProfileCleanupPlans.length > 0) {
    ctx.configResult.retiredAuthProfileCleanupPlans = [
      ...(ctx.configResult.retiredAuthProfileCleanupPlans ?? []),
      ...legacyOAuthRepair.retiredProfileCleanupPlans,
    ];
  }
  if (!isDeepStrictEqual(modelsBeforeRepair, ctx.cfg.agents?.defaults?.models)) {
    ctx.configResult.explicitSetPaths = [
      ...(ctx.configResult.explicitSetPaths ?? []),
      ["agents", "defaults", "models"],
    ];
  }
  const { maybeMigrateModelCatalogCredentials } =
    await import("../commands/doctor-model-catalog-credentials.js");
  const credentials = await maybeMigrateModelCatalogCredentials(migrationContext());
  if (credentials.detected > 0 || credentials.migrated > 0 || credentials.removed > 0) {
    ctx.retirementOnly = false;
  }
  let authProfileHealthReady = true;
  if (
    ctx.configResult.retiredAuthProfileCleanupPlans?.length ||
    ctx.configResult.openAICodexAuthProfileIdMap?.size
  ) {
    ctx.retirementOnly = false;
    const { runRetiredAuthProfileCleanup, runWriteConfigHealth } =
      await import("./doctor-health-contribution-runners.config.js");
    const persisted = await runWriteConfigHealth(ctx, { runPostWriteRepairs: false });
    authProfileHealthReady =
      persisted && !ctx.configWriteRefusal && isDeepStrictEqual(ctx.cfg, ctx.cfgForPersistence);
    if (authProfileHealthReady) {
      await runRetiredAuthProfileCleanup(ctx);
    }
  }
  ctx.authProfileHealthReady = authProfileHealthReady;
  ctx.gatewayDetails = buildGatewayConnectionDetails({ config: ctx.cfg });
  if (ctx.gatewayDetails.remoteFallbackNote) {
    ctx.retirementOnly = false;
    const findings: HealthFinding[] = [
      {
        checkId: "core/doctor/gateway-remote-config",
        severity: "warning",
        category: "fix-now",
        message:
          "Gateway remote mode is configured without a remote Gateway URL; Doctor fell back to the local address.",
        fixHint:
          "Set gateway.remote.url to your remote Gateway address, or set gateway.mode=local if this host owns the Gateway. Run openclaw gateway status after correcting the configuration.",
        docsUrl: "https://docs.openclaw.ai/gateway/remote",
      },
    ];
    recordDoctorHealthWarnings(ctx, [], [ctx.gatewayDetails.remoteFallbackNote]);
    renderStructuredHealthFindings(ctx, findings);
  }
}

export async function runAuthProfileDiagnostics(ctx: DoctorHealthFlowContext): Promise<void> {
  const {
    inspectAuthProfileHealth,
    collectCopilotAmbientTokenFindings,
    collectLegacyCodexProviderOverrideFindings,
    collectSharedAuthStoreFindings,
  } = await import("../commands/doctor-auth.js");
  if (ctx.authProfileHealthReady !== false) {
    renderStructuredHealthFindings(
      ctx,
      await inspectAuthProfileHealth({
        cfg: ctx.cfg,
        prompter: ctx.prompter,
        allowKeychainPrompt: ctx.options.nonInteractive !== true && process.stdin.isTTY,
      }),
    );
  }
  renderStructuredHealthFindings(ctx, await collectLegacyCodexProviderOverrideFindings(ctx.cfg));
  renderStructuredHealthFindings(ctx, await collectSharedAuthStoreFindings(ctx.env));
  renderStructuredHealthFindings(ctx, await collectCopilotAmbientTokenFindings(ctx.cfg, ctx.env));
}
