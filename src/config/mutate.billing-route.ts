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

function billingRouteInputs(cfg: OpenClawConfig) {
  return {
    models: cfg.models,
    auth: cfg.auth,
    requiredProfile: cfg.cloudWorkers?.requiredProfile,
    defaults: pickModelRouteKeys(cfg.agents?.defaults),
    entries: Object.entries(cfg.agents?.entries ?? {}).map(([id, entry]) => [
      id,
      pickModelRouteKeys(entry),
    ]),
    refs: collectConfiguredModelRefs(cfg),
  };
}

export async function captureBillingRoutesBeforeAuthStoreWrite(cfg: OpenClawConfig) {
  try {
    const [{ collectModelBillingRoutes }, { getCurrentPluginMetadataSnapshot }] = await Promise.all(
      [
        import("../commands/doctor/shared/model-billing-route-migration.js"),
        import("../plugins/current-plugin-metadata-snapshot.js"),
      ],
    );
    return await collectModelBillingRoutes({
      cfg,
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

export async function reportCommittedBillingRouteChanges(params: {
  before: OpenClawConfig;
  after: OpenClawConfig;
  authStoreChange?: { before: CapturedBillingRoutes; profileId?: string };
}): Promise<string[]> {
  const { before, after } = params;
  try {
    if (
      !params.authStoreChange &&
      isDeepStrictEqual(billingRouteInputs(before), billingRouteInputs(after))
    ) {
      return [];
    }
    const [{ collectModelBillingRouteMigrationWarnings }, { getCurrentPluginMetadataSnapshot }] =
      await Promise.all([
        import("../commands/doctor/shared/model-billing-route-migration.js"),
        import("../plugins/current-plugin-metadata-snapshot.js"),
      ]);
    const warnings = await collectModelBillingRouteMigrationWarnings({
      before,
      after,
      authStoreChange: params.authStoreChange,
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
