import os from "node:os";
import { isOpenAIResponsesApi } from "@openclaw/ai/transports";
import { buildModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { AgentProfilesError } from "agentprofiles";
import {
  resolveAgentConfig,
  resolveAgentDir,
  resolveAgentWorkspaceDir,
  resolveSessionAgentId,
} from "../agents/agent-scope.js";
import { CLAUDE_CLI_PROFILE_ID } from "../agents/auth-profiles/profile-ids.js";
import { ensureAuthProfileStoreAsync } from "../agents/auth-profiles/store-runtime.js";
import { resolveExtraParams } from "../agents/embedded-agent-runner/extra-params.js";
import { readLastPromptCacheKeyFact } from "../agents/embedded-agent-runner/prompt-cache-observability.js";
import { isExplicitCliSelection } from "../agents/embedded-agent-runner/run-entry-runtime.js";
import { resolveFastModeState } from "../agents/fast-mode.js";
import { resolveAgentHarnessAutoSelectionHint } from "../agents/harness/auto-selection.js";
import { resolveAgentHarnessPolicy } from "../agents/harness/policy.js";
import { listRegisteredAgentHarnesses } from "../agents/harness/registry.js";
import { findModelInCatalog } from "../agents/model-catalog-lookup.js";
import { createModelCatalogView } from "../agents/model-catalog-view.js";
import { resolveFallbackCandidatesUncached } from "../agents/model-fallback-routes.js";
import {
  resolveModelProfileSelection,
  prepareCandidateModelProfile,
} from "../agents/model-profile-selection.js";
import {
  hasBuiltInReasoningDefault,
  resolveBuiltInModelProfile,
} from "../agents/model-profiles/built-in.js";
import type { ModelManifestNormalizationContext } from "../agents/model-ref-shared.js";
import {
  areRuntimeModelRefsEquivalent,
  shouldPreferActiveRuntimeAliasAuthLabel,
} from "../agents/model-runtime-aliases.js";
import {
  modelFallbackOverrideFromAvailability,
  resolveDefaultModelForAgent,
  resolveSessionModelFallbackAvailability,
} from "../agents/model-selection-config.js";
import { resolveModelRefWithConfiguredAliases } from "../agents/model-selection-shared.js";
import { resolveConfiguredThinkingDefault } from "../agents/model-thinking-default.js";
import { resolveOpenAITextVerbosity } from "../agents/openai-text-verbosity.js";
import { resolveSandboxRuntimeStatusAsync } from "../agents/sandbox/runtime-status.js";
import { resolveSessionModelRef } from "../agents/session-model-ref.js";
import { resolveSessionRuntimeOverrideForProvider } from "../agents/session-runtime-compat.js";
import {
  resolveInternalSessionKey,
  resolveMainSessionAlias,
} from "../agents/tools/sessions-helpers.js";
import { normalizeGroupActivation } from "../auto-reply/group-activation.js";
import { resolveSelectedAndActiveModel } from "../auto-reply/model-runtime.js";
import { normalizeThinkLevel } from "../auto-reply/thinking.shared.js";
import { resolveChannelModelOverride } from "../channels/model-overrides.js";
import { resolveFreshSessionTotalTokens } from "../config/sessions.js";
import { resolveCollapsedSessionAuthPinSource } from "../config/sessions/auth-profile-override-provenance.js";
import { formatSqliteSessionFileMarker } from "../config/sessions/legacy-sqlite-marker.js";
import { resolveSessionLifecycleTimestampsAsync } from "../config/sessions/lifecycle-read.js";
import { hasSessionAutoModelFallbackProvenance } from "../config/sessions/model-override-provenance.js";
import { preparePhysicalSessionStorePath } from "../config/sessions/session-store-path.js";
import { resolveProjectedAgentRunProgressState } from "../infra/agent-run-registry.js";
import { formatDurationCompact } from "../infra/format-time/format-duration.ts";
import { withTimeout } from "../infra/fs-safe.js";
import {
  formatUsageWindowSummary,
  loadProviderUsageSummary,
  resolveUsageProviderId,
} from "../infra/provider-usage.js";
import { formatMissingCostEntries } from "../infra/session-cost-usage-totals.js";
import { loadSessionCostSummariesFromCache } from "../infra/session-cost-usage.js";
import { resolveModelCostConfig } from "../model-catalog/usage-pricing.js";
import { getCurrentPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-snapshot.js";
import { resolveProviderModelProfilePolicy } from "../plugins/provider-model-profiles.js";
import { findProviderRuntimeRegistrationInRegistry } from "../plugins/provider-registry-selection.js";
import { resolveActiveProviderThinkingProfile } from "../plugins/provider-thinking-active.js";
import { getActivePluginRegistryWorkspaceDirFromState } from "../plugins/runtime-state.js";
import { getActivePluginRegistry } from "../plugins/runtime.js";
import { normalizeAccountId } from "../routing/account-id.js";
import { resolveNormalizedAccountEntry } from "../routing/account-lookup.js";
import { resolveSessionPinnedHarnessId } from "../sessions/agent-harness-session-key.js";
import { isModelSelectionLocked } from "../sessions/model-overrides.js";
import {
  readSessionInputProfileId,
  type SessionParticipantInputContext,
} from "../sessions/session-participant-input.js";
import { createLazyPromise } from "../shared/lazy-runtime.js";
import { prepareTtsPreferences } from "../tts/tts-preferences.js";
import {
  deliveryContextFromSession,
  sessionDeliveryChannel,
  sessionDeliveryOrigin,
} from "../utils/delivery-context.read.js";
import { formatTokenCount } from "../utils/token-format.js";
import { estimateAggregateUsageCostAsync, formatUsd } from "../utils/usage-format.js";
import {
  buildCodexSyntheticUsageAuth,
  resolveUsageCredentialType,
} from "./codex-synthetic-usage.js";
import { resolveActiveFallbackState } from "./fallback-notice-state.js";
import { readSessionFallbackModelAsync } from "./session-fallback-model.js";
import type { StatusMessageParts } from "./status-message.js";
import {
  createStatusModelResolver,
  resolveCodexStatusUsage,
  withStatusUsageAccount,
} from "./status-model-auth.js";
import { formatCompactPluginHealthLine } from "./status-plugin-health.js";
import type { BuildStatusTextParams } from "./status-text.types.js";

function resolveStatusProfile<T>(
  wireModelId: string | undefined,
  explicitProfileId: string | undefined,
  resolveProfile: () => T,
): T | undefined {
  try {
    return resolveProfile();
  } catch (error) {
    if (
      wireModelId === undefined &&
      explicitProfileId !== undefined &&
      error instanceof AgentProfilesError &&
      error.message === "Explicit profile does not apply" &&
      error.issues.length === 1 &&
      error.issues[0] === explicitProfileId + ":missing:wireModelId"
    ) {
      return undefined;
    }
    throw error;
  }
}

function buildStatusUptimeValue(): string {
  const format = (ms: number) => formatDurationCompact(ms, { spaced: true }) ?? "0s";
  const gatewayMs = Math.max(0, Math.round(process.uptime() * 1000));
  const systemMs = Math.max(0, Math.round(os.uptime() * 1000));
  return `gateway ${format(gatewayMs)} · system ${format(systemMs)}`;
}

const USAGE_OAUTH_ONLY_PROVIDERS = new Set([
  "anthropic",
  "github-copilot",
  "google",
  "google-gemini-cli",
  "openai",
]);

const statusRuntimeLoadOptions = { cacheRejections: false };

const loadStatusMessageRuntime = createLazyPromise(
  () =>
    import("./status-message.runtime.js").then((module) => module.loadStatusMessageRuntimeModule()),
  statusRuntimeLoadOptions,
);
const loadAgentThinkingRuntime = createLazyPromise(
  () => import("../agents/thinking-runtime.js"),
  statusRuntimeLoadOptions,
);
const loadThinkingLevelRuntime = createLazyPromise(
  () => import("../auto-reply/thinking.js"),
  statusRuntimeLoadOptions,
);
const loadStatusSubagentsRuntime = createLazyPromise(
  () => import("./status-subagents.runtime.js"),
  statusRuntimeLoadOptions,
);

const loadStatusQueueRuntime = createLazyPromise(
  () => import("./status-queue.runtime.js"),
  statusRuntimeLoadOptions,
);

const loadStatusPluginHealthRuntime = createLazyPromise(
  () => import("./status-plugin-health.runtime.js"),
  statusRuntimeLoadOptions,
);

async function resolveRuntimePluginHealthLine(): Promise<string | undefined> {
  try {
    const { collectRuntimePluginHealthSnapshot } = await loadStatusPluginHealthRuntime();
    return formatCompactPluginHealthLine(await collectRuntimePluginHealthSnapshot());
  } catch {
    return "⚠️ Plugins: health unavailable";
  }
}

const STATUS_SESSION_COST_TIMEOUT_MS = 3_500;
const STATUS_SESSION_COST_PUBLICATION_WAIT_MS = 1_000;

async function loadStatusSessionCostLine(params: {
  cfg: BuildStatusTextParams["cfg"];
  agentId: string;
  sessionId: string | undefined;
  storePath: string | undefined;
}): Promise<string | null> {
  const { cfg, agentId, sessionId, storePath } = params;
  if (!sessionId) {
    return null;
  }
  try {
    const sessionFile = formatSqliteSessionFileMarker({
      sessionId,
      agentId,
      storePath: await preparePhysicalSessionStorePath(
        { agentId, ...(storePath ? { storePath } : {}) },
        cfg,
      ),
    });
    const now = Date.now();
    const date = new Date(now);
    const startMs = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
    const loaded = await withTimeout(
      loadSessionCostSummariesFromCache({
        sessions: [{ sessionId, sessionFile }],
        config: cfg,
        agentId,
        startMs,
        endMs: now,
        dayBucket: { mode: "utc-offset", utcOffsetMinutes: -date.getTimezoneOffset() },
        requestRefresh: false,
        maxPublicationWaitMs: STATUS_SESSION_COST_PUBLICATION_WAIT_MS,
      }),
      STATUS_SESSION_COST_TIMEOUT_MS,
      { message: "session cost timeout" },
    );
    const summary = loaded.cacheStatus.status === "fresh" ? loaded.summaries[0] : null;
    if (!summary) {
      return null;
    }
    const cost =
      summary.missingCostEntries > 0
        ? `missing cost: ${formatMissingCostEntries(summary)}`
        : formatUsd(summary.totalCost);
    const tokens = `${formatTokenCount(summary.totalTokens)} tok`;
    return `💵 ${cost ? `${cost} · ` : ""}${tokens} (today)`;
  } catch {
    return null;
  }
}

export function resolveStatusChannelModel(
  params: Pick<
    BuildStatusTextParams,
    "cfg" | "agentId" | "statusChannel" | "sessionEntry" | "sessionKey"
  > &
    ModelManifestNormalizationContext & { defaultProvider: string; senderId?: string },
) {
  const { cfg, sessionEntry: entry } = params;
  if (
    !cfg.channels?.modelByChannel ||
    entry?.modelOverride?.trim() ||
    entry?.providerOverride?.trim() ||
    isModelSelectionLocked(entry)
  ) {
    return undefined;
  }
  const origin = sessionDeliveryOrigin(entry);
  const channel = resolveChannelModelOverride({
    cfg,
    channel:
      params.statusChannel === "unknown"
        ? sessionDeliveryChannel(entry)
        : params.statusChannel || sessionDeliveryChannel(entry),
    groupId: entry?.groupId,
    groupChatType: entry?.chatType ?? origin?.chatType,
    groupChannel: entry?.groupChannel,
    groupSubject: entry?.subject,
    parentSessionKey: entry?.parentSessionKey ?? params.sessionKey,
    directUserIds: [origin?.nativeDirectUserId, origin?.from, origin?.to, params.senderId],
  });
  return channel
    ? resolveModelRefWithConfiguredAliases({
        cfg,
        agentId: params.agentId,
        defaultProvider: params.defaultProvider,
        raw: channel.model,
        allowPluginNormalization: false,
        manifestPlugins: params.manifestPlugins,
      })?.ref
    : undefined;
}

export async function buildStatusText(params: BuildStatusTextParams): Promise<string> {
  return (await buildStatusReplyParts(params)).text;
}

export async function buildStatusReplyParts(
  params: BuildStatusTextParams & { ctx?: SessionParticipantInputContext },
): Promise<StatusMessageParts> {
  const {
    cfg,
    sessionEntry,
    sessionKey,
    parentSessionKey,
    sessionScope,
    storePath,
    statusChannel,
    provider,
    model,
    thinkingCatalog,
    resolvedThinkLevel,
    resolvedFastMode,
    resolvedVerboseLevel,
    resolvedReasoningLevel,
    resolvedElevatedLevel,
    resolveDefaultThinkingLevel,
    isGroup,
    defaultGroupActivation,
  } = params;
  const statusAgentId = resolveSessionAgentId({ sessionKey, config: cfg, agentId: params.agentId });
  const statusAgentDir = resolveAgentDir(cfg, statusAgentId);
  const statusWorkspaceDir =
    params.workspaceDir ??
    sessionEntry?.spawnedWorkspaceDir ??
    resolveAgentWorkspaceDir(cfg, statusAgentId);
  const sessionCostLine = loadStatusSessionCostLine({
    cfg,
    agentId: statusAgentId,
    sessionId: sessionEntry?.sessionId?.trim(),
    storePath,
  });
  const selectedProvider = sessionEntry?.providerOverride?.trim() ?? provider;
  const selectedModel = sessionEntry?.modelOverride?.trim() ?? model;
  const parseSelectedProvider = Boolean(
    sessionEntry?.modelOverride?.trim() && !sessionEntry?.providerOverride?.trim(),
  );
  const modelParams = { selectedProvider, selectedModel, sessionEntry, parseSelectedProvider };
  const activeModel =
    resolveProjectedAgentRunProgressState({
      agentId: statusAgentId,
      sessionId: sessionEntry?.sessionId,
      sessionKeys: sessionKey ? [sessionKey] : [],
    }) === undefined
      ? await readSessionFallbackModelAsync({
          ...modelParams,
          config: cfg,
          sessionScope: { agentId: statusAgentId, sessionKey, storePath },
        })
      : undefined;
  const modelRefs = resolveSelectedAndActiveModel({
    ...modelParams,
    sessionEntry: activeModel ?? sessionEntry,
  });
  const selectedLookupProvider = modelRefs.selected.provider || selectedProvider || provider;
  const selectedLookupModel = modelRefs.selected.model || selectedModel || model;
  const resolveStatusHarnessId = async (): Promise<string | undefined> => {
    try {
      const sessionRuntime = resolveSessionRuntimeOverrideForProvider({
        provider: selectedLookupProvider,
        entry: sessionEntry,
        cfg,
      });
      const configuredRuntime = resolveAgentHarnessPolicy({
        provider: selectedLookupProvider,
        modelId: selectedLookupModel,
        config: cfg,
        agentId: statusAgentId,
        sessionKey,
      }).runtime;
      const runtime = sessionRuntime ?? configuredRuntime;
      if (runtime !== "auto") {
        return normalizeOptionalLowercaseString(runtime) || undefined;
      }
      const registeredHarnesses = listRegisteredAgentHarnesses();
      if (
        registeredHarnesses.every(
          ({ harness }) =>
            resolveAgentHarnessAutoSelectionHint({ harness, provider: selectedLookupProvider }) !==
            undefined,
        )
      ) {
        return "openclaw";
      }
      const { resolveEffectiveAgentRuntime } = await loadAgentThinkingRuntime();
      const id = resolveEffectiveAgentRuntime({
        cfg,
        provider: selectedLookupProvider,
        modelId: selectedLookupModel,
        agentId: statusAgentId,
        sessionKey,
        sessionEntry,
      });
      return normalizeOptionalLowercaseString(id) || undefined;
    } catch {
      return undefined;
    }
  };
  const effectiveHarness = params.resolvedHarness ?? (await resolveStatusHarnessId());
  const { getPreparedModelCatalogOwnerSnapshot, materializePreparedModelCatalogOwner } =
    await import("../agents/prepared-model-catalog.js");
  const preparedOwner = getPreparedModelCatalogOwnerSnapshot({
    config: cfg,
    agentId: statusAgentId,
    agentDir: statusAgentDir,
    workspaceDir: statusWorkspaceDir,
    readOnly: true,
  });
  const owner = preparedOwner ? materializePreparedModelCatalogOwner(preparedOwner) : undefined;
  const resolveModel = createStatusModelResolver({
    cfg,
    agentId: statusAgentId,
    agentDir: statusAgentDir,
    workspaceDir: statusWorkspaceDir,
    sessionEntry,
    owner,
  });
  const resolveStatusRuntimeProvider = (inputProvider: string): string => {
    const harness = normalizeOptionalLowercaseString(effectiveHarness);
    const normalizedProvider = normalizeOptionalLowercaseString(inputProvider);
    if (
      harness === "codex" &&
      (normalizedProvider === "openai" || normalizedProvider === "codex")
    ) {
      return "openai";
    }
    if (harness === "claude-cli" && normalizedProvider === "anthropic") {
      return "claude-cli";
    }
    return inputProvider;
  };
  const selectedStatusProvider = resolveStatusRuntimeProvider(selectedLookupProvider);
  const activeProvider = modelRefs.active.provider || provider;
  const activeStatusProvider = resolveStatusRuntimeProvider(activeProvider);
  const selectedResolution = await resolveModel({
    provider: selectedStatusProvider,
    model: selectedLookupModel,
    runtimeId: effectiveHarness,
    acceptedProviderIds: [selectedLookupProvider],
    ...(Object.hasOwn(params, "modelAuthOverride")
      ? { authLabelOverride: params.modelAuthOverride }
      : {}),
  });
  const lastCacheKeyFact = sessionKey ? readLastPromptCacheKeyFact(sessionKey) : undefined;
  const selectedCacheKey =
    lastCacheKeyFact &&
    !lastCacheKeyFact.cacheKeyPresent &&
    lastCacheKeyFact.provider === selectedLookupProvider &&
    lastCacheKeyFact.modelId === selectedLookupModel &&
    (lastCacheKeyFact.modelApi === "openai-completions" ||
      isOpenAIResponsesApi(lastCacheKeyFact.modelApi))
      ? "not sent"
      : undefined;
  const activeResolution = modelRefs.activeDiffers
    ? await resolveModel({
        provider: activeStatusProvider,
        model: modelRefs.active.model || model,
        runtimeId: effectiveHarness,
        acceptedProviderIds: [activeProvider],
        ...(Object.hasOwn(params, "activeModelAuthOverride")
          ? { authLabelOverride: params.activeModelAuthOverride }
          : {}),
      })
    : selectedResolution;
  const activeModelAuth = Object.hasOwn(params, "activeModelAuthOverride")
    ? params.activeModelAuthOverride
    : activeResolution.authLabel;
  const runtimeAliasModelEquivalent = areRuntimeModelRefsEquivalent(
    modelRefs.selected.label,
    modelRefs.active.label,
    { config: cfg },
  );
  const fallbackState = resolveActiveFallbackState({
    selectedModelRef: modelRefs.selected.label || "unknown",
    activeModelRef: modelRefs.active.label || "unknown",
    config: cfg,
    state: sessionEntry,
  });
  const useActiveAuth =
    !selectedResolution.unavailableReason &&
    runtimeAliasModelEquivalent &&
    (!selectedResolution.authLabel ||
      shouldPreferActiveRuntimeAliasAuthLabel({
        runtimeAliasModelEquivalent,
        selectedAuthLabel: selectedResolution.authLabel,
        activeAuthLabel: activeModelAuth,
      }));
  const displayedAuth = useActiveAuth ? activeResolution : selectedResolution;
  const selectedModelAuth = useActiveAuth ? activeModelAuth : selectedResolution.authLabel;
  const activeRuntimeIsAuthoritative =
    !modelRefs.activeDiffers ||
    fallbackState.active ||
    hasSessionAutoModelFallbackProvenance(sessionEntry) ||
    runtimeAliasModelEquivalent;
  const usageStatusProvider = useActiveAuth ? activeStatusProvider : selectedStatusProvider;
  const usageProvider = useActiveAuth ? activeProvider : selectedLookupProvider;
  const selectedUsageCredentialType = resolveUsageCredentialType(selectedModelAuth);
  const useCodexSyntheticUsage =
    selectedUsageCredentialType !== "api_key" &&
    resolveCodexStatusUsage({ cfg, sessionEntry }, usageStatusProvider, effectiveHarness) !==
      undefined;
  const resolveCodexSyntheticUsageAuthProfileId = async (): Promise<string | undefined> => {
    const normalizedProfileId = sessionEntry?.authProfileOverride?.trim();
    if (!normalizedProfileId) {
      return undefined;
    }
    try {
      const store = await ensureAuthProfileStoreAsync(statusAgentDir, {
        allowKeychainPrompt: false,
        config: cfg,
        readOnly: true,
        syncExternalCli: false,
      });
      const credential = store.profiles[normalizedProfileId];
      if (!credential) {
        return undefined;
      }
      return normalizeOptionalLowercaseString(credential.provider) === "openai"
        ? normalizedProfileId
        : undefined;
    } catch {
      return undefined;
    }
  };
  const usageCredentialType = useCodexSyntheticUsage ? "token" : selectedUsageCredentialType;
  const currentUsageProvider =
    resolveUsageProviderId(usageStatusProvider, { credentialType: usageCredentialType }) ??
    resolveUsageProviderId(usageProvider, { credentialType: usageCredentialType });
  const normalizedUsageAuth = normalizeOptionalLowercaseString(selectedModelAuth);
  const requiredAuthProfileId = displayedAuth.nativeCodexHome
    ? undefined
    : (displayedAuth.authProfileId ??
      (useCodexSyntheticUsage ? await resolveCodexSyntheticUsageAuthProfileId() : undefined));
  const unresolvedPin =
    !displayedAuth.nativeCodexHome &&
    !requiredAuthProfileId &&
    resolveCollapsedSessionAuthPinSource(sessionEntry) === "user";
  const providerUsageLine: Promise<string | null> =
    currentUsageProvider &&
    !unresolvedPin &&
    !displayedAuth.unavailableReason &&
    (usageStatusProvider !== "claude-cli" || requiredAuthProfileId) &&
    (!USAGE_OAUTH_ONLY_PROVIDERS.has(currentUsageProvider) ||
      requiredAuthProfileId === CLAUDE_CLI_PROFILE_ID ||
      usageCredentialType === "oauth" ||
      usageCredentialType === "token" ||
      normalizedUsageAuth?.startsWith("oauth") ||
      normalizedUsageAuth?.startsWith("token"))
      ? (async () => {
          const unavailable =
            requiredAuthProfileId && USAGE_OAUTH_ONLY_PROVIDERS.has(currentUsageProvider)
              ? "📊 Usage: quota unavailable for the selected account"
              : null;
          try {
            const usageSummaryTimeoutMs = useCodexSyntheticUsage ? 8000 : 3500;
            const usageSummary = await withStatusUsageAccount(
              requiredAuthProfileId,
              !isGroup && params.modelSelectionContext === "chat" && params.ctx
                ? readSessionInputProfileId(params.ctx)
                : undefined,
              (authStore) =>
                loadProviderUsageSummary({
                  authStore,
                  timeoutMs: usageSummaryTimeoutMs,
                  providers: [currentUsageProvider],
                  requiredAuthProfileId,
                  allowProviderScopedUsage: true,
                  agentDir: statusAgentDir,
                  workspaceDir: statusWorkspaceDir,
                  config: cfg,
                  auth: useCodexSyntheticUsage
                    ? [buildCodexSyntheticUsageAuth({ authProfileId: requiredAuthProfileId })]
                    : undefined,
                }),
            );
            const usageEntry = usageSummary?.providers[0];
            const summaryLine = usageEntry && formatUsageWindowSummary(usageEntry);
            const label = usageEntry?.usageSource === "provider" ? "Provider usage" : "Usage";
            return summaryLine ? `📊 ${label}: ${summaryLine}` : unavailable;
          } catch {
            return unavailable;
          }
        })()
      : Promise.resolve(null);
  const { getFollowupQueueDepth, resolveQueueSettings } = await loadStatusQueueRuntime();
  const queueSettings = resolveQueueSettings({
    cfg,
    channel: statusChannel,
    chatType: isGroup ? undefined : "direct",
    sessionEntry,
  });
  const queueKey = sessionKey ?? sessionEntry?.sessionId;
  const queueDepth = queueKey ? getFollowupQueueDepth(queueKey) : 0;
  const queueOverrides = Boolean(
    sessionEntry?.queueDebounceMs ?? sessionEntry?.queueCap ?? sessionEntry?.queueDrop,
  );

  let subagentsLine: string | undefined;
  if (sessionKey) {
    const { alias } = resolveMainSessionAlias(cfg);
    const requesterKey = resolveInternalSessionKey({ key: sessionKey, alias });
    const { buildControlledSubagentRunsReadContext, buildSubagentsStatusLine } =
      await loadStatusSubagentsRuntime();
    const subagentReadContext = await buildControlledSubagentRunsReadContext(
      requesterKey,
      statusAgentId,
      cfg,
    );
    const verboseEnabled = resolvedVerboseLevel && resolvedVerboseLevel !== "off";
    subagentsLine = buildSubagentsStatusLine({
      context: subagentReadContext,
      verboseEnabled,
    });
  }
  const groupActivation = isGroup
    ? (normalizeGroupActivation(sessionEntry?.groupActivation) ?? defaultGroupActivation())
    : undefined;
  const agentDefaults = cfg.agents?.defaults ?? {};
  const agentConfig = resolveAgentConfig(cfg, statusAgentId);
  const effectiveFastMode =
    resolvedFastMode ??
    resolveFastModeState({
      cfg,
      provider: selectedLookupProvider,
      model: selectedLookupModel,
      agentId: statusAgentId,
      sessionEntry,
    }).mode;
  const fallbackManifestPlugins = owner?.isCurrent()
    ? owner.metadataSnapshot
    : getCurrentPluginMetadataSnapshot({
        config: cfg,
        workspaceDir: getActivePluginRegistryWorkspaceDirFromState(),
        allowWorkspaceScopedSnapshot: true,
      });
  const configuredDefaultRef = resolveDefaultModelForAgent({
    cfg,
    agentId: statusAgentId,
    allowPluginNormalization: false,
    manifestPlugins: fallbackManifestPlugins,
  });
  const configuredDefaultModelLabel =
    configuredDefaultRef && `${configuredDefaultRef.provider}/${configuredDefaultRef.model}`;
  const pluginHealthLine = Object.hasOwn(params, "pluginHealthLineOverride")
    ? params.pluginHealthLineOverride
    : await resolveRuntimePluginHealthLine();
  let channelFeatureLine: string | undefined;
  if (normalizeOptionalLowercaseString(statusChannel) === "telegram") {
    const telegramConfig = cfg.channels?.telegram;
    const accountId = normalizeAccountId(
      params.statusAccountId ??
        deliveryContextFromSession(sessionEntry)?.accountId ??
        sessionDeliveryOrigin(sessionEntry)?.accountId ??
        telegramConfig?.defaultAccount,
    );
    const accountConfig = resolveNormalizedAccountEntry(
      telegramConfig?.accounts,
      accountId,
      normalizeAccountId,
    );
    const richMessagesSetting = accountConfig?.richMessages ?? telegramConfig?.richMessages;
    channelFeatureLine =
      richMessagesSetting === true
        ? "Telegram rich messages: on · Bot API 10.3 sendRichMessage enabled"
        : accountConfig?.richMessages === false
          ? "Telegram rich messages: off · enable richMessages for this Telegram account"
          : "Telegram rich messages: off · set channels.telegram.richMessages=true for tables/details/rich media";
    const widgetsSetting = accountConfig?.widgets ?? telegramConfig?.widgets;
    channelFeatureLine +=
      widgetsSetting === true
        ? "\nTelegram widgets: on · Bot API 10.4 message widgets in private chats"
        : "\nTelegram widgets: off · set channels.telegram.widgets=true for interactive widgets";
  }
  const { buildStatusMessageParts, resolveStatusMessageUsage } = await loadStatusMessageRuntime();
  const configuredThinkingDefault = resolveConfiguredThinkingDefault({
    cfg,
    agentId: statusAgentId,
    provider: selectedLookupProvider,
    model: selectedLookupModel,
  });
  const catalog = owner ? (owner.isCurrent() ? owner.modelCatalog : undefined) : undefined;
  const catalogView =
    catalog &&
    createModelCatalogView({
      cfg,
      catalog: catalog.entries,
      routeVariants: catalog.routeVariants,
    });
  const contextCatalog =
    catalog && catalogView
      ? catalog.entries.map(
          (entry) =>
            catalogView.selectRuntimeEntry({
              entry,
              runtimeId: effectiveHarness ?? "openclaw",
              allowApiFallback: false,
            }).entry,
        )
      : owner
        ? []
        : (thinkingCatalog ?? []).filter((entry) =>
            entry.nativeRuntime
              ? entry.nativeRuntime === effectiveHarness
              : ["openclaw", "auto", entry.provider].includes(effectiveHarness ?? "openclaw"),
          );
  const selectedCatalogEntry = findModelInCatalog(
    contextCatalog,
    selectedLookupProvider,
    selectedLookupModel,
  );
  const findStatusProfileEntry = (lookupProvider: string, lookupModel: string) => {
    if (catalog && catalogView) {
      const entry = findModelInCatalog(catalog.entries, lookupProvider, lookupModel);
      return (
        entry &&
        catalogView.selectRuntimeEntry({
          entry,
          runtimeId: effectiveHarness ?? "openclaw",
          allowApiFallback: false,
        }).variants[0]
      );
    }
    return findModelInCatalog(contextCatalog, lookupProvider, lookupModel);
  };
  const selectedProfileEntry = findStatusProfileEntry(selectedLookupProvider, selectedLookupModel);
  const selectedWireModelId = selectedProfileEntry?.id;
  const initialActiveCatalogEntry = findModelInCatalog(
    contextCatalog,
    activeProvider,
    modelRefs.active.model || model,
  );
  const sessionThinkingLevel = normalizeThinkLevel(sessionEntry?.thinkingLevel);
  const profileRuntime =
    effectiveHarness === "openclaw" ? "embedded" : (effectiveHarness ?? "embedded");
  const profileSelection = resolveModelProfileSelection(cfg, statusAgentId);
  const configuredProfile = profileSelection?.agent ?? profileSelection?.defaults;
  const explicitProfileId = configuredProfile === "auto" ? undefined : configuredProfile;
  const canPrepareThinkingProfile =
    (resolvedThinkLevel === undefined || params.thinkingExplicit === false) &&
    sessionThinkingLevel === undefined &&
    configuredThinkingDefault === undefined &&
    selectedProfileEntry !== undefined &&
    effectiveHarness !== undefined &&
    (effectiveHarness === "openclaw" || selectedProfileEntry.nativeRuntime === effectiveHarness) &&
    (explicitProfileId !== undefined ||
      hasBuiltInReasoningDefault(selectedLookupProvider, profileRuntime));
  // Validate named profiles even with explicit thinking, but only once native identity is known.
  const canPrepareProfile =
    effectiveHarness !== undefined &&
    (effectiveHarness === "openclaw" || selectedProfileEntry?.nativeRuntime === effectiveHarness) &&
    (explicitProfileId !== undefined || canPrepareThinkingProfile);
  const nativeThinkingRegistry =
    canPrepareProfile && effectiveHarness !== "openclaw"
      ? (owner?.pluginRegistry ?? getActivePluginRegistry())
      : undefined;
  const statusProfile = canPrepareProfile
    ? resolveStatusProfile(selectedWireModelId, explicitProfileId, () =>
        prepareCandidateModelProfile({
          config: cfg,
          agentId: statusAgentId,
          provider: selectedLookupProvider,
          modelId: selectedLookupModel,
          wireModelId: selectedWireModelId,
          selectedModel: selectedProfileEntry,
          modelParams: selectedProfileEntry?.params,
          runtime: effectiveHarness,
          policy:
            effectiveHarness === "openclaw"
              ? resolveProviderModelProfilePolicy({ provider: selectedLookupProvider })
              : nativeThinkingRegistry
                ? findProviderRuntimeRegistrationInRegistry({
                    registry: nativeThinkingRegistry,
                    provider: selectedLookupProvider,
                    ownerRefs: [],
                  })?.provider
                : undefined,
        }),
      )
    : undefined;
  const statusThinkingSelection =
    canPrepareThinkingProfile &&
    statusProfile?.modelProfile.resolved.common?.behavior?.chat?.defaults?.reasoning?.level !==
      undefined
      ? (await loadThinkingLevelRuntime()).resolveThinkingSelectionForModel({
          provider: selectedLookupProvider,
          model: selectedLookupModel,
          catalogResolver: () => selectedProfileEntry,
          agentRuntime: effectiveHarness,
          preparedModelProfile: statusProfile,
          ...(effectiveHarness === "openclaw"
            ? {}
            : { providerPolicySource: nativeThinkingRegistry ?? "active" }),
        })
      : undefined;
  const profileThinkingSelection =
    effectiveHarness === "openclaw" || statusThinkingSelection?.requestedProfileDefault === true
      ? statusThinkingSelection
      : undefined;
  const requestedThinkLevel =
    profileThinkingSelection?.requestedLevel ??
    resolvedThinkLevel ??
    sessionThinkingLevel ??
    configuredThinkingDefault ??
    (await resolveDefaultThinkingLevel({
      provider: selectedLookupProvider,
      model: selectedLookupModel,
      agentRuntime: effectiveHarness,
    })) ??
    "off";
  const activeThinkingProfile =
    !profileThinkingSelection && requestedThinkLevel === "off"
      ? resolveActiveProviderThinkingProfile({
          provider: selectedLookupProvider,
          context: {
            provider: selectedLookupProvider,
            modelId: selectedLookupModel,
            agentRuntime: effectiveHarness,
          },
        })
      : undefined;
  const activeProfileSupportsOff = activeThinkingProfile?.levels.some(
    (level) => level.id === "off",
  );
  const effectiveThinkLevel =
    profileThinkingSelection?.level ??
    (requestedThinkLevel === "off" &&
    (activeThinkingProfile == null || activeProfileSupportsOff === true)
      ? "off"
      : (await loadThinkingLevelRuntime()).resolveSupportedThinkingLevel({
          provider: selectedLookupProvider,
          model: selectedLookupModel,
          level: requestedThinkLevel,
          catalog: thinkingCatalog,
          agentRuntime: effectiveHarness,
          providerPolicySource:
            normalizeOptionalLowercaseString(effectiveHarness) === "codex" &&
            ["codex", "openai"].includes(
              normalizeOptionalLowercaseString(selectedLookupProvider) ?? "",
            )
              ? "active-or-bundled"
              : "active",
        }));
  const hasCommittedUsage =
    resolveFreshSessionTotalTokens(sessionEntry) !== undefined &&
    [
      sessionEntry?.inputTokens,
      sessionEntry?.outputTokens,
      sessionEntry?.cacheRead,
      sessionEntry?.cacheWrite,
    ].every((value) => value !== undefined) &&
    Boolean(sessionEntry?.model || activeModel);
  const [lifecycleTimestamps, transcriptUsage] = await Promise.all([
    resolveSessionLifecycleTimestampsAsync({
      entry: sessionEntry,
      agentId: statusAgentId,
      sessionKey,
      storePath,
    }),
    params.includeTranscriptUsage !== false && !hasCommittedUsage && sessionEntry?.sessionId
      ? import("../gateway/session-transcript-usage.js")
          .then(({ readRecentSessionUsageFromTranscriptAsync }) =>
            readRecentSessionUsageFromTranscriptAsync(
              {
                agentId: statusAgentId,
                sessionEntry,
                sessionId: sessionEntry.sessionId,
                sessionKey,
                storePath,
              },
              256 * 1024,
            ),
          )
          .catch(() => null)
      : undefined,
  ]);
  const preparedSandboxRuntime = await resolveSandboxRuntimeStatusAsync({
    cfg,
    sessionKey,
    agentId: statusAgentId,
    preparedSessionEntry: sessionEntry,
  });
  const usageLine =
    (await Promise.all([providerUsageLine, sessionCostLine])).filter(Boolean).join("\n") ||
    undefined;
  const fallbackSessionEntry = params.fallbackSessionEntry ?? sessionEntry;
  const channelModel = resolveStatusChannelModel({
    cfg,
    agentId: statusAgentId,
    statusChannel,
    sessionEntry: fallbackSessionEntry,
    sessionKey: parentSessionKey ?? sessionKey,
    defaultProvider: configuredDefaultRef?.provider ?? provider,
    manifestPlugins: fallbackManifestPlugins,
  });
  const fallbackModel = params.fallbackSessionEntry
    ? (channelModel ??
      resolveSessionModelRef(cfg, fallbackSessionEntry, statusAgentId, {
        allowPluginNormalization: false,
      }) ??
      modelRefs.selected)
    : modelRefs.selected;
  const isChatCli =
    params.modelSelectionContext === "chat" &&
    isExplicitCliSelection({
      modelOverrideSource: fallbackSessionEntry?.modelOverrideSource,
      runtimeOverrideSource: fallbackSessionEntry?.agentRuntimeOverrideSource,
      config: cfg,
      ...fallbackModel,
      agentId: statusAgentId,
      authProfileId: fallbackSessionEntry?.authProfileOverride,
      sessionRuntimeOverride: resolveSessionRuntimeOverrideForProvider({
        provider: fallbackModel.provider,
        entry: fallbackSessionEntry,
        cfg,
      }),
      pinnedHarnessId: resolveSessionPinnedHarnessId(fallbackSessionEntry),
    });
  const fallbacksOverride =
    params.modelFallbacksOverride ??
    modelFallbackOverrideFromAvailability(
      resolveSessionModelFallbackAvailability(
        cfg,
        statusAgentId,
        sessionKey,
        fallbackSessionEntry,
        fallbackModel,
        params.modelSelectionContext === "chat" && !isChatCli ? "chat" : undefined,
        isChatCli,
      ),
    );
  const statusArgs = {
    config: cfg,
    preparedSandboxRuntime,
    preparedTtsPreferences: params.preparedTtsPreferences ?? (await prepareTtsPreferences()),
    agent: {
      ...agentDefaults,
      model: {
        primary: params.primaryModelLabelOverride ?? `${provider}/${model}`,
      },
      thinkingDefault: configuredThinkingDefault,
      verboseDefault: agentConfig?.verboseDefault ?? agentDefaults.verboseDefault,
      reasoningDefault: agentConfig?.reasoningDefault ?? agentDefaults.reasoningDefault,
      elevatedDefault: agentDefaults.elevatedDefault,
    },
    agentId: statusAgentId,
    configuredDefaultModelLabel,
    channelModelSelected:
      channelModel?.provider === selectedLookupProvider &&
      channelModel.model === selectedLookupModel,
    preparedFallbacks: resolveFallbackCandidatesUncached({
      cfg,
      agentId: statusAgentId,
      ...fallbackModel,
      requestedRouteResolution: "resolved",
      allowPluginNormalization: false,
      manifestPlugins: fallbackManifestPlugins,
      fallbacksOverride,
    })
      .slice(1)
      .map(({ provider: fallbackProvider, model: backupModel, configuredFallbackProfileId }) => {
        const ref = buildModelCatalogRef(fallbackProvider, backupModel);
        return configuredFallbackProfileId ? `${ref}@${configuredFallbackProfileId}` : ref;
      }),
    modelRefs,
    activeModel,
    selectedContextWindow: selectedCatalogEntry?.contextWindow,
    selectedContextTokens: selectedCatalogEntry?.contextTokens,
    thinkingCatalog: contextCatalog,
    runtimeContextProvider: activeRuntimeIsAuthoritative ? activeStatusProvider : undefined,
    runtimeContextTokens: initialActiveCatalogEntry?.contextTokens,
    sessionEntry,
    sessionKey,
    parentSessionKey,
    sessionScope,
    sessionStartedAt: lifecycleTimestamps.sessionStartedAt,
    groupActivation,
    resolvedThink: effectiveThinkLevel,
    requestedThink: requestedThinkLevel,
    requestedProfileDefault: profileThinkingSelection?.requestedProfileDefault,
    resolvedFast: effectiveFastMode,
    resolvedHarness: effectiveHarness,
    resolvedVerbose: resolvedVerboseLevel,
    resolvedReasoning: resolvedReasoningLevel,
    resolvedElevated: resolvedElevatedLevel,
    modelAuth: selectedModelAuth,
    selectedEndpoint: selectedResolution.endpoint,
    selectedUnavailableReason: displayedAuth.unavailableReason,
    selectedCacheKey,
    activeModelAuth,
    uptimeValue: buildStatusUptimeValue(),
    usageLine,
    queue: {
      mode: queueSettings.mode,
      depth: queueDepth,
      debounceMs: queueSettings.debounceMs,
      cap: queueSettings.cap,
      dropPolicy: queueSettings.dropPolicy,
      showDetails: queueOverrides,
    },
    subagentsLine,
    pluginHealthLine,
    channelFeatureLine,
    mediaDecisions: params.mediaDecisions,
    transcriptUsage,
  } satisfies Parameters<typeof buildStatusMessageParts>[0];
  const preparedUsage = resolveStatusMessageUsage(statusArgs);
  const estimatedCostUsd =
    preparedUsage.estimatedCostUsd ??
    (await estimateAggregateUsageCostAsync({
      usage: {
        input: preparedUsage.inputTokens,
        output: preparedUsage.outputTokens,
        cacheRead: preparedUsage.cacheRead,
        cacheWrite: preparedUsage.cacheWrite,
        usageReport: preparedUsage.usageReport,
      },
      prepareCost: () =>
        resolveModelCostConfig({
          provider: preparedUsage.activeProvider,
          model: preparedUsage.activeModel,
          config: cfg,
          allowPluginNormalization: false,
        }),
    }));
  const verbosityProvider = preparedUsage.activeProvider?.trim();
  const verbosityModel = preparedUsage.activeModel?.trim();
  let preparedTextVerbosity: ReturnType<typeof resolveOpenAITextVerbosity>;
  if (verbosityProvider === "openai" && verbosityModel) {
    const lookupProvider = preparedUsage.contextLookupProvider?.trim();
    const lookupModel = preparedUsage.contextLookupModel?.trim();
    const activeProfileEntry =
      lookupProvider === verbosityProvider && lookupModel
        ? findStatusProfileEntry(lookupProvider, lookupModel)
        : undefined;
    const wireModelId = activeProfileEntry?.id;
    const profilePolicy = resolveProviderModelProfilePolicy({ provider: verbosityProvider });
    const profileContext = statusProfile?.modelProfile.resolved.context;
    const canUseActiveProfileSelection =
      effectiveHarness === "openclaw" ||
      (effectiveHarness !== undefined && activeProfileEntry?.nativeRuntime === effectiveHarness);
    const modelProfile =
      statusProfile &&
      profileContext?.providerId === verbosityProvider &&
      profileContext.canonicalModelId === verbosityModel &&
      profileContext.runtime === profileRuntime &&
      profileContext.wireModelId === wireModelId
        ? statusProfile.modelProfile
        : resolveStatusProfile(
            wireModelId,
            canUseActiveProfileSelection ? explicitProfileId : undefined,
            () =>
              resolveBuiltInModelProfile(
                {
                  providerId: verbosityProvider,
                  canonicalModelId: verbosityModel,
                  wireModelId,
                  runtime: profileRuntime,
                  task: "chat",
                },
                canUseActiveProfileSelection ? profileSelection : undefined,
                profilePolicy,
              ),
          );
    preparedTextVerbosity = resolveOpenAITextVerbosity(
      resolveExtraParams({
        cfg,
        provider: verbosityProvider,
        modelId: verbosityModel,
        agentId: statusAgentId,
        modelProfile,
        profilePolicy,
      }),
    );
  }
  return buildStatusMessageParts({
    ...statusArgs,
    preparedUsage,
    estimatedCostUsd,
    preparedTextVerbosity,
  });
}
