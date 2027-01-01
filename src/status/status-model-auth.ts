import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveAuthProfileDisplayLabel } from "../agents/auth-profiles.js";
import {
  describeIneligibleProviderAuth,
  resolveAuthProfileOrderWithMetadata,
  INELIGIBLE_PROVIDER_AUTH_LABELS,
} from "../agents/auth-profiles/order.js";
import { withPersonalAuthProfileStore } from "../agents/auth-profiles/personal-store.js";
import { CLAUDE_CLI_PROFILE_ID } from "../agents/auth-profiles/profile-ids.js";
import { usesSharedNativeLogin } from "../agents/auth-profiles/quota-reserve-refresh.js";
import {
  describeQuotaReserveState,
  readQuotaReserveState,
} from "../agents/auth-profiles/quota-reserve.js";
import { createEmptyAuthProfileStore } from "../agents/auth-profiles/runtime-snapshot-owner.js";
import { resolveSessionAuthProfilePreference } from "../agents/auth-profiles/selection-preference.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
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
import { prepareUserModelAccountAuthority } from "../state/user-model-account-operations.js";
import { shouldUseCodexSyntheticUsageForRuntime } from "./codex-synthetic-usage.js";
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
  authProfileId?: string;
  nativeCodexHome?: boolean;
  unavailableReason?: string;
};

// A session pin identifies the account, but only the current participant can authorize its use.
export async function withStatusUsageAccount<T>(
  authProfileId: string | undefined,
  requesterProfileId: string | undefined,
  load: (store?: AuthProfileStore) => Promise<T>,
): Promise<T | undefined> {
  if (!authProfileId || !isUserModelAuthProfileId(authProfileId)) {
    return load();
  }
  if (!requesterProfileId) {
    return undefined;
  }
  const account = await prepareUserModelAccountAuthority({
    profileId: requesterProfileId,
    authProfileId,
  });
  if (!account?.isCurrent()) {
    return undefined;
  }
  return withPersonalAuthProfileStore(authProfileId, async (owner) => {
    const store = await owner.read();
    if (!account.isCurrent() || store.profiles[authProfileId]?.provider !== account.provider) {
      return undefined;
    }
    const usage = await load(store);
    return account.isCurrent() ? usage : undefined;
  });
}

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

function listSkippedQuotaReserves(params: {
  cfg: OpenClawConfig;
  store: AuthProfileStore;
  provider: string;
  model: string;
  chosenProfileId?: string;
}) {
  const { cfg, store } = params;
  const route = { cfg, provider: params.provider, modelId: params.model };
  const excluded = usesSharedNativeLogin(route)
    ? undefined
    : resolveAuthProfileOrderWithMetadata({
        cfg,
        store,
        provider: params.provider,
        forModel: params.model,
        enforceQuotaReserve: true,
      }).quotaReserveProfileIds;
  return (excluded ?? []).flatMap((profileId) => {
    const state = readQuotaReserveState({ cfg, store, profileId });
    return state && profileId !== params.chosenProfileId ? [{ profileId, state }] : [];
  });
}

export function resolveCodexStatusUsage(
  { cfg, sessionEntry }: Pick<StatusModelContext, "cfg" | "sessionEntry">,
  provider: string,
  effectiveHarness: string | undefined,
) {
  const appServer = cfg.plugins?.entries?.codex?.config?.appServer;
  const userHome = isRecord(appServer) && appServer.homeScope === "user";
  // A user home belongs to the current runtime. Only a managed home can follow a profile
  // through automatic fallback to OpenClaw.
  const usesCodex = shouldUseCodexSyntheticUsageForRuntime({
    provider,
    effectiveHarness,
    sessionHarnessId:
      userHome || sessionEntry?.agentRuntimeOverrideSource === "user"
        ? undefined
        : sessionEntry?.agentHarnessId,
  });
  return usesCodex ? (userHome ? "native" : "profile") : undefined;
}

export function createStatusModelResolver(params: StatusModelContext) {
  const { owner, sessionEntry } = params;
  const authStore = owner && getPreparedModelRuntimeAuthStore(owner);
  const pinnedProfileId =
    resolveCollapsedSessionAuthPinSource(sessionEntry) === "user"
      ? sessionEntry?.authProfileOverride
      : undefined;
  const prepare = (nativeHome: boolean) =>
    owner && authStore
      ? prepareModelCatalogDecisions({
          cfg: owner.config,
          agentId: params.agentId,
          agentDir: owner.agentDir,
          workspaceDir: owner.workspaceDir,
          snapshot: owner.modelCatalog,
          metadataSnapshot: owner.metadataSnapshot,
          // The user home chooses its own endpoint. Even an unpinned host profile can
          // otherwise select a different route before the native credential is evaluated.
          preparedAuthStore: nativeHome ? createEmptyAuthProfileStore() : authStore,
          preparedRuntimeAuthModes: owner.authModes,
          pluginRegistry: owner.pluginRegistry,
          observationConfig: owner.observationConfig,
          isCurrent: owner.isCurrent,
          preferredProfileId: nativeHome ? undefined : sessionEntry?.authProfileOverride,
          pinnedProfileId: nativeHome ? undefined : pinnedProfileId,
        })
      : undefined;
  let preparation: ReturnType<typeof prepare>;
  let nativePreparation: ReturnType<typeof prepare>;
  const resolveModelAuth = async (selection: {
    provider: string;
    model: string;
    runtimeId?: string;
    acceptedProviderIds: readonly string[];
    authLabelOverride?: string;
  }): Promise<StatusModelAuth & { endpoint?: string }> => {
    const { provider, model, runtimeId } = selection;
    if (!provider || !model) {
      return {};
    }
    const nativeHome = resolveCodexStatusUsage(params, provider, runtimeId) === "native";
    const decisions = await (nativeHome
      ? (nativePreparation ??= prepare(true))
      : (preparation ??= prepare(false)));
    let nativeAuth: StatusModelAuth | undefined;
    if (nativeHome) {
      const native = owner?.authModes?.codex;
      const mode = typeof native === "object" ? native.mode : "native";
      nativeAuth = {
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
    const hasAuthOverride = !nativeHome && Object.hasOwn(selection, "authLabelOverride");
    const cli =
      provider === "claude-cli"
        ? await resolveClaudeCliStatusAuth(
            params,
            selection.acceptedProviderIds[0] ?? provider,
            model,
          )
        : undefined;
    const auth: StatusModelAuth =
      nativeAuth ??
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
      if (nativeHome) {
        return auth;
      }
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
    const mode =
      evaluation.selectedAuthMode === "api_key" ? "api-key" : evaluation.selectedAuthMode;
    if (nativeHome) {
      return evaluation.runtimeAuth
        ? { authLabel: `${mode ?? "native"} (codex)`, nativeCodexHome: true, endpoint }
        : auth;
    }
    if (hasAuthOverride || cli || (usesHostAuth && !evaluation.selectedCredential)) {
      return { ...auth, endpoint };
    }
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
  return async (selection: Parameters<typeof resolveModelAuth>[0]) => {
    const auth = await resolveModelAuth(selection);
    const { authLabel } = auth;
    if (!authStore || !authLabel || auth.nativeCodexHome || authLabel.startsWith("api-key")) {
      return auth;
    }
    const skipped = listSkippedQuotaReserves({
      cfg: params.cfg,
      store: authStore,
      provider: selection.provider,
      model: selection.model,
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
