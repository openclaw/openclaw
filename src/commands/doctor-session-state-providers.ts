import { asOptionalObjectRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString as normalizeString } from "@openclaw/normalization-core/string-coerce";
import { normalizeStringEntriesLower } from "@openclaw/normalization-core/string-normalization";
import {
  normalizeOptionalAgentRuntimeId,
  OPENCLAW_AGENT_RUNTIME_ID,
} from "../agents/agent-runtime-id.js";
import {
  resolveAgentModelFallbacksOverride,
  resolveAgentWorkspaceDir,
  tryResolveDefaultAgentId,
} from "../agents/agent-scope.js";
import { DEFAULT_PROVIDER } from "../agents/defaults.js";
import { resolveAgentHarnessPolicy } from "../agents/harness/policy.js";
import type { ModelRef } from "../agents/model-ref-shared.js";
import {
  buildAllowedModelSet,
  resolveConfiguredModelPolicyAllow,
  resolveModelRefWithConfiguredAliases,
} from "../agents/model-selection-shared.js";
import {
  modelKey,
  normalizeProviderId,
  parseModelRef,
  resolveDefaultModelForAgent,
} from "../agents/model-selection.js";
import { resolveChannelModelOverride } from "../channels/model-overrides.js";
import { resolveAgentModelFallbackValues } from "../config/model-input.js";
import type { SessionEntry } from "../config/sessions.js";
import { hasSessionActiveAutoModelFallback } from "../config/sessions/model-override-provenance.js";
import { applySessionEntryReplacements } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { updateLegacySessionStore } from "../infra/state-migrations.legacy-session-store.js";
import { readPluginDoctorContracts } from "../plugins/doctor-contract-registry.js";
import type { DoctorSessionRouteStateOwner } from "../plugins/doctor-session-route-state-owner-types.js";
import { prepareProviderModelPolicySurfaces } from "../plugins/provider-model-routes.js";
import { groupPluginRecords as groupRecords } from "../plugins/record-groups.js";
import { isValidAgentHarnessSessionStoreEntry } from "../sessions/agent-harness-session-key.js";
import { parseAgentSessionKey } from "../sessions/session-key-utils.js";
import { sessionDeliveryChannel, sessionDeliveryOrigin } from "../utils/delivery-context.read.js";
import type { DoctorPrompter } from "./doctor-prompter.js";
import { countLabel } from "./doctor-state-integrity-format.js";

function normalizeIdSet(values: readonly string[] | undefined): Set<string> {
  return new Set((values ?? []).map((value) => normalizeProviderId(value)));
}

function ownsPrefixedValue(prefixes: readonly string[], value: unknown): boolean {
  const normalized = normalizeString(value)?.toLowerCase();
  return normalized !== undefined && prefixes.some((prefix) => normalized.startsWith(prefix));
}

function repairExample(repair: DoctorSessionRouteStateRepair): string {
  return `${repair.key} (${repair.reasons.join(", ")})`;
}

function resolveSessionAgentId(
  cfg: OpenClawConfig,
  sessionKey: string,
  storeAgentId?: string,
): string | undefined {
  return parseAgentSessionKey(sessionKey)?.agentId ?? storeAgentId ?? tryResolveDefaultAgentId(cfg);
}

function resolveConfiguredDoctorSessionStateRoute(params: {
  agentId: string;
  cfg: OpenClawConfig;
  sessionKey: string;
}) {
  const { agentId } = params;
  const primary = resolveDefaultModelForAgent({ cfg: params.cfg, agentId });
  const defaultProvider = primary?.provider ?? DEFAULT_PROVIDER;
  const configuredModelRefs = new Set(primary ? [modelKey(primary.provider, primary.model)] : []);
  const fallbacks =
    resolveAgentModelFallbacksOverride(params.cfg, agentId) ??
    resolveAgentModelFallbackValues(params.cfg.agents?.defaults?.model);
  for (const fallback of fallbacks) {
    const parsed = parseModelRef(fallback, defaultProvider, {
      allowManifestNormalization: false,
      allowPluginNormalization: false,
    });
    if (parsed) {
      configuredModelRefs.add(modelKey(parsed.provider, parsed.model));
    }
  }
  const runtime = primary
    ? resolveAgentHarnessPolicy({
        provider: primary.provider,
        modelId: primary.model,
        config: params.cfg,
        agentId,
        sessionKey: params.sessionKey,
      }).runtime
    : OPENCLAW_AGENT_RUNTIME_ID;
  return {
    primary,
    defaultProvider,
    configuredModelRefs: [...configuredModelRefs],
    modelPolicy:
      resolveConfiguredModelPolicyAllow({ cfg: params.cfg, agentId }).configPath === null
        ? undefined
        : buildAllowedModelSet({
            cfg: params.cfg,
            catalog: [],
            agentId,
            defaultProvider,
            defaultModel: primary,
          }),
    runtime,
  };
}

function entryMayContainPluginSessionRouteState(
  sessionKey: string,
  entry: SessionEntry,
): entry is SessionEntry & Record<string, unknown> {
  if (isValidAgentHarnessSessionStoreEntry(sessionKey, entry)) {
    return false;
  }
  if (!isRecord(entry)) {
    return false;
  }
  const record = entry;
  return (
    normalizeString(record.providerOverride) !== undefined ||
    normalizeString(record.modelOverride) !== undefined ||
    normalizeString(record.modelOverrideSource) !== undefined ||
    record.liveModelSwitchPending !== undefined ||
    normalizeString(record.modelProvider) !== undefined ||
    normalizeString(record.model) !== undefined ||
    normalizeString(record.agentHarnessId) !== undefined ||
    normalizeString(record.agentRuntimeOverride) !== undefined ||
    record.cliSessionBindings !== undefined ||
    record.cliSessionIds !== undefined ||
    normalizeString(record.claudeCliSessionId) !== undefined ||
    normalizeString(record.authProfileOverride) !== undefined ||
    normalizeString(record.authProfileOverrideSource) !== undefined
  );
}

type DoctorSessionRouteState = ReturnType<typeof resolveConfiguredDoctorSessionStateRoute>;

type DoctorSessionRouteStateRepair = {
  key: string;
  ownerLabel: string;
  reasons: string[];
  pinnedRuntimeKeys: string[];
  cliSessionKeys: string[];
  staleAutoFallbackPrimary?: ModelRef;
};

type DoctorSessionRouteStateManualReview = {
  ownerLabel: string;
  message: string;
};

type DoctorSessionRouteStateScan = {
  repairs: DoctorSessionRouteStateRepair[];
  manualReview: DoctorSessionRouteStateManualReview[];
};

type DoctorSessionRouteEntryScan = {
  repair?: DoctorSessionRouteStateRepair;
  manualReview?: DoctorSessionRouteStateManualReview;
};

function resolvePersistedOverrideModelRef(params: {
  defaultProvider: string;
  overrideProvider?: unknown;
  overrideModel?: unknown;
}): ReturnType<typeof parseModelRef> {
  const overrideModel = normalizeString(params.overrideModel);
  if (!overrideModel) {
    return null;
  }
  const overrideProvider = normalizeString(params.overrideProvider);
  return parseModelRef(
    overrideProvider ? `${overrideProvider}/${overrideModel}` : overrideModel,
    params.defaultProvider,
    { allowManifestNormalization: false, allowPluginNormalization: false },
  );
}

function addReason(reasons: string[], reason: string) {
  if (!reasons.includes(reason)) {
    reasons.push(reason);
  }
}

function hasOwnedCliSession(params: {
  entry: Record<string, unknown>;
  cliSessionKeys: readonly string[];
}): boolean {
  const bindings = [params.entry.cliSessionBindings, params.entry.cliSessionIds].map(
    asOptionalObjectRecord,
  );
  return params.cliSessionKeys.some(
    (key) =>
      (key === "claude-cli" && normalizeString(params.entry.claudeCliSessionId) !== undefined) ||
      bindings.some((value) => value && key in value && value[key] !== undefined),
  );
}

function modelRefKey(provider: string, model: string): string {
  return modelKey(provider, model).toLowerCase();
}

function scanEntryForOwner(params: {
  key: string;
  entry: Record<string, unknown>;
  owner: DoctorSessionRouteStateOwner;
  route: DoctorSessionRouteState;
  effectivePrimary?: ModelRef;
  effectiveRuntime: string;
  hasChannelOverride: boolean;
  staleAutoFallback: boolean;
}): DoctorSessionRouteEntryScan {
  if (params.entry.modelSelectionLocked === true) {
    return {};
  }
  const providerIds = normalizeIdSet(params.owner.providerIds);
  const runtimeIds = normalizeIdSet(params.owner.runtimeIds);
  const cliSessionKeys = [...normalizeIdSet(params.owner.cliSessionKeys)];
  const authProfilePrefixes = normalizeStringEntriesLower(params.owner.authProfilePrefixes);
  const routeAllowsOwnerRuntime = runtimeIds.has(normalizeProviderId(params.effectiveRuntime));
  const routeAllowsOwner =
    routeAllowsOwnerRuntime ||
    (params.effectivePrimary !== undefined &&
      providerIds.has(normalizeProviderId(params.effectivePrimary.provider))) ||
    params.route.configuredModelRefs.some((ref) => {
      const slash = ref.indexOf("/");
      return slash > 0 && providerIds.has(normalizeProviderId(ref.slice(0, slash)));
    });
  const reasons: string[] = [];
  const pinnedRuntimeKeys: string[] = [];
  const directOverride = resolvePersistedOverrideModelRef({
    defaultProvider: params.route.defaultProvider,
    overrideProvider: params.entry.providerOverride,
    overrideModel: params.entry.modelOverride,
  });
  const directOverrideKey = directOverride
    ? modelRefKey(directOverride.provider, directOverride.model)
    : undefined;
  const directOverrideIsOwned =
    directOverride !== null && providerIds.has(normalizeProviderId(directOverride.provider));
  const effectivePrimaryKey = params.effectivePrimary
    ? modelRefKey(params.effectivePrimary.provider, params.effectivePrimary.model)
    : undefined;
  const directOverrideIsConfigured =
    directOverrideKey !== undefined &&
    (directOverrideKey === effectivePrimaryKey ||
      params.route.configuredModelRefs.some((ref) => ref.toLowerCase() === directOverrideKey));
  const rawOverrideSource = params.entry.modelOverrideSource;
  const directOverrideSource =
    rawOverrideSource === "user"
      ? "user"
      : rawOverrideSource === "auto"
        ? "auto"
        : params.entry.modelOverride
          ? "legacy"
          : undefined;
  const activeFallback =
    (directOverrideSource === "auto" || directOverrideSource === "legacy") &&
    hasSessionActiveAutoModelFallback({
      providerOverride: normalizeString(params.entry.providerOverride),
      modelOverride: normalizeString(params.entry.modelOverride),
      modelOverrideSource: "auto",
      modelOverrideFallbackOriginProvider: normalizeString(
        params.entry.modelOverrideFallbackOriginProvider,
      ),
      modelOverrideFallbackOriginModel: normalizeString(
        params.entry.modelOverrideFallbackOriginModel,
      ),
    });
  const legacyAutoFallback = directOverrideSource === "legacy" && activeFallback;

  if (directOverrideIsOwned && !directOverrideIsConfigured) {
    if (directOverrideSource === "auto") {
      const matchingChannelFallback =
        params.hasChannelOverride && activeFallback && !params.staleAutoFallback;
      if (
        !matchingChannelFallback &&
        (activeFallback || !params.route.modelPolicy?.allows(directOverride))
      ) {
        addReason(reasons, "auto model override");
      }
    } else if (!legacyAutoFallback && !routeAllowsOwner) {
      return {
        manualReview: {
          ownerLabel: params.owner.label,
          message: `${params.key} (${modelRefKey(directOverride.provider, directOverride.model)}, ${
            directOverrideSource === "user" ? "user" : "legacy"
          })`,
        },
      };
    }
  }

  const explicitOwnedOverride =
    directOverrideIsOwned &&
    directOverrideSource !== undefined &&
    directOverrideSource !== "auto" &&
    !legacyAutoFallback;
  if (!routeAllowsOwnerRuntime && !explicitOwnedOverride) {
    for (const key of ["agentHarnessId", "agentRuntimeOverride"]) {
      if (
        key === "agentRuntimeOverride" &&
        params.entry.agentRuntimeOverrideSource === "user" &&
        routeAllowsOwner
      ) {
        continue;
      }
      const runtime = normalizeString(params.entry[key]);
      if (runtime && runtimeIds.has(normalizeProviderId(runtime))) {
        addReason(reasons, "pinned runtime");
        pinnedRuntimeKeys.push(key);
      }
    }
  }
  if (!routeAllowsOwner && !explicitOwnedOverride) {
    const runtimeRef = resolvePersistedOverrideModelRef({
      defaultProvider: "",
      overrideProvider: params.entry.modelProvider,
      overrideModel: params.entry.model,
    });
    if (runtimeRef && providerIds.has(normalizeProviderId(runtimeRef.provider))) {
      addReason(reasons, "runtime model state");
    }
    if (hasOwnedCliSession({ entry: params.entry, cliSessionKeys })) {
      addReason(reasons, "CLI session binding");
    }
    if (
      params.entry.authProfileOverrideSource === "auto" &&
      ownsPrefixedValue(authProfilePrefixes, params.entry.authProfileOverride)
    ) {
      addReason(reasons, "auto auth profile override");
    }
  }

  if (reasons.length === 0) {
    return {};
  }
  return {
    repair: {
      key: params.key,
      ownerLabel: params.owner.label,
      reasons,
      pinnedRuntimeKeys,
      cliSessionKeys,
    },
  };
}

function resolveSessionPrimaryForDoctor(params: {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  entry: SessionEntry & Record<string, unknown>;
  route: DoctorSessionRouteState;
}): { primary: ModelRef | undefined; fromChannelOverride: boolean } {
  if (params.cfg.channels?.modelByChannel) {
    const origin = sessionDeliveryOrigin(params.entry);
    const channelOverride = resolveChannelModelOverride({
      cfg: params.cfg,
      channel:
        sessionDeliveryChannel(params.entry) ??
        normalizeString(params.entry.channel) ??
        normalizeString(params.entry.lastChannel),
      groupId: params.entry.groupId,
      groupChatType: params.entry.chatType ?? origin?.chatType,
      groupChannel: params.entry.groupChannel,
      groupSubject: params.entry.subject,
      parentSessionKey: params.entry.parentSessionKey ?? params.sessionKey,
      directUserIds: [origin?.nativeDirectUserId, origin?.from, origin?.to],
    });
    if (channelOverride) {
      return {
        primary: resolveModelRefWithConfiguredAliases({
          cfg: params.cfg,
          agentId: params.agentId,
          raw: channelOverride.model,
          defaultProvider: params.route.defaultProvider,
          allowPluginNormalization: false,
        })?.ref,
        fromChannelOverride: true,
      };
    }
  }
  return { primary: params.route.primary, fromChannelOverride: false };
}

function hasStaleAutoFallbackPin(
  entry: Record<string, unknown>,
  primary: ModelRef | undefined,
): boolean {
  if (!primary || entry.modelSelectionLocked === true) {
    return false;
  }
  const originProvider = normalizeString(entry.modelOverrideFallbackOriginProvider);
  const originModel = normalizeString(entry.modelOverrideFallbackOriginModel);
  if (!originProvider || !originModel) {
    return false;
  }
  const source = entry.modelOverrideSource;
  if (source !== undefined && source !== "auto") {
    return false;
  }
  const activeFallback = hasSessionActiveAutoModelFallback({
    providerOverride: normalizeString(entry.providerOverride),
    modelOverride: normalizeString(entry.modelOverride),
    modelOverrideSource: source,
    modelOverrideFallbackOriginProvider: originProvider,
    modelOverrideFallbackOriginModel: originModel,
  });
  return (
    activeFallback &&
    (normalizeProviderId(originProvider) !== normalizeProviderId(primary.provider) ||
      originModel !== primary.model)
  );
}

export async function preparePluginSessionStateDoctorScan(params: {
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
}): Promise<DoctorSessionRouteStateOwner[]> {
  const owners = await readPluginDoctorContracts({
    config: params.cfg,
    env: params.env,
    surface: "sessionRouteStateOwners",
  });
  await prepareProviderModelPolicySurfaces();
  return owners;
}

export function createPluginSessionStateDoctorScanner(params: {
  agentId?: string;
  cfg: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  owners: readonly DoctorSessionRouteStateOwner[];
}) {
  const repairs: DoctorSessionRouteStateRepair[] = [];
  const manualReview: DoctorSessionRouteStateManualReview[] = [];
  const routeByAgentId = new Map<string, DoctorSessionRouteState>();
  const explicitSelections = new Map<
    string,
    Array<{
      key: string;
      ownerLabel: string;
      model: ModelRef | null;
      runtime: string;
    }>
  >();
  const recordScan = (scan: DoctorSessionRouteEntryScan) => {
    if (scan.repair) {
      repairs.push(scan.repair);
    }
    if (scan.manualReview) {
      manualReview.push(scan.manualReview);
    }
  };
  return {
    scanEntry(key: string, entry: SessionEntry) {
      if (!entryMayContainPluginSessionRouteState(key, entry)) {
        return;
      }
      const agentId = resolveSessionAgentId(params.cfg, key, params.agentId);
      if (!agentId) {
        return;
      }
      let route = routeByAgentId.get(agentId);
      if (!route) {
        route = resolveConfiguredDoctorSessionStateRoute({
          agentId,
          cfg: params.cfg,
          sessionKey: key,
        });
        routeByAgentId.set(agentId, route);
      }
      const { primary: effectivePrimary, fromChannelOverride: hasChannelOverride } =
        resolveSessionPrimaryForDoctor({
          cfg: params.cfg,
          agentId,
          sessionKey: key,
          entry,
          route,
        });
      const effectiveRuntime =
        hasChannelOverride && effectivePrimary
          ? resolveAgentHarnessPolicy({
              provider: effectivePrimary.provider,
              modelId: effectivePrimary.model,
              config: params.cfg,
              agentId,
              sessionKey: key,
            }).runtime
          : route.runtime;
      const staleAutoFallback = hasStaleAutoFallbackPin(entry, effectivePrimary);
      let hasOwnerAutoModelRepair = false;
      let hasOwnerManualReview = false;
      for (const owner of params.owners) {
        const runtime = normalizeOptionalAgentRuntimeId(entry.agentRuntimeOverride);
        if (
          entry.modelOverrideSource === "user" &&
          runtime &&
          normalizeIdSet(owner.runtimeIds).has(normalizeProviderId(runtime))
        ) {
          const selections = explicitSelections.get(agentId) ?? [];
          selections.push({
            key,
            ownerLabel: owner.label,
            runtime,
            model: resolvePersistedOverrideModelRef({
              defaultProvider: route.defaultProvider,
              overrideProvider: entry.providerOverride,
              overrideModel: entry.modelOverride,
            }),
          });
          explicitSelections.set(agentId, selections);
        } else {
          const scan = scanEntryForOwner({
            key,
            entry,
            owner,
            route,
            effectivePrimary,
            effectiveRuntime,
            hasChannelOverride,
            staleAutoFallback,
          });
          if (scan.repair?.reasons.includes("auto model override")) {
            hasOwnerAutoModelRepair = true;
          }
          if (scan.manualReview) {
            hasOwnerManualReview = true;
          }
          recordScan(scan);
        }
      }
      if (
        !hasOwnerAutoModelRepair &&
        !hasOwnerManualReview &&
        staleAutoFallback &&
        effectivePrimary
      ) {
        repairs.push({
          key,
          ownerLabel: "automatic fallback",
          reasons: ["auto model override"],
          pinnedRuntimeKeys: [],
          cliSessionKeys: [],
          staleAutoFallbackPrimary: effectivePrimary,
        });
      }
    },
    async result() {
      if (explicitSelections.size === 0) {
        return { repairs, manualReview };
      }
      const [
        { resolveAgentRuntimePluginLoadPlan },
        { buildAgentHarnessSupportContext },
        { listCliRuntimeModelBackendBindings },
        { acquirePluginRegistryForInspection },
        { loadPluginMetadataSnapshot },
        { withPluginRuntimeRegistryScope },
      ] = await Promise.all([
        import("../agents/harness/runtime-plugin-load-plan.js"),
        import("../agents/harness/support.js"),
        import("../agents/cli-backends.js"),
        import("../plugins/loader.js"),
        import("../plugins/plugin-metadata-snapshot.js"),
        import("../plugins/runtime/gateway-request-scope.js"),
      ]);
      for (const [agentId, selections] of explicitSelections) {
        const workspaceDir = resolveAgentWorkspaceDir(params.cfg, agentId);
        const loadPlan = resolveAgentRuntimePluginLoadPlan({
          config: params.cfg,
          workspaceDir,
          purpose: "isolated-completion",
          selections: selections.flatMap(({ model, runtime }) =>
            model ? [{ provider: model.provider, modelId: model.model, runtime, agentId }] : [],
          ),
          metadataSnapshot: loadPluginMetadataSnapshot({
            config: params.cfg,
            workspaceDir,
            env: params.env,
          }),
        });
        const inspection = loadPlan.pluginIds?.length
          ? await acquirePluginRegistryForInspection({
              config: loadPlan.config ?? params.cfg,
              env: params.env,
              workspaceDir,
              onlyPluginIds: loadPlan.pluginIds,
            })
          : undefined;
        try {
          const cliBindings = inspection
            ? withPluginRuntimeRegistryScope(inspection.registry, () =>
                listCliRuntimeModelBackendBindings(),
              )
            : [];
          for (const selection of selections) {
            const model = selection.model;
            const harness = inspection?.registry.agentHarnesses.find(
              (registration) => registration.harness.id === selection.runtime,
            )?.harness;
            const available = Boolean(
              model &&
              !params.cfg.cloudWorkers?.requiredProfile &&
              (cliBindings.some(
                (binding) =>
                  binding.runtime === selection.runtime &&
                  binding.provider === normalizeProviderId(model.provider),
              ) ||
                (harness &&
                  inspection &&
                  withPluginRuntimeRegistryScope(inspection.registry, () =>
                    harness.supports(
                      buildAgentHarnessSupportContext({
                        provider: model.provider,
                        modelId: model.model,
                        requestedRuntime: selection.runtime,
                        config: params.cfg,
                        agentId,
                        sessionKey: selection.key,
                      }),
                    ),
                  ).supported)),
            );
            if (!available) {
              repairs.push({
                key: selection.key,
                ownerLabel: selection.ownerLabel,
                reasons: ["pinned runtime"],
                pinnedRuntimeKeys: ["agentRuntimeOverride"],
                cliSessionKeys: [],
              });
            }
          }
        } finally {
          await inspection?.release();
        }
      }
      explicitSelections.clear();
      return { repairs, manualReview };
    },
  };
}

function clearRecordKeys(
  entry: Record<string, unknown>,
  recordKey: string,
  ownedKeys: readonly string[],
): boolean {
  const value = asOptionalObjectRecord(entry[recordKey]);
  if (!value) {
    return false;
  }
  let changed = false;
  const next = { ...value };
  for (const key of ownedKeys) {
    if (next[key] !== undefined) {
      delete next[key];
      changed = true;
    }
  }
  if (!changed) {
    return false;
  }
  entry[recordKey] = Object.keys(next).length > 0 ? next : undefined;
  return true;
}

function applySessionRouteStateRepair(params: {
  sessionKey: string;
  entry: Record<string, unknown>;
  repair: DoctorSessionRouteStateRepair;
  now: number;
}): boolean {
  if (isValidAgentHarnessSessionStoreEntry(params.sessionKey, params.entry)) {
    return false;
  }
  if (
    params.repair.staleAutoFallbackPrimary &&
    !hasStaleAutoFallbackPin(params.entry, params.repair.staleAutoFallbackPrimary)
  ) {
    return false;
  }
  let changed = false;
  const clear = (key: string) => {
    if (params.entry[key] !== undefined) {
      delete params.entry[key];
      changed = true;
    }
  };
  if (params.repair.reasons.includes("auto model override")) {
    clear("providerOverride");
    clear("modelOverride");
    clear("modelOverrideSource");
    clear("modelOverrideFallbackOriginProvider");
    clear("modelOverrideFallbackOriginModel");
    clear("modelOverrideRouteResolution");
    clear("liveModelSwitchPending");
    clear("fallbackNotice");
  }
  if (params.repair.reasons.includes("runtime model state")) {
    clear("model");
    clear("modelProvider");
    clear("contextTokens");
    clear("systemPromptReport");
    clear("fallbackNotice");
  }
  if (params.repair.reasons.includes("pinned runtime")) {
    for (const key of params.repair.pinnedRuntimeKeys) {
      clear(key);
      if (key === "agentRuntimeOverride") {
        clear("agentRuntimeOverrideSource");
      }
    }
  }
  if (params.repair.reasons.includes("CLI session binding")) {
    changed =
      clearRecordKeys(params.entry, "cliSessionBindings", params.repair.cliSessionKeys) || changed;
    changed =
      clearRecordKeys(params.entry, "cliSessionIds", params.repair.cliSessionKeys) || changed;
    if (params.repair.cliSessionKeys.includes("claude-cli")) {
      clear("claudeCliSessionId");
    }
  }
  if (params.repair.reasons.includes("auto auth profile override")) {
    clear("authProfileOverride");
    clear("authProfileOverrideSource");
    clear("authProfileOverrideCompactionCount");
  }
  if (changed) {
    params.entry.updatedAt = params.now;
  }
  return changed;
}

type DoctorSessionStateStore =
  | { kind: "legacy"; path: string }
  | { kind: "sqlite"; agentId: string; path: string };

export async function runPluginSessionStateDoctorRepairs(params: {
  scan: DoctorSessionRouteStateScan;
  store: DoctorSessionStateStore;
  prompter: Pick<DoctorPrompter, "confirmRuntimeRepair">;
  warnings: string[];
  changes: string[];
}): Promise<void> {
  const { scan } = params;
  for (const [ownerLabel, repairs] of groupRecords(scan.repairs, (repair) => repair.ownerLabel)) {
    const staleCount = countLabel(repairs.length, "session");
    params.warnings.push(
      [
        `- Found stale ${ownerLabel} session routing state in ${staleCount}.`,
        "  An unavailable runtime or legacy routing state can keep later runs on an obsolete route.",
        `  Examples: ${repairs.slice(0, 3).map(repairExample).join(", ")}`,
      ].join("\n"),
    );
    const repairState = await params.prompter.confirmRuntimeRepair({
      message: `Clear stale ${ownerLabel} session routing state for ${staleCount}?`,
      initialValue: true,
    });
    if (repairState) {
      let repaired = 0;
      const repairedAt = Date.now();
      const repairsByKey = new Map(repairs.map((repair) => [repair.key, repair]));
      const repairEntry = (sessionKey: string, entry: unknown) => {
        const repair = repairsByKey.get(sessionKey);
        return (
          repair &&
          isRecord(entry) &&
          applySessionRouteStateRepair({ sessionKey, entry, repair, now: repairedAt })
        );
      };
      if (params.store.kind === "sqlite") {
        repaired = await applySessionEntryReplacements<number>({
          agentId: params.store.agentId,
          sessionKeys: [...repairsByKey.keys()],
          storePath: params.store.path,
          update: (currentEntries) => {
            const replacements = currentEntries.filter(({ entry, sessionKey }) =>
              repairEntry(sessionKey, entry),
            );
            return { replacements, result: replacements.length };
          },
        });
      } else {
        await updateLegacySessionStore(params.store.path, (currentStore) => {
          for (const key of repairsByKey.keys()) {
            if (repairEntry(key, currentStore[key])) {
              repaired += 1;
            }
          }
        });
      }
      if (repaired > 0) {
        params.changes.push(
          `- Cleared stale ${ownerLabel} session routing state for ${countLabel(
            repaired,
            "session",
          )}.`,
        );
      }
    }
  }
  for (const [ownerLabel, hits] of groupRecords(scan.manualReview, (hit) => hit.ownerLabel)) {
    params.warnings.push(
      [
        `- Found explicit ${ownerLabel} model overrides in ${countLabel(
          hits.length,
          "session",
        )} outside the current configured route.`,
        "  Doctor leaves explicit or legacy user selections untouched; switch them with /model or reset the session if that provider is no longer intended.",
        `  Examples: ${hits
          .slice(0, 3)
          .map((hit) => hit.message)
          .join(", ")}`,
      ].join("\n"),
    );
  }
}
