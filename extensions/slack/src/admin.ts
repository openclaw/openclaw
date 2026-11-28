import type { WebClient } from "@slack/web-api";
import { DEFAULT_ACCOUNT_ID } from "openclaw/plugin-sdk/account-resolution";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { inspectSlackAccount, type SlackCredentialStatus } from "./account-inspect.js";
import {
  listSlackAccountIds,
  resolveDefaultSlackAccountId,
  resolveSlackAccount,
  resolveSlackOperationToken,
  type SlackTokenSource,
} from "./accounts.js";
import { SlackAdminError } from "./admin-api.js";
import { requiredSlackScopes } from "./app-manifest.js";
import { createSlackLookupClient } from "./client.js";
import { normalizeSlackWebhookPath } from "./http/paths.js";
import { resolveSlackSlashCommandConfig } from "./monitor/commands.js";
import { resolveSlackMonitorPolicy } from "./monitor/runtime-policy.js";

const MAX_USER_LOOKUPS = 100;
const MAX_MEMBER_RESULTS = 25;
const MAX_MEMBER_PAGES = 5;

type Params = Record<string, unknown>;

export type SlackAdminCredential = { source: SlackTokenSource; status: SlackCredentialStatus };

export type SlackAdminAccount = {
  accountId: string;
  name?: string;
  enabled: boolean;
  configured: boolean;
  mode: "socket" | "http" | "relay";
  identity: "bot" | "user";
  webhookPath: string;
  slashCommand: string | null;
  /** Config path that owns this account's settings. */
  configPath: string[];
  /** Effective account settings after root inheritance, without credential values. */
  settings: Record<string, unknown>;
  credentials: Record<
    "botToken" | "appToken" | "userToken" | "signingSecret",
    SlackAdminCredential
  >;
  access: {
    dmEnabled: boolean;
    dmPolicy: string;
    allowFrom: string[];
    groupDmEnabled: boolean;
    groupPolicy: string;
    channels: string[];
    requireMention: boolean;
    replyToMode: string;
    threadHistoryScope: string;
  };
};

export type SlackAdminUser = {
  id: string;
  name: string;
  realName?: string;
  displayName?: string;
  avatar?: string;
};

function optionalString(params: Params, key: string, max = 200): string | undefined {
  const value = params[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || value.length > max) {
    throw new SlackAdminError(
      "INVALID_REQUEST",
      `${key} must be a string of at most ${max} characters.`,
    );
  }
  return value.trim() || undefined;
}

function accountIdParam(cfg: OpenClawConfig, params: Params): string {
  const accountId = optionalString(params, "accountId") ?? resolveDefaultSlackAccountId(cfg);
  if (!listSlackAccountIds(cfg).includes(accountId)) {
    throw new SlackAdminError("INVALID_REQUEST", "That Slack account is not configured.");
  }
  return accountId;
}

function slackFailure(error: unknown, action: string): SlackAdminError {
  const code = (error as { data?: { error?: unknown } })?.data?.error;
  return new SlackAdminError(
    "UNAVAILABLE",
    typeof code === "string" ? `Slack ${action} failed: ${code}` : `Slack ${action} failed.`,
  );
}

const CREDENTIAL_KEYS = new Set([
  "botToken",
  "appToken",
  "userToken",
  "signingSecret",
  "authToken",
]);

function withoutCredentials(value: unknown): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !CREDENTIAL_KEYS.has(key))
      .map(([key, entry]) => [key, key === "relay" && entry ? withoutCredentials(entry) : entry]),
  );
}

export function describeSlackAccounts(cfg: OpenClawConfig) {
  return {
    defaultAccountId: resolveDefaultSlackAccountId(cfg),
    accounts: listSlackAccountIds(cfg).map((accountId) => describeSlackAccount(cfg, accountId)),
  };
}

function describeSlackAccount(cfg: OpenClawConfig, accountId: string): SlackAdminAccount {
  const inspected = inspectSlackAccount({ cfg, accountId });
  const account = resolveSlackAccount({ cfg, accountId });
  const policy = resolveSlackMonitorPolicy(cfg, accountId);
  const slash = resolveSlackSlashCommandConfig(account.config.slashCommand);
  // The implicit default account lives at the channel root; named accounts own an entry.
  const rootOwned =
    accountId === DEFAULT_ACCOUNT_ID && !cfg.channels?.slack?.accounts?.[DEFAULT_ACCOUNT_ID];
  return {
    accountId,
    ...(account.name ? { name: account.name } : {}),
    enabled: account.enabled,
    configured: inspected.configured,
    mode: account.config.mode ?? "socket",
    identity: account.identity,
    webhookPath: normalizeSlackWebhookPath(account.config.webhookPath),
    slashCommand: slash.enabled ? slash.name : null,
    configPath: rootOwned ? ["channels", "slack"] : ["channels", "slack", "accounts", accountId],
    settings: withoutCredentials(account.config),
    credentials: {
      botToken: { source: inspected.botTokenSource, status: inspected.botTokenStatus },
      appToken: { source: inspected.appTokenSource, status: inspected.appTokenStatus },
      userToken: { source: inspected.userTokenSource, status: inspected.userTokenStatus },
      signingSecret: {
        source: inspected.signingSecretSource ?? "none",
        status: inspected.signingSecretStatus ?? "missing",
      },
    },
    access: {
      dmEnabled: policy.dmEnabled,
      dmPolicy: policy.dmPolicy,
      allowFrom: policy.allowFrom,
      groupDmEnabled: policy.groupDmEnabled,
      groupPolicy: policy.groupPolicy,
      channels: policy.channelsConfigKeys,
      requireMention: policy.defaultRequireMention,
      replyToMode: policy.replyToMode,
      threadHistoryScope: policy.threadHistoryScope,
    },
  };
}

function lookupClient(cfg: OpenClawConfig, accountId: string): WebClient {
  const token = resolveSlackOperationToken(resolveSlackAccount({ cfg, accountId }), "read");
  if (!token) {
    throw new SlackAdminError("UNAVAILABLE", "This Slack account has no usable token.");
  }
  return createSlackLookupClient(token);
}

async function grantedScopes(client: WebClient) {
  const result = await client.auth.test();
  return {
    team: { id: result.team_id, name: result.team },
    identity: { id: result.user_id, name: result.user },
    grantedScopes: result.response_metadata?.scopes ?? [],
  };
}

export async function checkSlackAppScopes(cfg: OpenClawConfig, params: Params) {
  const accountId = accountIdParam(cfg, params);
  const account = resolveSlackAccount({ cfg, accountId });
  const token = account.identity === "user" ? account.userToken : account.botToken;
  if (!token) {
    throw new SlackAdminError("UNAVAILABLE", "This Slack account has no usable token.");
  }
  let auth;
  try {
    auth = await grantedScopes(createSlackLookupClient(token));
  } catch (error) {
    throw slackFailure(error, "auth.test");
  }
  const granted = new Set(auth.grantedScopes);
  return {
    accountId,
    ...auth,
    missingScopes: requiredSlackScopes(account.identity).filter((scope) => !granted.has(scope)),
  };
}

function toAdminUser(member: {
  id?: string;
  name?: string;
  real_name?: string;
  profile?: { display_name?: string; image_48?: string };
}): SlackAdminUser | null {
  if (!member.id) {
    return null;
  }
  return {
    id: member.id,
    name: member.name ?? member.id,
    ...(member.real_name ? { realName: member.real_name } : {}),
    ...(member.profile?.display_name ? { displayName: member.profile.display_name } : {}),
    ...(member.profile?.image_48 ? { avatar: member.profile.image_48 } : {}),
  };
}

export async function lookupSlackUsers(cfg: OpenClawConfig, params: Params) {
  const accountId = accountIdParam(cfg, params);
  const ids = params.userIds;
  if (
    !Array.isArray(ids) ||
    ids.length > MAX_USER_LOOKUPS ||
    !ids.every((id) => typeof id === "string" && /^[UW][A-Z0-9]+$/u.test(id))
  ) {
    throw new SlackAdminError(
      "INVALID_REQUEST",
      `userIds must list at most ${MAX_USER_LOOKUPS} Slack user IDs.`,
    );
  }
  const client = lookupClient(cfg, accountId);
  const users = await Promise.all(
    [...new Set(ids as string[])].map(async (user) => {
      try {
        return toAdminUser((await client.users.info({ user })).user ?? {});
      } catch {
        // A deleted or foreign user stays unresolved; the page shows its raw ID.
        return null;
      }
    }),
  );
  return { users: users.filter((user) => user !== null) };
}

export async function searchSlackMembers(cfg: OpenClawConfig, params: Params) {
  const accountId = accountIdParam(cfg, params);
  const query = optionalString(params, "query", 100)?.toLowerCase() ?? "";
  const client = lookupClient(cfg, accountId);
  const members: SlackAdminUser[] = [];
  let cursor: string | undefined;
  try {
    for (let page = 0; page < MAX_MEMBER_PAGES && members.length < MAX_MEMBER_RESULTS; page += 1) {
      const result = await client.users.list({ limit: 200, ...(cursor ? { cursor } : {}) });
      for (const member of result.members ?? []) {
        if (member.deleted || member.is_bot || member.id === "USLACKBOT") {
          continue;
        }
        const haystack = [member.name, member.real_name, member.profile?.display_name, member.id]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        const user = toAdminUser(member);
        if (user && (!query || haystack.includes(query))) {
          members.push(user);
        }
      }
      cursor = result.response_metadata?.next_cursor || undefined;
      if (!cursor) {
        break;
      }
    }
  } catch (error) {
    throw slackFailure(error, "users.list");
  }
  return { members: members.slice(0, MAX_MEMBER_RESULTS), truncated: Boolean(cursor) };
}

const TOKEN_PREFIXES = { botToken: "xoxb-", userToken: "xoxp-", appToken: "xapp-" } as const;

/** Check pasted credentials against Slack before setup saves them; nothing is stored. */
export async function verifySlackCredentials(params: Params) {
  const identity = params.identity === "user" ? "user" : "bot";
  const tokens = Object.fromEntries(
    (Object.keys(TOKEN_PREFIXES) as Array<keyof typeof TOKEN_PREFIXES>).map((key) => {
      const value = optionalString(params, key, 1000);
      if (value && !value.startsWith(TOKEN_PREFIXES[key])) {
        throw new SlackAdminError(
          "INVALID_REQUEST",
          `${key} must start with ${TOKEN_PREFIXES[key]}`,
        );
      }
      return [key, value];
    }),
  ) as Partial<Record<keyof typeof TOKEN_PREFIXES, string>>;
  const primary = identity === "user" ? tokens.userToken : tokens.botToken;
  if (!primary && !tokens.appToken) {
    throw new SlackAdminError(
      "INVALID_REQUEST",
      identity === "user" ? "Paste the user token (xoxp-)." : "Paste the bot token (xoxb-).",
    );
  }
  let appToken: { ok: true } | { ok: false; error: string } | undefined;
  if (tokens.appToken) {
    try {
      await createSlackLookupClient(tokens.appToken).apps.connections.open();
      appToken = { ok: true };
    } catch (error) {
      appToken = { ok: false, error: slackFailure(error, "app token check").message };
    }
  }
  if (!primary) {
    // Replacing only the app-level token: Slack's answer is the whole result.
    if (!appToken?.ok) {
      throw new SlackAdminError("UNAVAILABLE", appToken?.error ?? "Slack app token check failed.");
    }
    return { appToken };
  }
  let auth;
  try {
    auth = await grantedScopes(createSlackLookupClient(primary));
  } catch (error) {
    throw slackFailure(error, "token check");
  }
  const granted = new Set(auth.grantedScopes);
  return {
    ...auth,
    missingScopes: requiredSlackScopes(identity).filter((scope) => !granted.has(scope)),
    ...(appToken ? { appToken } : {}),
  };
}

export type SlackAdminChannel = {
  id: string;
  name: string;
  isPrivate: boolean;
  isMember: boolean;
  members?: number;
};

type SlackConversation = {
  id?: string;
  name?: string;
  is_private?: boolean;
  is_member?: boolean;
  is_archived?: boolean;
  num_members?: number;
};

function toAdminChannel(channel: SlackConversation): SlackAdminChannel | null {
  return channel.id && channel.name && !channel.is_archived
    ? {
        id: channel.id,
        name: channel.name,
        isPrivate: channel.is_private === true,
        isMember: channel.is_member === true,
        ...(typeof channel.num_members === "number" ? { members: channel.num_members } : {}),
      }
    : null;
}

/** Resolve configured channel IDs, or search the workspace's channels by name. */
export async function lookupSlackChannels(cfg: OpenClawConfig, params: Params) {
  const accountId = accountIdParam(cfg, params);
  const client = lookupClient(cfg, accountId);
  const ids = params.channelIds;
  if (ids !== undefined) {
    if (
      !Array.isArray(ids) ||
      ids.length > MAX_USER_LOOKUPS ||
      !ids.every((id) => typeof id === "string" && /^[CGD][A-Z0-9]+$/u.test(id))
    ) {
      throw new SlackAdminError(
        "INVALID_REQUEST",
        `channelIds must list at most ${MAX_USER_LOOKUPS} Slack channel IDs.`,
      );
    }
    const channels = await Promise.all(
      [...new Set(ids as string[])].map(async (channel) => {
        try {
          return toAdminChannel((await client.conversations.info({ channel })).channel ?? {});
        } catch {
          // Channels the app cannot see stay unresolved; the page shows the raw ID.
          return null;
        }
      }),
    );
    return { channels: channels.filter((channel) => channel !== null), truncated: false };
  }
  const query = optionalString(params, "query", 100)?.toLowerCase().replace(/^#/u, "") ?? "";
  const channels: SlackAdminChannel[] = [];
  let cursor: string | undefined;
  try {
    for (let page = 0; page < MAX_MEMBER_PAGES && channels.length < MAX_MEMBER_RESULTS; page += 1) {
      const result = await client.conversations.list({
        limit: 200,
        exclude_archived: true,
        types: "public_channel,private_channel",
        ...(cursor ? { cursor } : {}),
      });
      for (const conversation of result.channels ?? []) {
        const channel = toAdminChannel(conversation);
        if (channel && (!query || channel.name.toLowerCase().includes(query))) {
          channels.push(channel);
        }
      }
      cursor = result.response_metadata?.next_cursor || undefined;
      if (!cursor) {
        break;
      }
    }
  } catch (error) {
    throw slackFailure(error, "conversations.list");
  }
  return { channels: channels.slice(0, MAX_MEMBER_RESULTS), truncated: Boolean(cursor) };
}
