import { resolveAuthProfileDisplayLabel } from "../agents/auth-profiles.js";
import {
  describeIneligibleProviderAuth,
  INELIGIBLE_PROVIDER_AUTH_LABELS,
  isStoredCredentialCompatibleWithAuthProvider,
} from "../agents/auth-profiles/order.js";
import { CLAUDE_CLI_PROFILE_ID } from "../agents/auth-profiles/profile-ids.js";
import {
  describeQuotaReserveState,
  listQuotaReserveProfileIds,
  readQuotaReserveState,
} from "../agents/auth-profiles/quota-reserve.js";
import { resolveSessionAuthProfilePreference } from "../agents/auth-profiles/selection-preference.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import {
  CliExecutionAuthProfileError,
  readCliExecutionAuthSelection,
} from "../agents/cli-execution-auth.js";
import { resolveModelAuthLabelAsync } from "../agents/model-auth-label.js";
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
import { formatModelEndpointUrl } from "./status-model-endpoint.js";

type StatusModelContext = {
  cfg: OpenClawConfig;
  agentId: string;
  agentDir: string;
  workspaceDir: string;
  sessionEntry?: SessionEntry;
  owner?: PreparedModelRuntimeSnapshot;
  isGroup?: boolean;
};

type StatusModelAuth = {
  authLabel?: string;
  requiredAuthProfileId?: string;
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
      return { authLabel: "native (claude-cli)", requiredAuthProfileId: CLAUDE_CLI_PROFILE_ID };
    }
    const { profileId } = selection;
    const mode = store.profiles[profileId]?.type;
    const label = isUserModelAuthProfileId(profileId)
      ? "personal account"
      : resolveAuthProfileDisplayLabel({ cfg: params.cfg, store, profileId });
    return {
      authLabel: `${mode === "api_key" ? "api-key" : (mode ?? "unknown")} (${label})`,
      requiredAuthProfileId: profileId,
    };
  } catch (error) {
    if (!(error instanceof CliExecutionAuthProfileError)) {
      throw error;
    }
    return { authLabel: "unknown" };
  }
}

function listSkippedQuotaReserves(params: {
  cfg: OpenClawConfig;
  store: AuthProfileStore;
  provider: string;
  chosenProfileId?: string;
}) {
  const { cfg, store } = params;
  return listQuotaReserveProfileIds(cfg, store).flatMap((profileId) => {
    const credential = store.profiles[profileId];
    const state = readQuotaReserveState({ cfg, store, profileId });
    return credential &&
      state?.checked &&
      state.status !== "available" &&
      profileId !== params.chosenProfileId &&
      isStoredCredentialCompatibleWithAuthProvider({ cfg, provider: params.provider, credential })
      ? [{ profileId, state }]
      : [];
  });
}

export function createStatusModelResolver(params: StatusModelContext) {
  const { owner, sessionEntry } = params;
  const authStore = owner && getPreparedModelRuntimeAuthStore(owner);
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
          pinnedProfileId:
            sessionEntry?.authProfileOverrideSource === "user"
              ? sessionEntry.authProfileOverride
              : undefined,
          profileProvider: sessionEntry?.providerOverride ?? sessionEntry?.modelProvider,
        })
      : undefined;
  const resolveModelAuth = async (selection: {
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
    const auth: StatusModelAuth = cli ?? {
      authLabel:
        !hasAuthOverride && usesHostAuth
          ? await resolveModelAuthLabelAsync({
              provider,
              acceptedProviderIds: selection.acceptedProviderIds,
              cfg: params.cfg,
              sessionEntry,
              agentDir: params.agentDir,
              workspaceDir: params.workspaceDir,
              includeExternalProfiles: false,
              authStore,
            })
          : "unknown",
    };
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
        requiredAuthProfileId:
          sessionEntry?.authProfileOverrideSource === "user"
            ? sessionEntry.authProfileOverride
            : undefined,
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
      endpoint,
    };
  };
  return async (selection: Parameters<typeof resolveModelAuth>[0]) => {
    const auth = await resolveModelAuth(selection);
    const { authLabel } = auth;
    if (!authStore || !authLabel) {
      return auth;
    }
    const skipped = listSkippedQuotaReserves({
      cfg: params.cfg,
      store: authStore,
      provider: selection.provider,
      chosenProfileId:
        resolveCollapsedSessionAuthPinSource(sessionEntry) === "user"
          ? sessionEntry?.authProfileOverride
          : undefined,
    }).map(({ profileId, state }) => ({
      name: isUserModelAuthProfileId(profileId)
        ? "personal account"
        : resolveAuthProfileDisplayLabel({ cfg: params.cfg, store: authStore, profileId }),
      reason: describeQuotaReserveState(state),
    }));
    const primary = params.isGroup
      ? skipped.reduce((label, { name }) => label.replace(` (${name})`, ""), authLabel)
      : authLabel;
    return {
      ...auth,
      authLabel: [
        primary,
        ...skipped.map(
          ({ name, reason }) => `skipped ${params.isGroup ? "account" : name} (${reason})`,
        ),
      ].join(" · "),
    };
  };
}
