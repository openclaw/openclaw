import { isDeepStrictEqual } from "node:util";
import { collectConfiguredModelRefs } from "@openclaw/model-catalog-core/configured-model-refs";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { OpenClawConfig } from "./types.openclaw.js";

const log = createSubsystemLogger("config/billing-route");

type ModelRouteFields = Partial<Record<"model" | "models" | "subagents" | "heartbeat", unknown>>;
const pickModelRouteKeys = (value: ModelRouteFields | undefined) => [
  value?.model,
  value?.models,
  value?.subagents,
  value?.heartbeat,
];

/**
 * The config inputs a billing route depends on: model selections, provider connections, and
 * `auth.profiles`/`auth.order`. Workspace, tools, and identity edits are not.
 */
function billingRouteInputs(cfg: OpenClawConfig) {
  return {
    models: cfg.models,
    auth: cfg.auth,
    // A required cloud worker profile forces the embedded runtime for every model.
    requiredProfile: cfg.cloudWorkers?.requiredProfile,
    defaults: pickModelRouteKeys(cfg.agents?.defaults),
    entries: Object.entries(cfg.agents?.entries ?? {}).map(([id, entry]) => [
      id,
      pickModelRouteKeys(entry),
    ]),
    refs: collectConfiguredModelRefs(cfg),
  };
}

export async function captureBillingRoutesBeforeAuthStoreWrite(
  cfg: OpenClawConfig,
  agentId?: string,
) {
  try {
    const [{ collectModelBillingRoutes }, { getCurrentPluginMetadataSnapshot }] = await Promise.all(
      [
        import("../commands/doctor/shared/model-billing-route-migration.js"),
        import("../plugins/current-plugin-metadata-snapshot.js"),
      ],
    );
    return await collectModelBillingRoutes({
      cfg,
      agentId,
      metadataSnapshot: getCurrentPluginMetadataSnapshot({ config: cfg }),
    });
  } catch (error) {
    log.warn(`billing route comparison skipped: ${String(error)}`);
    return undefined;
  }
}

type CapturedBillingRoutes = NonNullable<
  Awaited<ReturnType<typeof captureBillingRoutesBeforeAuthStoreWrite>>
>;

/**
 * Names and logs the model consumers whose billing route (API key, subscription, or a CLI
 * runtime's own login) a committed config or auth-store write moved. Auth-store writes
 * can move a route without a config change, so they supply the pre-write routes.
 * Advisory: the write already succeeded, so a comparison failure is logged and returns none.
 */
export async function reportCommittedBillingRouteChanges(params: {
  before: OpenClawConfig;
  after: OpenClawConfig;
  authStoreChange?: { before: CapturedBillingRoutes; profileId?: string; agentId?: string };
}): Promise<string[]> {
  const { before, after } = params;
  try {
    // Most writes touch no model or credential input; skip the auth-store reads for them.
    if (
      !params.authStoreChange &&
      isDeepStrictEqual(billingRouteInputs(before), billingRouteInputs(after))
    ) {
      return [];
    }
    // Lazy: the comparator and plugin metadata pull the agent auth, model and plugin stack,
    // which config writes that touch no route input (and config readers) must not load.
    const [{ collectModelBillingRouteMigrationWarnings }, { getCurrentPluginMetadataSnapshot }] =
      await Promise.all([
        import("../commands/doctor/shared/model-billing-route-migration.js"),
        import("../plugins/current-plugin-metadata-snapshot.js"),
      ]);
    const warnings = await collectModelBillingRouteMigrationWarnings({
      before,
      after,
      authStoreChange: params.authStoreChange,
      // The published snapshot can predate this write's plugin changes; a write that also
      // installs or removes a provider plugin may compare that provider's refs without it.
      metadataSnapshot: getCurrentPluginMetadataSnapshot({ config: after }),
    });
    for (const warning of warnings) {
      log.warn(warning);
    }
    return warnings;
  } catch (error) {
    log.warn(`billing route comparison skipped: ${String(error)}`);
    return [];
  }
}
