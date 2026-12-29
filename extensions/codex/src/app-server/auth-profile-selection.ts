import { resolveDefaultAgentDir } from "openclaw/plugin-sdk/agent-harness-registration";
import type { PluginRuntime } from "openclaw/plugin-sdk/core";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import type { AuthProfileStore } from "openclaw/plugin-sdk/provider-auth";

const loadProviderAuthRuntime = createLazyRuntimeModule(
  () => import("openclaw/plugin-sdk/provider-auth-runtime"),
);

type ProfileAuth = Pick<
  PluginRuntime["modelAuth"],
  "ensureAuthProfileStoreAsync" | "resolveAuthProfileOrder"
>;
type AuthProfileOrderConfig = Parameters<ProfileAuth["resolveAuthProfileOrder"]>[0]["cfg"];
export const CODEX_APP_SERVER_AUTH_PROVIDER = "openai";
const CODEX_APP_SERVER_EXTERNAL_CLI_PROVIDER_IDS = [CODEX_APP_SERVER_AUTH_PROVIDER];

export type CodexAppServerAuthProfileLookup = {
  authProfileId?: string;
  authProfileStore?: AuthProfileStore;
  agentDir?: string;
  config?: AuthProfileOrderConfig;
  enforceQuotaReserve?: boolean;
  /** Model the profile will serve, when known. */
  modelId?: string;
};

export function hasQuotaReserve(config: AuthProfileOrderConfig): boolean {
  return Object.values(config?.auth?.profiles ?? {}).some((profile) => profile.quotaReservePercent);
}

export function isQuotaReserveError(error: unknown): error is Error & { userMessage?: string } {
  return error instanceof Error && "code" in error && error.code === "auth_profile_quota_reserve";
}

export function createCodexAuthProfileSelection({
  ensureAuthProfileStoreAsync,
  resolveAuthProfileOrder,
}: ProfileAuth) {
  function resolveCodexAppServerAuthProfileId(params: {
    authProfileId?: string;
    store: AuthProfileStore;
    config?: AuthProfileOrderConfig;
    enforceQuotaReserve?: boolean;
  }): string | undefined {
    const requested = params.authProfileId?.trim();
    if (requested) {
      return requested;
    }
    return resolveAuthProfileOrder({
      cfg: params.config,
      store: params.store,
      provider: CODEX_APP_SERVER_AUTH_PROVIDER,
      enforceQuotaReserve: params.enforceQuotaReserve,
    })[0]?.trim();
  }

  async function resolveCodexAppServerAuthProfileIdForAgent(
    params: CodexAppServerAuthProfileLookup,
  ): Promise<string | undefined> {
    const requested = params.authProfileId?.trim();
    if (requested) {
      return requested;
    }
    const agentDir = params.agentDir?.trim() || resolveDefaultAgentDir(params.config ?? {});
    const store = await resolveCodexAppServerAuthProfileStore({ ...params, agentDir });
    if (params.enforceQuotaReserve && hasQuotaReserve(params.config)) {
      return selectOutsideQuotaReserve({ ...params, agentDir, store });
    }
    return resolveCodexAppServerAuthProfileId({ ...params, store });
  }

  async function selectOutsideQuotaReserve(params: {
    config?: AuthProfileOrderConfig;
    agentDir: string;
    store: AuthProfileStore;
    preferredProfile?: string;
    modelId?: string;
  }): Promise<string | undefined> {
    const { resolveAutomaticAuthProfileId } = await loadProviderAuthRuntime();
    return resolveAutomaticAuthProfileId({
      cfg: params.config,
      store: params.store,
      agentDir: params.agentDir,
      provider: CODEX_APP_SERVER_AUTH_PROVIDER,
      preferredProfile: params.preferredProfile,
      modelId: params.modelId,
    });
  }

  async function resolveCodexBoundAuthProfileId(
    params: Omit<CodexAppServerAuthProfileLookup, "enforceQuotaReserve">,
  ): Promise<string | undefined> {
    if (!hasQuotaReserve(params.config)) {
      return params.authProfileId;
    }
    const preferredProfile = params.authProfileId?.trim();
    const agentDir = params.agentDir?.trim() || resolveDefaultAgentDir(params.config ?? {});
    const store = await resolveCodexAppServerAuthProfileStore({ ...params, agentDir });
    return preferredProfile && !store.profiles[preferredProfile]
      ? preferredProfile
      : selectOutsideQuotaReserve({ ...params, agentDir, store, preferredProfile });
  }

  async function assertCodexAuthProfileOutsideQuotaReserve(
    params: Omit<CodexAppServerAuthProfileLookup, "enforceQuotaReserve">,
  ): Promise<void> {
    const authProfileId = params.authProfileId?.trim();
    if (!authProfileId) {
      return;
    }
    const agentDir = params.agentDir?.trim() || resolveDefaultAgentDir(params.config ?? {});
    const store = await resolveCodexAppServerAuthProfileStore({ ...params, agentDir });
    const { resolveAutomaticAuthProfileId } = await loadProviderAuthRuntime();
    await resolveAutomaticAuthProfileId({
      cfg: params.config,
      store,
      agentDir,
      provider: CODEX_APP_SERVER_AUTH_PROVIDER,
      preferredProfile: authProfileId,
      keepPreferredProfile: true,
    });
  }

  async function resolveCodexControlAuthProfile(
    params: Omit<CodexAppServerAuthProfileLookup, "enforceQuotaReserve">,
  ): Promise<{ authProfileId?: string; keepAuthProfile: boolean }> {
    if (!hasQuotaReserve(params.config)) {
      return { authProfileId: params.authProfileId, keepAuthProfile: false };
    }
    const attached = params.authProfileId?.trim();
    if (attached) {
      return { authProfileId: attached, keepAuthProfile: true };
    }
    try {
      return {
        authProfileId: await resolveCodexBoundAuthProfileId(params),
        keepAuthProfile: false,
      };
    } catch (error) {
      if (!isQuotaReserveError(error)) {
        throw error;
      }
      return {
        authProfileId: await resolveCodexAppServerAuthProfileIdForAgent(params),
        keepAuthProfile: true,
      };
    }
  }

  async function withCodexAppServerAuthProfileIdAtEffect<T>(
    params: CodexAppServerAuthProfileLookup,
    consume: (reader: { read(): Promise<string | undefined>; assertCurrent(): void }) => Promise<T>,
  ): Promise<T> {
    const requested = params.authProfileId?.trim();
    if (requested) {
      return consume({ read: async () => requested, assertCurrent() {} });
    }
    const agentDir = params.agentDir?.trim() || resolveDefaultAgentDir(params.config ?? {});
    const { withAuthProfileStoreAtEffect } = await loadProviderAuthRuntime();
    return withAuthProfileStoreAtEffect(agentDir, storeOptions(params), (reader) =>
      consume({
        read: async () =>
          resolveCodexAppServerAuthProfileId({ ...params, store: await reader.read() }),
        assertCurrent: () => reader.assertCurrent(),
      }),
    );
  }

  function storeOptions(params: CodexAppServerAuthProfileLookup) {
    return {
      profileId: params.authProfileId,
      allowKeychainPrompt: false,
      config: params.config,
      externalCliProviderIds: CODEX_APP_SERVER_EXTERNAL_CLI_PROVIDER_IDS,
      ...(params.authProfileId ? { externalCliProfileIds: [params.authProfileId] } : {}),
    };
  }

  async function resolveCodexAppServerAuthProfileStore(
    params: CodexAppServerAuthProfileLookup,
  ): Promise<AuthProfileStore> {
    if (params.authProfileStore) {
      return params.authProfileStore;
    }
    return ensureAuthProfileStoreAsync(params.agentDir, storeOptions(params));
  }
  return {
    resolveCodexAppServerAuthProfileId,
    resolveCodexAppServerAuthProfileIdForAgent,
    resolveCodexBoundAuthProfileId,
    resolveCodexControlAuthProfile,
    assertCodexAuthProfileOutsideQuotaReserve,
    withCodexAppServerAuthProfileIdAtEffect,
    resolveCodexAppServerAuthProfileStore,
  };
}
