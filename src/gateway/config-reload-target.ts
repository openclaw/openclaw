import { isDeepStrictEqual } from "node:util";
import {
  copyConfigResolutionFacts,
  serializeConfigResolutionFacts,
} from "../config/resolution-facts.js";
import {
  hashRuntimeConfigValue,
  type resolveConfigWriteFollowUp,
} from "../config/runtime-snapshot.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../config/types.openclaw.js";
import { withPluginInstallRecords } from "../plugins/installed-plugin-index-records.js";
import { diffConfigPaths, diffGatewayReloadPaths } from "./config-diff.js";
import { candidateApplications } from "./config-reload-candidates.js";
import {
  buildGatewayReloadPlan,
  isNoopGatewayReloadPlan,
  listConfigReloadRefinementPrefixes,
  resolvePluginInstallReloadMetadata,
  type GatewayReloadPlan,
} from "./config-reload-plan.js";
import type { GatewayHotReloadApplication } from "./config-reload-status.types.js";
import type {
  GatewayConfigReloadCandidate,
  GatewayConfigReloaderOptions,
  PluginInstallRecords,
} from "./config-reload.types.js";

// Only independent core sections are eligible. Their effective plan must also
// require no actions (for example, changing a Talk capability owner is not a no-op).
const INDEPENDENT_NOOP_SECTIONS = ["meta", "logging", "talk", "tui", "ui"] as const;

function projectIndependentConfigEdit(
  applied: OpenClawConfig,
  deferred: OpenClawConfig,
  next: OpenClawConfig,
  appliedRuntime: OpenClawConfig,
  nextRuntime: OpenClawConfig,
) {
  const live: Readonly<Record<string, unknown>> = applied;
  const before: Readonly<Record<string, unknown>> = deferred;
  const after: Readonly<Record<string, unknown>> = next;
  const sections: (typeof INDEPENDENT_NOOP_SECTIONS)[number][] = [];
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (isDeepStrictEqual(before[key], after[key])) {
      continue;
    }
    const section = INDEPENDENT_NOOP_SECTIONS.find((allowed) => allowed === key);
    if (!section || !isDeepStrictEqual(live[section], before[section])) {
      return undefined;
    }
    sections.push(section);
  }
  if (
    !sections.length ||
    !isDeepStrictEqual(
      serializeConfigResolutionFacts(applied),
      serializeConfigResolutionFacts(next),
    ) ||
    !isDeepStrictEqual(
      serializeConfigResolutionFacts(appliedRuntime),
      serializeConfigResolutionFacts(nextRuntime),
    )
  ) {
    return undefined;
  }
  const project = (base: OpenClawConfig, candidate: OpenClawConfig) => {
    const result = { ...base };
    const fields: Record<string, unknown> = result;
    const candidateFields: Readonly<Record<string, unknown>> = candidate;
    for (const key of sections) {
      delete fields[key];
      if (Object.hasOwn(candidateFields, key)) {
        fields[key] = candidateFields[key];
      }
    }
    copyConfigResolutionFacts(candidate, result);
    return result;
  };
  return {
    sourceConfig: project(applied, next),
    runtimeConfig: project(appliedRuntime, nextRuntime),
  };
}

export async function prepareConfigReloadTarget(params: {
  opts: Pick<
    GatewayConfigReloaderOptions,
    "prepareConfigCandidate" | "hasOutstandingGatewayRestart"
  >;
  sourceSnapshot: ConfigFileSnapshot;
  candidate: GatewayConfigReloadCandidate | null | undefined;
  deferred: { snapshot: ConfigFileSnapshot } | undefined;
  followUp: ReturnType<typeof resolveConfigWriteFollowUp>;
  currentConfig: OpenClawConfig;
  currentCompareConfig: OpenClawConfig;
  currentRuntimeEnvSourceConfig: OpenClawConfig;
}) {
  const {
    opts,
    sourceSnapshot,
    candidate,
    deferred,
    followUp,
    currentConfig,
    currentCompareConfig,
    currentRuntimeEnvSourceConfig,
  } = params;
  const {
    config: candidateRuntimeConfig = sourceSnapshot.config,
    compareConfig: candidateSourceConfig = sourceSnapshot.sourceConfig,
    preparedCandidate: preflightCandidate,
    runtimeRefresh,
  } = candidate ?? {};
  const projected =
    deferred &&
    followUp.mode === "auto" &&
    !runtimeRefresh?.includeAuthStoreRefs &&
    !runtimeRefresh?.requireImmediateApplication &&
    !opts.hasOutstandingGatewayRestart?.() &&
    !candidateApplications(candidate).some(
      (claim) => claim.prepare || claim.requireImmediateApplication,
    )
      ? projectIndependentConfigEdit(
          currentRuntimeEnvSourceConfig,
          deferred.snapshot.sourceConfig,
          candidateSourceConfig,
          currentConfig,
          candidateRuntimeConfig,
        )
      : undefined;
  // Reprepare against the current env owner. Do not prepare or publish the
  // deferred plugin's configuration as part of this independent edit.
  const prepareCandidate = (runtimeConfig: OpenClawConfig, sourceConfig: OpenClawConfig) =>
    opts.prepareConfigCandidate?.({
      runtimeConfig,
      sourceConfig,
      previousSourceConfig: currentRuntimeEnvSourceConfig,
    });
  const diffCompare = (config: OpenClawConfig) =>
    diffGatewayReloadPaths(currentCompareConfig, config, listConfigReloadRefinementPrefixes());
  const preparedProjection = projected
    ? await prepareCandidate(projected.runtimeConfig, projected.sourceConfig)
    : undefined;
  const projectionPaths = projected
    ? diffCompare(preparedProjection?.compareConfig ?? projected.sourceConfig)
    : [];
  const independent =
    projected &&
    projectionPaths.length > 0 &&
    isNoopGatewayReloadPlan(buildGatewayReloadPlan(projectionPaths))
      ? projected
      : undefined;
  const nextSourceConfig = independent?.sourceConfig ?? candidateSourceConfig;
  const preparedCandidate = independent
    ? preparedProjection
    : opts.prepareConfigCandidate
      ? await prepareCandidate(candidateRuntimeConfig, nextSourceConfig)
      : preflightCandidate;
  const nextConfig =
    preparedCandidate?.runtimeConfig ?? independent?.runtimeConfig ?? candidateRuntimeConfig;
  const nextCompareConfig = preparedCandidate?.compareConfig ?? nextSourceConfig;
  const nextConfigRevisionHash = hashRuntimeConfigValue(nextSourceConfig);
  return {
    independent,
    preparedCandidate,
    nextConfig,
    nextSourceConfig,
    nextCompareConfig,
    nextConfigRevisionHash,
    projectionPaths,
    diffCompare,
  };
}

export function resolveConfigReloadDelta(
  target: Awaited<ReturnType<typeof prepareConfigReloadTarget>>,
  currentConfig: OpenClawConfig,
  currentCompareConfig: OpenClawConfig,
  currentPluginInstallRecords: PluginInstallRecords,
  nextPluginInstallRecords: PluginInstallRecords,
) {
  const { independent, projectionPaths, diffCompare, nextConfig, nextCompareConfig } = target;
  const configChangedPaths = independent ? projectionPaths : diffCompare(nextCompareConfig);
  const configInstallMetadata = resolvePluginInstallReloadMetadata(
    currentCompareConfig,
    nextCompareConfig,
  );
  const previousPluginInstallConfig = withPluginInstallRecords({}, currentPluginInstallRecords);
  const nextPluginInstallConfig = withPluginInstallRecords({}, nextPluginInstallRecords);
  const pluginInstallRecordChangedPaths = diffConfigPaths(
    previousPluginInstallConfig,
    nextPluginInstallConfig,
  );
  const installMetadata = resolvePluginInstallReloadMetadata(
    previousPluginInstallConfig,
    nextPluginInstallConfig,
  );
  // Refined paths select reload actions. Adding an empty parent (e.g. approvals: {})
  // can select none but still needs a snapshot commit and config.changed notification.
  const structuralPaths = configChangedPaths.length
    ? []
    : diffConfigPaths(currentCompareConfig, nextCompareConfig);
  const changedPaths = [
    ...configChangedPaths,
    ...structuralPaths,
    ...pluginInstallRecordChangedPaths,
  ];
  const buildPlan = (pluginLifecycle: GatewayReloadPlan["pluginLifecycle"]) =>
    buildGatewayReloadPlan(changedPaths, {
      pluginLifecycle,
      noopPaths: [
        ...structuralPaths,
        ...configInstallMetadata.noopPaths,
        ...installMetadata.noopPaths,
      ],
      forceChangedPaths: [
        ...configInstallMetadata.forceChangedPaths,
        ...installMetadata.forceChangedPaths,
      ],
      candidateConfig: nextConfig,
      previousConfig: currentConfig,
      previousCompareConfig: currentCompareConfig,
      candidateCompareConfig: nextCompareConfig,
    });
  return { changedPaths, buildPlan };
}

export function settleIndependentConfigApplications(
  candidate: GatewayConfigReloadCandidate | null | undefined,
  nextSourceConfig: OpenClawConfig,
  applicationStatus: void | GatewayHotReloadApplication,
  reason: string,
) {
  const status =
    typeof applicationStatus === "object" ? applicationStatus.status : applicationStatus;
  for (const claim of candidateApplications(candidate)) {
    if (claim.isCarriedBy?.(nextSourceConfig)) {
      claim.settle(status ?? "applied");
    } else {
      claim.settle({
        status: "deferred",
        reason,
        appliesWhen: "After the retained plugin work finishes, or after a Gateway restart.",
      });
    }
  }
}
