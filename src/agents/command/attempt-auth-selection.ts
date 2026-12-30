import { resolveMergedModelProviderConfig } from "../../config/model-provider-config.js";
import { resolveCollapsedSessionAuthPinSource } from "../../config/sessions/auth-profile-override-provenance.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { PluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.types.js";
import { resolveAuthProfileOrder } from "../auth-profiles/order.js";
import { refreshAuthProfileQuotaReserves } from "../auth-profiles/quota-reserve-refresh.js";
import { ensureAuthProfileStoreAsync } from "../auth-profiles/store-runtime.js";
import { providersShareAuthScope } from "../provider-auth-aliases.js";
import { buildAgentRuntimeAuthPlan } from "../runtime-plan/auth.js";
import type { AgentAttemptParams, CommandMaintenanceProfiles } from "./attempt-execution.types.js";

type HarnessAuthProfileSelection = {
  authProfileId?: string;
  authProfileIdSource?: "auto" | "user";
  authProfileProvider: string;
  authProfileMode?: string;
};

export function createCommandSuccessfulAuthProfileCallback(
  params: Pick<AgentAttemptParams, "onSuccessfulAuthProfile">,
  selection: CommandMaintenanceProfiles,
) {
  return params.onSuccessfulAuthProfile
    ? (successfulProfileId: string | undefined) =>
        params.onSuccessfulAuthProfile?.({
          authProfileId: successfulProfileId,
          authProfileIdSource: successfulProfileId
            ? successfulProfileId === selection.authProfileId
              ? selection.authProfileIdSource
              : "auto"
            : undefined,
          sessionUserProfileId: selection.sessionUserProfileId,
        })
    : undefined;
}

export function resolveCommandAuthProfileSelection(
  params: Pick<
    AgentAttemptParams,
    | "sessionEntry"
    | "configuredAuthProfileId"
    | "providerOverride"
    | "authProfileProvider"
    | "cfg"
    | "workspaceDir"
    | "metadataSnapshot"
    | "pluginsEnabled"
  >,
): { id: string; source: "auto" | "user" | undefined } | undefined {
  const sessionProfileId = params.sessionEntry?.authProfileOverride?.trim();
  const configuredId = params.configuredAuthProfileId?.trim();
  // An unrelated pin would displace the candidate's account before runtime auth rejects it.
  if (
    sessionProfileId &&
    providersShareAuthScope(params.providerOverride, params.authProfileProvider, {
      config: params.cfg,
      workspaceDir: params.workspaceDir,
      metadataSnapshot: params.pluginsEnabled === false ? { plugins: [] } : params.metadataSnapshot,
    })
  ) {
    const source = resolveCollapsedSessionAuthPinSource(params.sessionEntry);
    if (source !== "auto" || !configuredId) {
      return { id: sessionProfileId, source };
    }
  }
  return configuredId ? { id: configuredId, source: "user" } : undefined;
}

export async function resolveHarnessAuthProfileSelection(params: {
  config: OpenClawConfig;
  agentDir: string;
  workspaceDir: string;
  provider: string;
  authProfileProvider: string;
  modelId?: string;
  sessionAuthProfileId?: string;
  sessionAuthProfileSource?: "auto" | "user";
  harnessId?: string;
  harnessRuntime?: string;
  metadataSnapshot?: PluginMetadataSnapshot;
  providerAuthAliasesEnabled?: boolean;
  allowHarnessAuthProfileForwarding: boolean;
}): Promise<HarnessAuthProfileSelection> {
  const sessionAuthProfileId = params.sessionAuthProfileId?.trim();
  if (
    resolveMergedModelProviderConfig(params.config, params.provider)?.auth === "native-command" &&
    (!sessionAuthProfileId || params.sessionAuthProfileSource === "auto")
  ) {
    return { authProfileProvider: params.authProfileProvider };
  }
  if (sessionAuthProfileId) {
    const credential = (
      await ensureAuthProfileStoreAsync(params.agentDir, {
        allowKeychainPrompt: false,
        externalCliProfileIds: [sessionAuthProfileId],
      })
    ).profiles[sessionAuthProfileId];
    return {
      authProfileId: sessionAuthProfileId,
      authProfileIdSource: params.sessionAuthProfileSource,
      // Keep a missing named account on its candidate so auth preparation can report it
      // as unavailable instead of silently dropping it in favor of the provider default.
      authProfileProvider: credential?.provider ?? params.provider,
      authProfileMode: credential?.type,
    };
  }

  if (!params.allowHarnessAuthProfileForwarding) {
    return { authProfileProvider: params.authProfileProvider };
  }

  const runtimeAuthPlan = buildAgentRuntimeAuthPlan({
    provider: params.provider,
    authProfileProvider: params.authProfileProvider,
    config: params.config,
    workspaceDir: params.workspaceDir,
    ...(params.metadataSnapshot ? { metadataSnapshot: params.metadataSnapshot } : {}),
    providerAuthAliasesEnabled: params.providerAuthAliasesEnabled,
    harnessId: params.harnessId,
    harnessRuntime: params.harnessRuntime,
    allowHarnessAuthProfileForwarding: params.allowHarnessAuthProfileForwarding,
  });
  const harnessAuthProvider = runtimeAuthPlan.harnessAuthProvider;
  if (!harnessAuthProvider) {
    return { authProfileProvider: params.authProfileProvider };
  }

  const store = await ensureAuthProfileStoreAsync(params.agentDir, {
    allowKeychainPrompt: false,
    externalCliProviderIds: [harnessAuthProvider],
  });
  await refreshAuthProfileQuotaReserves({
    cfg: params.config,
    store,
    agentDir: params.agentDir,
    providers: [harnessAuthProvider],
    route: { modelId: params.modelId },
  });
  const authProfileId = resolveAuthProfileOrder({
    cfg: params.config,
    store,
    provider: harnessAuthProvider,
    forModel: params.modelId,
    enforceQuotaReserve: true,
  })[0];

  return authProfileId
    ? {
        authProfileId,
        authProfileIdSource: "auto",
        authProfileProvider: harnessAuthProvider,
      }
    : { authProfileProvider: params.authProfileProvider };
}
