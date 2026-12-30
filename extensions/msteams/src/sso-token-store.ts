import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import { getMSTeamsRuntime } from "./runtime.js";
import { resolveMSTeamsAccountStateNamespace, toPluginJsonValue } from "./sqlite-state.js";

type MSTeamsSsoStoredToken = {
  connectionName: string;
  userId: string;
  token: string;
  expiresAt?: string;
  updatedAt: string;
};

type MSTeamsSsoTokenStore = {
  get(params: { connectionName: string; userId: string }): Promise<MSTeamsSsoStoredToken | null>;
  save(value: MSTeamsSsoStoredToken): Promise<void>;
  remove(params: { connectionName: string; userId: string }): Promise<boolean>;
};

const MSTEAMS_SSO_TOKENS_NAMESPACE = "sso-tokens";
const MSTEAMS_MAX_SSO_TOKENS = 5000;
const STORE_KEY_VERSION_PREFIX = "v2:";

function makeMSTeamsSsoTokenStoreKey(connectionName: string, userId: string): string {
  return `${STORE_KEY_VERSION_PREFIX}${sha256Hex(JSON.stringify([connectionName, userId]))}`;
}

export function createMSTeamsSsoTokenStoreFs(params?: {
  accountId?: string | null;
}): MSTeamsSsoTokenStore {
  const namespace = resolveMSTeamsAccountStateNamespace(
    MSTEAMS_SSO_TOKENS_NAMESPACE,
    params?.accountId,
  );
  const tokenStore = getMSTeamsRuntime().state.openKeyedStore<MSTeamsSsoStoredToken>({
    namespace,
    maxEntries: MSTEAMS_MAX_SSO_TOKENS,
  });

  return {
    async get({ connectionName, userId }) {
      return (await tokenStore.lookup(makeMSTeamsSsoTokenStoreKey(connectionName, userId))) ?? null;
    },

    async save(token) {
      await tokenStore.register(
        makeMSTeamsSsoTokenStoreKey(token.connectionName, token.userId),
        toPluginJsonValue(token),
      );
    },

    async remove({ connectionName, userId }) {
      return tokenStore.delete(makeMSTeamsSsoTokenStoreKey(connectionName, userId));
    },
  };
}
