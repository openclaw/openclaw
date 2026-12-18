import { resolveMergedModelProviderConfig } from "../../config/model-provider-config.js";
import { resolveCollapsedSessionAuthPinSource } from "../../config/sessions/auth-profile-override-provenance.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { PluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.types.js";
import {
  isStoredCredentialCompatibleWithAuthProvider,
  resolveAuthProfileOrder,
} from "../auth-profiles/order.js";
import { getPreparedRuntimeAuthProfileStoreSnapshotCore } from "../auth-profiles/runtime-snapshots.js";
import { ensureAuthProfileStoreAsync } from "../auth-profiles/store-runtime.js";
import { resolveModelProviderAuthConfig } from "../model-auth-provider-route.js";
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

export function resolveCommandAuthProfileSelection(params: {
  sessionEntry?: SessionEntry;
  configuredAuthProfileId?: string;
  agentDir?: string;
  providerOverride?: string;
  modelOverride?: string;
  authProfileProvider?: string;
  cfg?: OpenClawConfig;
  workspaceDir?: string;
  metadataSnapshot?: PluginMetadataSnapshot;
}): { id: string; source: "auto" | "user" | undefined } | undefined {
  const sessionProfileId = params.sessionEntry?.authProfileOverride?.trim();
  const credential =
    sessionProfileId && params.agentDir
      ? getPreparedRuntimeAuthProfileStoreSnapshotCore(params.agentDir)?.profiles[sessionProfileId]
      : undefined;
  const config =
    params.providerOverride && sessionProfileId
      ? resolveModelProviderAuthConfig({
          config: params.cfg,
          provider: params.providerOverride,
          modelId: params.modelOverride,
          workspaceDir: params.workspaceDir,
          metadataSnapshot: params.metadataSnapshot,
        })
      : params.cfg;
  const aliasParams = {
    config,
    workspaceDir: params.workspaceDir,
    metadataSnapshot: params.metadataSnapshot,
  };
  const sessionAuthProfileId =
    !params.providerOverride ||
    (credential
      ? isStoredCredentialCompatibleWithAuthProvider({
          cfg: config,
          authAliasLookupParams: aliasParams,
          provider: params.providerOverride,
          credential,
        })
      : !params.authProfileProvider ||
        providersShareAuthScope(params.providerOverride, params.authProfileProvider, aliasParams))
      ? sessionProfileId
      : undefined;
  const sessionAuthProfileSource = resolveCollapsedSessionAuthPinSource(params.sessionEntry);
  return sessionAuthProfileId && sessionAuthProfileSource !== "auto"
    ? { id: sessionAuthProfileId, source: sessionAuthProfileSource }
    : params.configuredAuthProfileId?.trim()
      ? { id: params.configuredAuthProfileId.trim(), source: "user" }
      : sessionAuthProfileId
        ? { id: sessionAuthProfileId, source: sessionAuthProfileSource }
        : undefined;
}

export async function resolveHarnessAuthProfileSelection(params: {
  config: OpenClawConfig;
  agentDir: string;
  workspaceDir: string;
  provider: string;
  authProfileProvider: string;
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
      authProfileProvider: credential?.provider ?? params.authProfileProvider,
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
  const authProfileId = resolveAuthProfileOrder({
    cfg: params.config,
    store,
    provider: harnessAuthProvider,
  })[0];

  return authProfileId
    ? {
        authProfileId,
        authProfileIdSource: "auto",
        authProfileProvider: harnessAuthProvider,
      }
    : { authProfileProvider: params.authProfileProvider };
}
