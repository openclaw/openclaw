import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveAuthProfileDisplayLabel } from "../agents/auth-profiles.js";
import {
  describeIneligibleProviderAuth,
  INELIGIBLE_PROVIDER_AUTH_LABELS,
} from "../agents/auth-profiles/order.js";
import { CLAUDE_CLI_PROFILE_ID } from "../agents/auth-profiles/profile-ids.js";
import { resolveSessionAuthProfilePreference } from "../agents/auth-profiles/selection-preference.js";
import {
  CliExecutionAuthProfileError,
  readCliExecutionAuthSelection,
} from "../agents/cli-execution-auth.js";
import { resolveModelAuthDisplayAsync } from "../agents/model-auth-label.js";
import { prepareModelCatalogDecisions } from "../agents/model-catalog-decisions.js";
import { findModelInCatalog } from "../agents/model-catalog-lookup.js";
import { getPreparedModelRuntimeAuthStore } from "../agents/prepared-model-runtime-auth.js";
import type { PreparedModelRuntimeSnapshot } from "../agents/prepared-model-runtime.types.js";
import type { SessionEntry } from "../config/sessions.js";
import {
  resolveCollapsedSessionAuthPinSource,
  resolveSessionAuthProfileOverrideSource,
} from "../config/sessions/auth-profile-override-provenance.js";
import { getCliSessionBinding } from "../config/sessions/cli-session-binding.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isUserModelAuthProfileId } from "../state/user-model-account-id.js";
import { shouldUseCodexSyntheticUsageForRuntime } from "./codex-synthetic-usage.js";
import { formatModelEndpointUrl } from "./status-model-endpoint.js";

type StatusModelContext = {
  cfg: OpenClawConfig;
  agentId: string;
  agentDir: string;
  workspaceDir: string;
  sessionEntry?: SessionEntry;
  owner?: PreparedModelRuntimeSnapshot;
};

type StatusModelAuth = {
  authLabel?: string;
  authProfileId?: string;
  nativeCodexHome?: boolean;
  unavailableReason?: string;
};

async function resolveClaudeCliStatusAuth(
  params: StatusModelContext,
  provider: string,
  modelId: string,
): Promise<StatusModelAuth> {
  const preference = resolveSessionAuthProfilePreference({
    cfg: params.cfg,
    agentId: params.agentId,
    provider,
    modelId,
    sessionProfileId: params.sessionEntry?.authProfileOverride,
    sessionProfileSource: resolveSessionAuthProfileOverrideSource(params.sessionEntry),
  });
  try {
    const { selection, store } = await readCliExecutionAuthSelection({
      config: params.cfg,
      agentDir: params.agentDir,
      cliExecutionProvider: "claude-cli",
      authProfileProvider: provider,
      readinessMode: "read-only",
      metadataSnapshot: params.owner?.metadataSnapshot,
      sessionBinding: getCliSessionBinding(params.sessionEntry, "claude-cli"),
      selected: preference && {
        authProfileId: preference.profileId,
        authProfileIdSource: preference.source,
      },
    });
    if (selection?.kind !== "stored") {
      return { authLabel: "native (claude-cli)", authProfileId: CLAUDE_CLI_PROFILE_ID };
    }
    const { profileId } = selection;
    const mode = store.profiles[profileId]?.type;
    const label = isUserModelAuthProfileId(profileId)
      ? "personal account"
      : resolveAuthProfileDisplayLabel({ cfg: params.cfg, store, profileId });
    return {
      authLabel: `${mode === "api_key" ? "api-key" : (mode ?? "unknown")} (${label})`,
      authProfileId: profileId,
    };
  } catch (error) {
    if (!(error instanceof CliExecutionAuthProfileError)) {
      throw error;
    }
    return { authLabel: "unknown" };
  }
}

export function shouldUseCodexStatusUsage(
  provider: string,
  effectiveHarness: string | undefined,
  sessionEntry?: SessionEntry,
) {
  // A manual runtime switch supersedes the last turn's harness. Automatic fallback keeps it.
  return shouldUseCodexSyntheticUsageForRuntime({
    provider,
    effectiveHarness,
    sessionHarnessId:
      sessionEntry?.agentRuntimeOverrideSource === "user"
        ? undefined
        : sessionEntry?.agentHarnessId,
  });
}

export function createStatusModelResolver(params: StatusModelContext) {
  const { owner, sessionEntry } = params;
  const authStore = owner && getPreparedModelRuntimeAuthStore(owner);
  const pinnedProfileId =
    resolveCollapsedSessionAuthPinSource(sessionEntry) === "user"
      ? sessionEntry?.authProfileOverride
      : undefined;
  const preparation =
    owner && authStore
      ? prepareModelCatalogDecisions({
          cfg: owner.config,
          agentId: params.agentId,
          agentDir: owner.agentDir,
          workspaceDir: owner.workspaceDir,
          snapshot: owner.modelCatalog,
          metadataSnapshot: owner.metadataSnapshot,
          preparedAuthStore: authStore,
          preparedRuntimeAuthModes: owner.authModes,
          pluginRegistry: owner.pluginRegistry,
          observationConfig: owner.observationConfig,
          isCurrent: owner.isCurrent,
          preferredProfileId: sessionEntry?.authProfileOverride,
          pinnedProfileId,
        })
      : undefined;
  return async (selection: {
    provider: string;
    model: string;
    runtimeId?: string;
    acceptedProviderIds: readonly string[];
    authLabelOverride?: string;
  }): Promise<StatusModelAuth & { endpoint?: string }> => {
    const decisions = await preparation;
    const { provider, model, runtimeId } = selection;
    if (!provider || !model) {
      return {};
    }
    const appServer = params.cfg.plugins?.entries?.codex?.config?.appServer;
    if (
      isRecord(appServer) &&
      appServer.homeScope === "user" &&
      shouldUseCodexStatusUsage(provider, runtimeId, sessionEntry)
    ) {
      const native = owner?.authModes?.codex;
      const mode = typeof native === "object" ? native.mode : "native";
      return {
        authLabel: `${mode === "api_key" ? "api-key" : mode} (codex)`,
        nativeCodexHome: true,
      };
    }
    const usesHostAuth =
      !owner ||
      !runtimeId ||
      runtimeId === "openclaw" ||
      runtimeId === "auto" ||
      provider === runtimeId;
    const hasAuthOverride = Object.hasOwn(selection, "authLabelOverride");
    const cli =
      provider === "claude-cli"
        ? await resolveClaudeCliStatusAuth(
            params,
            selection.acceptedProviderIds[0] ?? provider,
            model,
          )
        : undefined;
    const auth: StatusModelAuth =
      cli ??
      (!hasAuthOverride && usesHostAuth
        ? await resolveModelAuthDisplayAsync({
            provider,
            acceptedProviderIds: selection.acceptedProviderIds,
            cfg: params.cfg,
            sessionEntry,
            agentDir: params.agentDir,
            workspaceDir: params.workspaceDir,
            includeExternalProfiles: false,
            requirePinnedProfile: true,
            authStore,
          })
        : { authLabel: "unknown" });
    if (hasAuthOverride) {
      auth.authLabel = selection.authLabelOverride;
    }
    if (auth.authLabel === "sign-in expired" || auth.authLabel === "not signed in") {
      auth.unavailableReason = auth.authLabel;
    }
    if (!decisions?.isCurrent() || !authStore) {
      return auth;
    }
    const entry = findModelInCatalog(decisions.snapshot.entries, provider, model);
    const variants = decisions.snapshot.routeVariants.filter(
      (row) => row.provider === provider && row.id === model,
    );
    const host = decisions.evaluateEntry(
      entry ?? { provider, id: model },
      variants.length ? variants : entry ? [entry] : undefined,
      runtimeId,
    );
    const evaluation = entry ? decisions.evaluateNative(entry, host, runtimeId) : host;
    if (!decisions.isCurrent()) {
      return auth;
    }
    if (evaluation.availability !== true) {
      const unavailable = describeIneligibleProviderAuth({
        cfg: params.cfg,
        store: authStore,
        provider,
        requiredAuthProfileId: pinnedProfileId,
      });
      return unavailable
        ? { ...auth, unavailableReason: INELIGIBLE_PROVIDER_AUTH_LABELS[unavailable.reasonCode] }
        : auth;
    }
    if (evaluation.runtimeAuth && evaluation.runtimeAuth.id !== runtimeId) {
      return auth;
    }
    const endpoint = evaluation.selectedRoute?.baseUrl
      ? formatModelEndpointUrl(evaluation.selectedRoute.baseUrl)
      : undefined;
    if (hasAuthOverride || cli || (usesHostAuth && !evaluation.selectedCredential)) {
      return { ...auth, endpoint };
    }
    const mode =
      evaluation.selectedAuthMode === "api_key" ? "api-key" : evaluation.selectedAuthMode;
    const profileId = evaluation.selectedProfileId;
    const label = profileId
      ? isUserModelAuthProfileId(profileId)
        ? "personal account"
        : resolveAuthProfileDisplayLabel({ cfg: params.cfg, store: authStore, profileId })
      : evaluation.runtimeAuth
        ? runtimeId
        : evaluation.evidence === "provider-config"
          ? "models.json"
          : evaluation.evidence === "environment"
            ? "environment"
            : undefined;
    return {
      authLabel:
        (mode ?? (evaluation.runtimeAuth ? "native" : "unknown")) + (label ? ` (${label})` : ""),
      authProfileId: profileId,
      endpoint,
    };
  };
}
