import {
  createAccountListHelpers,
  hasConfiguredAccountValue,
} from "openclaw/plugin-sdk/account-helpers";
import { DEFAULT_ACCOUNT_ID, normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import { resolveAccountKey } from "openclaw/plugin-sdk/account-resolution";
import {
  resolveChannelStreamingBlockEnabled,
  resolveChannelPreviewStreamMode,
  type StreamingMode,
} from "openclaw/plugin-sdk/channel-outbound";
import {
  resolveSecretInputString,
  type SecretInputStringResolutionMode,
} from "openclaw/plugin-sdk/secret-input";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import type {
  MattermostAccountConfig,
  MattermostChatMode,
  MattermostChatTypeKey,
  MattermostReplyToMode,
} from "../types.js";
import {
  createMattermostClient,
  normalizeMattermostBaseUrl,
  type MattermostClient,
} from "./client.js";
import type { OpenClawConfig } from "./runtime-api.js";

type MattermostTokenSource = "env" | "config" | "none";
type MattermostBaseUrlSource = "env" | "config" | "none";
type MattermostCredentialStatus = "available" | "configured_unavailable" | "missing";

export type ResolvedMattermostAccount = {
  accountId: string;
  enabled: boolean;
  name?: string;
  botToken?: string;
  baseUrl?: string;
  botTokenSource: MattermostTokenSource;
  botTokenStatus?: MattermostCredentialStatus;
  baseUrlSource: MattermostBaseUrlSource;
  config: MattermostAccountConfig;
  chatmode?: MattermostChatMode;
  oncharPrefixes?: string[];
  requireMention?: boolean;
  textChunkLimit?: number;
  streamingMode: StreamingMode;
  blockStreaming?: boolean;
};

const {
  listAccountIds: listMattermostAccountIds,
  resolveDefaultAccountId: resolveDefaultMattermostAccountId,
  resolveAccountConfig: mergeMattermostAccountConfig,
} = createAccountListHelpers<MattermostAccountConfig>("mattermost", {
  omitKeys: ["defaultAccount"],
  nestedObjectKeys: ["commands", "botLoopProtection"],
  hasImplicitDefaultAccount: (cfg) => {
    const mattermost = cfg.channels?.mattermost;
    return Boolean(
      mattermost?.baseUrl?.trim() &&
      (hasConfiguredAccountValue(mattermost.botToken) || process.env.MATTERMOST_BOT_TOKEN?.trim()),
    );
  },
});
export { listMattermostAccountIds, resolveDefaultMattermostAccountId };

function resolveMattermostRequireMention(config: MattermostAccountConfig): boolean | undefined {
  if (config.chatmode === "oncall" || config.chatmode === "onchar") {
    return true;
  }
  if (config.chatmode === "onmessage") {
    return false;
  }
  return config.requireMention;
}

function resolveMattermostAccountWithMode(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
  mode: SecretInputStringResolutionMode;
}): ResolvedMattermostAccount {
  const accountId = normalizeAccountId(
    params.accountId ?? resolveDefaultMattermostAccountId(params.cfg),
  );
  const baseEnabled = params.cfg.channels?.mattermost?.enabled !== false;
  const merged = mergeMattermostAccountConfig(params.cfg, accountId);
  const accountEnabled = merged.enabled !== false;
  const enabled = baseEnabled && accountEnabled;

  const allowEnv = accountId === DEFAULT_ACCOUNT_ID;
  const envToken = allowEnv ? process.env.MATTERMOST_BOT_TOKEN?.trim() : undefined;
  const envUrl = allowEnv ? process.env.MATTERMOST_URL?.trim() : undefined;
  const configToken = resolveSecretInputString({
    value: merged.botToken,
    path: `channels.mattermost.accounts.${accountId}.botToken`,
    mode: params.mode,
  });
  const configUrl = merged.baseUrl?.trim();
  const botToken =
    configToken.status === "available"
      ? configToken.value
      : configToken.status === "missing"
        ? envToken
        : undefined;
  const baseUrl = normalizeMattermostBaseUrl(configUrl || envUrl);
  const requireMention = resolveMattermostRequireMention(merged);

  const botTokenSource: MattermostTokenSource =
    configToken.status !== "missing" ? "config" : envToken ? "env" : "none";
  const botTokenStatus: MattermostCredentialStatus =
    configToken.status !== "missing" ? configToken.status : envToken ? "available" : "missing";
  const baseUrlSource: MattermostBaseUrlSource = configUrl ? "config" : envUrl ? "env" : "none";

  return {
    accountId,
    enabled,
    name: normalizeOptionalString(merged.name),
    botToken,
    baseUrl,
    botTokenSource,
    botTokenStatus,
    baseUrlSource,
    config: merged,
    chatmode: merged.chatmode,
    oncharPrefixes: merged.oncharPrefixes,
    requireMention,
    textChunkLimit: merged.textChunkLimit,
    streamingMode: resolveChannelPreviewStreamMode(merged, "partial"),
    blockStreaming: resolveChannelStreamingBlockEnabled(merged),
  };
}

export function resolveMattermostAccount(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
}): ResolvedMattermostAccount {
  return resolveMattermostAccountWithMode({ ...params, mode: "strict" });
}

export function resolveMattermostEventConfig(
  cfg: OpenClawConfig,
  account: ResolvedMattermostAccount,
  client: MattermostClient,
): OpenClawConfig | undefined {
  const channel = cfg.channels?.mattermost;
  const accountKey = resolveAccountKey(channel?.accounts, account.accountId, undefined, undefined, {
    channelId: "mattermost",
  });
  const current = inspectMattermostAccount({ cfg, accountId: account.accountId });
  if (
    !channel ||
    !current.enabled ||
    (accountKey === undefined && (account.accountId !== DEFAULT_ACCOUNT_ID || !current.configured))
  ) {
    return undefined;
  }
  return {
    ...cfg,
    channels: {
      ...cfg.channels,
      mattermost: {
        ...channel,
        accounts: {
          ...channel.accounts,
          [accountKey ?? account.accountId]: {
            ...current.config,
            baseUrl: client.baseUrl,
            botToken: client.token,
            network: {
              ...current.config.network,
              dangerouslyAllowPrivateNetwork:
                account.config.network?.dangerouslyAllowPrivateNetwork === true,
            },
          },
        },
      },
    },
  };
}

export function createMattermostAccountClient(
  account: ResolvedMattermostAccount,
  overrides: { botToken?: string; baseUrl?: string },
  assertRequestCurrent?: () => void,
) {
  const botToken =
    normalizeOptionalString(overrides.botToken) ?? normalizeOptionalString(account.botToken);
  if (!botToken) {
    throw new Error(
      `Mattermost bot token missing for account "${account.accountId}" (set channels.mattermost.accounts.${account.accountId}.botToken or MATTERMOST_BOT_TOKEN for default).`,
    );
  }
  const baseUrl = normalizeMattermostBaseUrl(overrides.baseUrl ?? account.baseUrl);
  if (!baseUrl) {
    throw new Error(
      `Mattermost baseUrl missing for account "${account.accountId}" (set channels.mattermost.accounts.${account.accountId}.baseUrl or MATTERMOST_URL for default).`,
    );
  }
  return {
    baseUrl,
    botToken,
    client: createMattermostClient({
      baseUrl,
      botToken,
      allowPrivateNetwork: account.config.network?.dangerouslyAllowPrivateNetwork === true,
      assertRequestCurrent,
    }),
  };
}

export function inspectMattermostAccount(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
}) {
  const account = resolveMattermostAccountWithMode({ ...params, mode: "inspect" });
  return {
    ...account,
    configured: isMattermostConfigured(account),
    dmPolicy: account.config.dmPolicy ?? "pairing",
  };
}

export function isMattermostConfigured(account: ResolvedMattermostAccount): boolean {
  const tokenConfigured = account.botTokenStatus
    ? account.botTokenStatus !== "missing"
    : Boolean(account.botToken);
  return tokenConfigured && Boolean(account.baseUrl);
}

export function resolveMattermostReplyToMode(
  account: ResolvedMattermostAccount,
  kind: MattermostChatTypeKey,
): MattermostReplyToMode {
  const scopedMode = account.config.replyToModeByChatType?.[kind];
  if (scopedMode !== undefined) {
    return scopedMode;
  }
  if (kind === "direct") {
    return "off";
  }
  return account.config.replyToMode ?? "off";
}
