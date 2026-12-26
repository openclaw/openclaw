import { isDeepStrictEqual } from "node:util";
import { resolveConfigWidePluginMetadataSnapshotAsync } from "../config/io.plugin-metadata.js";
import {
  copyConfigResolutionFacts,
  serializeConfigResolutionFacts,
} from "../config/resolution-facts.js";
import {
  hashRuntimeConfigValue,
  type resolveConfigWriteFollowUp,
} from "../config/runtime-snapshot.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../config/types.openclaw.js";
import { loadGatewayStartupPluginPlan } from "../plugins/gateway-startup-plugin-loader.js";
import { withPluginInstallRecords } from "../plugins/installed-plugin-index-records.js";
import { diffConfigPaths, diffGatewayConfigPaths } from "./config-diff.js";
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
import { resolveGatewayStartupPluginActivationConfig } from "./plugin-activation-runtime-config.js";

async function planGatewayPluginIds(
  runtimeConfig: OpenClawConfig,
  sourceConfig: OpenClawConfig,
  assertCurrent: () => void,
) {
  const env = process.env;
  const metadataSnapshot = await resolveConfigWidePluginMetadataSnapshotAsync({
    config: sourceConfig,
    env,
  });
  const config = await resolveGatewayStartupPluginActivationConfig({
    runtimeConfig,
    activationSourceConfig: sourceConfig,
    env,
    metadataSnapshot,
    assertCurrent,
  });
  return new Set(
    loadGatewayStartupPluginPlan({
      config,
      activationSourceConfig: sourceConfig,
      env,
      metadataSnapshot,
    }).pluginIds,
  );
}

const INDEPENDENT_NOOP_SECTIONS = ["meta", "logging", "talk", "tui", "ui"] as const;

function projectIndependentConfigEdit(
  applied: OpenClawConfig,
  snapshot: ConfigFileSnapshot,
  next: OpenClawConfig,
  appliedRuntime: OpenClawConfig,
  nextRuntime: OpenClawConfig,
  activationIds?: readonly string[],
  mixedEdit = false,
) {
  const deferred = snapshot.sourceConfig;
  if (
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
  if (activationIds) {
    const sourceConfig = projectPluginActivation(applied, deferred, next, activationIds, mixedEdit);
    const runtimeConfig =
      sourceConfig &&
      projectPluginActivation(
        appliedRuntime,
        snapshot.config,
        nextRuntime,
        activationIds,
        mixedEdit,
      );
    return sourceConfig && runtimeConfig ? { sourceConfig, runtimeConfig } : undefined;
  }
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
  if (!sections.length) {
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

function projectPluginActivation(
  applied: OpenClawConfig,
  deferred: OpenClawConfig,
  next: OpenClawConfig,
  ids: readonly string[],
  mixedEdit: boolean,
) {
  const entries = applied.plugins?.entries;
  const pending = deferred.plugins?.entries;
  const selected = next.plugins?.entries;
  if (!entries || !pending || !selected || !ids.length) {
    return undefined;
  }
  const otherIds = (config: OpenClawConfig) =>
    config.plugins?.allow?.filter((id) => !ids.includes(id)) ?? [];
  if (
    (!applied.plugins?.allow?.length && next.plugins?.allow?.length) ||
    !isDeepStrictEqual(otherIds(applied), otherIds(next))
  ) {
    return undefined;
  }
  const projected = { ...entries };
  const restored = { ...pending };
  const expected = { ...pending };
  let held = false;
  for (const [id, entry] of Object.entries(entries)) {
    if (isDeepStrictEqual(entry, pending[id])) {
      continue;
    }
    if (
      (!mixedEdit && ids.includes(id)) ||
      !pending[id] ||
      !isDeepStrictEqual(pending[id], selected[id]) ||
      !isDeepStrictEqual({ ...entry, config: undefined }, { ...pending[id], config: undefined })
    ) {
      return undefined;
    }
    restored[id] = entry;
    held ||= !ids.includes(id);
  }
  for (const id of ids) {
    const requested = selected[id];
    if (!requested?.enabled) {
      return undefined;
    }
    projected[id] = requested;
    expected[id] = requested;
  }
  if (
    !held ||
    !isDeepStrictEqual(
      { ...deferred, meta: undefined, plugins: { ...deferred.plugins, entries: restored } },
      { ...applied, meta: undefined },
    ) ||
    !isDeepStrictEqual(expected, selected)
  ) {
    return undefined;
  }
  const result = { ...next, plugins: { ...next.plugins, entries: projected } };
  copyConfigResolutionFacts(next, result);
  return result;
}

export async function prepareConfigReloadTarget(params: {
  assertCurrent: () => void;
  opts: Pick<
    GatewayConfigReloaderOptions,
    "prepareConfigCandidate" | "hasOutstandingGatewayRestart"
  >;
  sourceSnapshot: ConfigFileSnapshot;
  candidate: GatewayConfigReloadCandidate | null | undefined;
  deferred: { snapshot: ConfigFileSnapshot } | undefined;
  activationIds?: readonly string[];
  mixedEdit?: boolean;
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
    activationIds,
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
  const canProject =
    deferred &&
    followUp.mode === "auto" &&
    !runtimeRefresh?.includeAuthStoreRefs &&
    !runtimeRefresh?.requireImmediateApplication &&
    !opts.hasOutstandingGatewayRestart?.() &&
    !candidateApplications(candidate).some(
      (claim) => claim.prepare || claim.requireImmediateApplication,
    );
  const projected =
    canProject && deferred
      ? projectIndependentConfigEdit(
          currentRuntimeEnvSourceConfig,
          deferred.snapshot,
          candidateSourceConfig,
          currentConfig,
          candidateRuntimeConfig,
          activationIds,
          params.mixedEdit,
        )
      : undefined;
  const prepareCandidate = (runtimeConfig: OpenClawConfig, sourceConfig: OpenClawConfig) =>
    opts.prepareConfigCandidate?.({
      runtimeConfig,
      sourceConfig,
      previousSourceConfig: currentRuntimeEnvSourceConfig,
      assertCurrent: params.assertCurrent,
    });
  const diffCompare = (config: OpenClawConfig) =>
    diffGatewayConfigPaths(currentCompareConfig, config, listConfigReloadRefinementPrefixes());
  const preparedProjection = projected
    ? await prepareCandidate(projected.runtimeConfig, projected.sourceConfig)
    : undefined;
  const projection = projected
    ? diffCompare(preparedProjection?.compareConfig ?? projected.sourceConfig)
    : undefined;
  const independent =
    projected &&
    projection &&
    (!params.mixedEdit || projection.reloadPaths.length > 0) &&
    (activationIds
      ? projection.reloadPaths.every(
          (path) =>
            path === "plugins.allow" ||
            path.startsWith("meta.") ||
            activationIds.some(
              (id) => path === `plugins.entries.${id}` || path.startsWith(`plugins.entries.${id}.`),
            ),
        )
      : projection.reloadPaths.length > 0 &&
        isNoopGatewayReloadPlan(buildGatewayReloadPlan(projection.reloadPaths)))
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
    configPaths: independent && projection ? projection : diffCompare(nextCompareConfig),
  };
}

export function resolveConfigReloadDelta(
  target: Awaited<ReturnType<typeof prepareConfigReloadTarget>>,
  currentConfig: OpenClawConfig,
  currentCompareConfig: OpenClawConfig,
  currentPluginInstallRecords: PluginInstallRecords,
  nextPluginInstallRecords: PluginInstallRecords,
) {
  const { configPaths, nextConfig, nextCompareConfig } = target;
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
  const changedPaths = [...configPaths.changedPaths, ...pluginInstallRecordChangedPaths];
  const buildPlan = async (
    pluginLifecycle: GatewayReloadPlan["pluginLifecycle"],
    assertCurrent: () => void,
  ) => {
    const plan = buildGatewayReloadPlan(
      [...configPaths.reloadPaths, ...pluginInstallRecordChangedPaths],
      {
        pluginLifecycle,
        noopPaths: [...configInstallMetadata.noopPaths, ...installMetadata.noopPaths],
        forceChangedPaths: [
          ...configInstallMetadata.forceChangedPaths,
          ...installMetadata.forceChangedPaths,
        ],
        candidateConfig: nextConfig,
        previousConfig: currentConfig,
        previousCompareConfig: currentCompareConfig,
        candidateCompareConfig: nextCompareConfig,
      },
    );
    if (plan.reloadPlugins || plan.restartGateway || changedPaths.length === 0) {
      return plan;
    }
    const previousIds = await planGatewayPluginIds(
      currentConfig,
      currentCompareConfig,
      assertCurrent,
    );
    const nextIds = await planGatewayPluginIds(nextConfig, nextCompareConfig, assertCurrent);
    const movedIds = [
      ...[...previousIds].filter((id) => !nextIds.has(id)),
      ...[...nextIds].filter((id) => !previousIds.has(id)),
    ];
    if (movedIds.length > 0) {
      plan.reloadPlugins = true;
      plan.reloadPluginIds = new Set([...(plan.reloadPluginIds ?? []), ...movedIds]);
    }
    return plan;
  };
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
