import {
  mapAllowlistResolutionInputs,
  type BasicAllowlistResolutionEntry,
} from "openclaw/plugin-sdk/allow-from";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { MSTeamsConfig } from "../runtime-api.js";
import { findGraphUsersByExactIdentity } from "./graph-users.js";
import {
  listChannelsForTeamWithPageInfo,
  listTeamsByNameWithPageInfo,
  resolveGraphToken,
  type GraphChannel,
  type GraphGroup,
  type GraphUser,
} from "./graph.js";
import { normalizeMSTeamsConversationId } from "./inbound.js";

type MSTeamsChannelResolution = {
  input: string;
  resolved: boolean;
  teamId?: string;
  graphTeamId?: string;
  teamName?: string;
  channelId?: string;
  channelName?: string;
  note?: string;
};

type StableMSTeamsTeamIdMode = "bot-framework" | "graph";

const MSTEAMS_GROUP_CONVERSATION_ID = /^19:.+@thread\.(?:tacv2|skype|v2)$/i;
const GUID_SHAPE = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const MSTEAMS_GRAPH_ONE_TO_ONE_CHAT_ID = new RegExp(
  `^19:${GUID_SHAPE}_${GUID_SHAPE}@unq\\.gbl\\.spaces$`,
  "i",
);

// A configured allowlist whose entries cannot be turned into stable IDs must stay configured and
// match nothing. Projecting it to an empty list or map would read as "no allowlist" and admit
// everyone, so this placeholder keeps the restriction in force. It must not be an access-group
// reference (operators can define any group name) or any other value an operator can turn into a
// grant. A thread-shaped ID with a reserved suffix cannot equal a real sender ID, display name, or
// conversation ID: Teams conversation IDs end in tacv2, v2, or skype.
const MSTEAMS_UNMATCHABLE_THREAD_ID = "19:openclaw-unresolved-allowlist@thread.unresolved";

/** Keeps a configured but fully unresolvable sender allowlist configured and matching nothing. */
export function keepConfiguredMSTeamsAllowlistActive(
  configured: readonly string[] | undefined,
  projected: string[] | undefined,
): string[] | undefined {
  if (!Array.isArray(configured) || configured.every((entry) => !entry?.trim())) {
    return projected;
  }
  return projected && projected.length > 0 ? projected : [MSTEAMS_UNMATCHABLE_THREAD_ID];
}

function findExactMatches<T extends GraphUser>(
  items: T[],
  query: string,
  fields: readonly ("displayName" | "mail" | "userPrincipalName")[] = ["displayName"],
): T[] {
  const normalized = normalizeLowercaseStringOrEmpty(query);
  const byId = new Map<string, T>();
  for (const item of items) {
    if (!fields.some((field) => normalizeLowercaseStringOrEmpty(item[field]) === normalized)) {
      continue;
    }
    const id = item.id?.trim();
    if (id && !byId.has(id)) {
      byId.set(id, item);
    }
  }
  return [...byId.values()];
}

function normalizeStaticMSTeamsAllowEntry(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  if (trimmed === "*" || /^accessGroup:/i.test(trimmed)) {
    return trimmed;
  }
  const id = normalizeMSTeamsUserInput(trimmed);
  return /^[0-9a-fA-F-]{16,}$/.test(normalizeMSTeamsUserInput(id)) ? id : undefined;
}

function projectStableMSTeamsAllowlist(
  entries: string[] | undefined,
  allowConversations: boolean,
): string[] | undefined {
  if (!entries) {
    return undefined;
  }
  const projected = entries
    .map((entry) => {
      const stable = normalizeStaticMSTeamsAllowEntry(entry);
      if (stable || !allowConversations) {
        return stable;
      }
      const conversationId = normalizeMSTeamsConversationId(normalizeMSTeamsUserInput(entry));
      return MSTEAMS_GROUP_CONVERSATION_ID.test(conversationId) ? conversationId : undefined;
    })
    .filter((entry): entry is string => Boolean(entry));
  return [
    ...new Map(
      projected.map((entry) => [
        allowConversations && MSTEAMS_GROUP_CONVERSATION_ID.test(entry)
          ? `conversation:${entry}`
          : normalizeLowercaseStringOrEmpty(entry),
        entry,
      ]),
    ).values(),
  ];
}

export function projectStableMSTeamsUserAllowlist(entries?: string[]): string[] | undefined {
  return projectStableMSTeamsAllowlist(entries, false);
}

export function projectStableMSTeamsGroupAllowlist(entries?: string[]): string[] | undefined {
  return projectStableMSTeamsAllowlist(entries, true);
}

function stripProviderPrefix(raw: string): string {
  return raw.replace(/^(msteams|teams):/i, "");
}

export function normalizeMSTeamsMessagingTarget(raw: string): string | undefined {
  let trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  trimmed = stripProviderPrefix(trimmed).trim();
  if (/^conversation:/i.test(trimmed)) {
    const id = trimmed.slice("conversation:".length).trim();
    return id ? `conversation:${id}` : undefined;
  }
  if (/^user:/i.test(trimmed)) {
    const id = trimmed.slice("user:".length).trim();
    return id ? `user:${id}` : undefined;
  }
  return trimmed || undefined;
}

export function normalizeMSTeamsUserInput(raw: string): string {
  return stripProviderPrefix(raw)
    .replace(/^(user|conversation):/i, "")
    .trim();
}

export function parseMSTeamsConversationId(raw: string): string | null {
  const trimmed = stripProviderPrefix(raw).trim();
  if (!/^conversation:/i.test(trimmed)) {
    return null;
  }
  return trimmed.slice("conversation:".length).trim();
}

/**
 * Detect whether a raw target string is a supported Microsoft Teams
 * conversation id.
 *
 * Accepts both prefixed and bare formats:
 * - `conversation:<id>` — explicit conversation prefix
 * - `19:abc@thread.tacv2` / `19:abc@thread.skype` / `19:abc@thread.v2` — group or channel
 * - `19:{userId}_{appId}@unq.gbl.spaces` — Graph 1:1 chat thread format
 * - `a:1xxx` — Bot Framework personal (1:1) chat id
 * - `8:orgid:xxx` — Bot Framework org-scoped personal chat id
 */
export function looksLikeMSTeamsConversationId(raw: string): boolean {
  const trimmed = raw.trim();
  return (
    /^conversation:/i.test(trimmed) ||
    MSTEAMS_GROUP_CONVERSATION_ID.test(trimmed) ||
    /^19:.+@unq\.gbl\.spaces$/i.test(trimmed) ||
    /^a:1[A-Za-z0-9_-]+$/i.test(trimmed) ||
    /^8:orgid:[A-Za-z0-9-]+$/i.test(trimmed) ||
    // Preserve tenant-specific thread suffixes beyond the known Graph formats.
    /@thread\b/i.test(trimmed)
  );
}

/**
 * Detect conversation ids plus stable user ids that explicit-target delivery
 * can forward verbatim to the channel adapter.
 */
export function looksLikeMSTeamsTargetId(raw: string): boolean {
  const trimmed = stripProviderPrefix(raw.trim()).trim();
  if (looksLikeMSTeamsConversationId(trimmed)) {
    return true;
  }
  if (/^user:/i.test(trimmed)) {
    // Only treat as an id when the value after `user:` looks like a UUID;
    // display names must fall through to directory lookup.
    const id = trimmed.slice("user:".length).trim();
    return /^[0-9a-fA-F-]{16,}$/.test(id);
  }
  return /^29:[A-Za-z0-9_-]+$/i.test(trimmed);
}

function normalizeMSTeamsTeamKey(raw: string): string | undefined {
  const trimmed = stripProviderPrefix(raw)
    .replace(/^team:/i, "")
    .trim();
  return trimmed || undefined;
}

function normalizeMSTeamsChannelKey(raw?: string | null): string | undefined {
  const trimmed = raw?.trim().replace(/^#/, "").trim() ?? "";
  return trimmed || undefined;
}

function normalizeMSTeamsConversationTargetId(raw: string): string {
  const trimmed = stripProviderPrefix(raw).trim();
  return parseMSTeamsConversationId(trimmed) ?? trimmed;
}

function looksLikeMSTeamsThreadConversationId(raw: string): boolean {
  const normalized = normalizeMSTeamsConversationTargetId(raw);
  return /^19:.+@thread\./i.test(normalized);
}

function isMSTeamsGraphOneToOneChatId(raw: string): boolean {
  return MSTEAMS_GRAPH_ONE_TO_ONE_CHAT_ID.test(normalizeMSTeamsConversationTargetId(raw));
}

function isStableMSTeamsTeamKey(raw: string): boolean {
  return /^[0-9a-fA-F-]{16,}$/.test(raw.trim()) || looksLikeMSTeamsThreadConversationId(raw);
}

function projectStableMSTeamsChannels(
  channels: NonNullable<MSTeamsConfig["teams"]>[string]["channels"],
  options: { keepConfigured?: boolean; allowGraphChatIds?: boolean } = {},
) {
  const projected: NonNullable<typeof channels> = {};
  for (const [channelKey, channelConfig] of Object.entries(channels ?? {})) {
    if (channelKey === "*") {
      projected[channelKey] = channelConfig;
      continue;
    }
    if (
      looksLikeMSTeamsThreadConversationId(channelKey) ||
      (options.allowGraphChatIds && isMSTeamsGraphOneToOneChatId(channelKey))
    ) {
      projected[normalizeMSTeamsConversationTargetId(channelKey)] = channelConfig;
    }
  }
  if (
    options.keepConfigured &&
    Object.keys(channels ?? {}).length > 0 &&
    Object.keys(projected).length === 0
  ) {
    // Every configured channel was a mutable name; an empty map would admit every channel.
    projected[MSTEAMS_UNMATCHABLE_THREAD_ID] = {};
  }
  return projected;
}

/** Drops the unmatchable placeholders once a real entry exists beside them. */
function dropRedundantUnmatchablePlaceholders(
  teams: NonNullable<MSTeamsConfig["teams"]>,
): NonNullable<MSTeamsConfig["teams"]> {
  const realTeamKeys = Object.keys(teams).filter((key) => key !== MSTEAMS_UNMATCHABLE_THREAD_ID);
  const cleaned: NonNullable<MSTeamsConfig["teams"]> = {};
  for (const [teamKey, teamConfig] of Object.entries(teams)) {
    if (teamKey === MSTEAMS_UNMATCHABLE_THREAD_ID && realTeamKeys.length > 0) {
      continue;
    }
    const channels = { ...teamConfig.channels };
    if (Object.keys(channels).length > 1) {
      delete channels[MSTEAMS_UNMATCHABLE_THREAD_ID];
    }
    cleaned[teamKey] = { ...teamConfig, channels };
  }
  return cleaned;
}

function projectStableMSTeamsTeams(
  teams: NonNullable<MSTeamsConfig["teams"]>,
): NonNullable<MSTeamsConfig["teams"]> {
  const projected: NonNullable<MSTeamsConfig["teams"]> = {};
  for (const [teamKey, teamConfig] of Object.entries(teams)) {
    if (teamKey !== "*" && !isStableMSTeamsTeamKey(teamKey)) {
      continue;
    }
    const stableKey = teamKey === "*" ? teamKey : normalizeMSTeamsConversationTargetId(teamKey);
    projected[stableKey] = {
      ...teamConfig,
      channels: projectStableMSTeamsChannels(teamConfig.channels, {
        keepConfigured: true,
        allowGraphChatIds: teamKey === "*",
      }),
    };
  }
  return projected;
}

/** Keeps a configured but fully unresolvable teams allowlist configured and matching nothing. */
function keepConfiguredMSTeamsTeamsActive(
  configured: NonNullable<MSTeamsConfig["teams"]>,
  teams: NonNullable<MSTeamsConfig["teams"]>,
): NonNullable<MSTeamsConfig["teams"]> {
  if (Object.keys(configured).length === 0 || Object.keys(teams).length > 0) {
    return teams;
  }
  return { [MSTEAMS_UNMATCHABLE_THREAD_ID]: {} };
}

export function projectStableMSTeamsTeamsConfig(
  teams: MSTeamsConfig["teams"],
): NonNullable<MSTeamsConfig["teams"]> | undefined {
  if (!teams) {
    return undefined;
  }
  return keepConfiguredMSTeamsTeamsActive(teams, projectStableMSTeamsTeams(teams));
}

export function parseMSTeamsTeamChannelInput(raw: string): { team?: string; channel?: string } {
  const trimmed = stripProviderPrefix(raw).trim();
  if (!trimmed) {
    return {};
  }
  const parts = trimmed.split("/");
  const team = normalizeMSTeamsTeamKey(parts[0] ?? "");
  const channel =
    parts.length > 1 ? normalizeMSTeamsChannelKey(parts.slice(1).join("/")) : undefined;
  return {
    ...(team ? { team } : {}),
    ...(channel ? { channel } : {}),
  };
}

export function parseMSTeamsTeamEntry(
  raw: string,
): { teamKey: string; channelKey?: string } | null {
  const { team, channel } = parseMSTeamsTeamChannelInput(raw);
  if (!team) {
    return null;
  }
  return {
    teamKey: team,
    ...(channel ? { channelKey: channel } : {}),
  };
}

export async function resolveMSTeamsChannelAllowlist(params: {
  cfg: unknown;
  accountId?: string | null;
  entries: string[];
  teamIdMode?: StableMSTeamsTeamIdMode;
}): Promise<MSTeamsChannelResolution[]> {
  let tokenPromise: Promise<string> | undefined;
  const getToken = () => {
    tokenPromise ??= resolveGraphToken(params.cfg, { accountId: params.accountId });
    return tokenPromise;
  };
  return await mapAllowlistResolutionInputs({
    inputs: params.entries,
    mapInput: async (input): Promise<MSTeamsChannelResolution> => {
      const { team, channel } = parseMSTeamsTeamChannelInput(input);
      if (!team) {
        return { input, resolved: false };
      }
      if (looksLikeMSTeamsThreadConversationId(team)) {
        const teamId = normalizeMSTeamsConversationTargetId(team);
        if (!channel) {
          return { input, resolved: true, teamId, teamName: teamId };
        }
        if (!looksLikeMSTeamsThreadConversationId(channel)) {
          return {
            input,
            resolved: false,
            teamId,
            teamName: teamId,
            note: "channel id required for conversation-id team",
          };
        }
        const channelId = normalizeMSTeamsConversationTargetId(channel);
        return {
          input,
          resolved: true,
          teamId,
          teamName: teamId,
          channelId,
          channelName: channelId,
        };
      }
      const token = await getToken();
      let teamMatch: GraphGroup;
      if (/^[0-9a-fA-F-]{16,}$/.test(team)) {
        teamMatch = { id: team, displayName: team };
      } else {
        const result = await listTeamsByNameWithPageInfo(token, team);
        if (result.truncated) {
          return { input, resolved: false, note: "team lookup incomplete" };
        }
        const exactTeams = findExactMatches(result.items, team);
        const [exactTeam] = exactTeams;
        if (!exactTeam) {
          return { input, resolved: false, note: "team not found" };
        }
        if (exactTeams.length > 1) {
          return { input, resolved: false, note: "team name is ambiguous" };
        }
        teamMatch = exactTeam;
      }
      const graphTeamId = teamMatch.id?.trim();
      const teamName = teamMatch.displayName?.trim() || team;
      if (!graphTeamId) {
        return { input, resolved: false, note: "team id missing" };
      }
      const needsChannels = params.teamIdMode !== "graph" || Boolean(channel);
      if (!needsChannels) {
        return {
          input,
          resolved: true,
          teamId: graphTeamId,
          graphTeamId,
          teamName,
        };
      }
      let teamChannels: GraphChannel[];
      try {
        const result = await listChannelsForTeamWithPageInfo(token, graphTeamId);
        if (result.truncated) {
          return { input, resolved: false, note: "channel lookup incomplete" };
        }
        teamChannels = result.items;
      } catch {
        return { input, resolved: false, note: "channel lookup failed" };
      }
      const generalChannels = findExactMatches(teamChannels, "general");
      if (params.teamIdMode !== "graph" && generalChannels.length !== 1) {
        return {
          input,
          resolved: false,
          graphTeamId,
          teamName,
          note:
            generalChannels.length > 1
              ? "General channel is ambiguous"
              : "General channel not found",
        };
      }
      const teamId = generalChannels[0]?.id?.trim() || graphTeamId;
      if (!channel) {
        return {
          input,
          resolved: true,
          teamId,
          graphTeamId,
          teamName,
        };
      }
      const channelById = teamChannels.find((item) => item.id === channel);
      const exactChannels = channelById ? [channelById] : findExactMatches(teamChannels, channel);
      if (exactChannels.length === 0) {
        return { input, resolved: false, note: "channel not found" };
      }
      if (exactChannels.length > 1) {
        return { input, resolved: false, note: "channel name is ambiguous" };
      }
      const channelMatch = exactChannels[0];
      if (!channelMatch?.id) {
        return { input, resolved: false, note: "channel id missing" };
      }
      return {
        input,
        resolved: true,
        teamId,
        graphTeamId,
        teamName,
        channelId: channelMatch.id,
        channelName: channelMatch.displayName ?? channel,
      };
    },
  });
}

export async function resolveMSTeamsTeamsConfig(params: {
  cfg: unknown;
  accountId?: string | null;
  teamIdMode: StableMSTeamsTeamIdMode;
  teams: NonNullable<MSTeamsConfig["teams"]>;
}): Promise<{
  teams: NonNullable<MSTeamsConfig["teams"]>;
  mapping: string[];
  unresolved: string[];
}> {
  const entries: Array<{ input: string; teamKey: string; channelKey?: string }> = [];
  const unresolved: string[] = [];
  for (const [teamKey, teamCfg] of Object.entries(params.teams)) {
    if (teamKey === "*") {
      for (const channelKey of Object.keys(teamCfg?.channels ?? {})) {
        if (
          channelKey !== "*" &&
          !looksLikeMSTeamsThreadConversationId(channelKey) &&
          !isMSTeamsGraphOneToOneChatId(channelKey)
        ) {
          unresolved.push(`${teamKey}/${channelKey}`);
        }
      }
      continue;
    }
    const channelKeys = Object.keys(teamCfg?.channels ?? {}).filter((key) => key !== "*");
    if (channelKeys.length === 0) {
      entries.push({ input: teamKey, teamKey });
      continue;
    }
    for (const channelKey of channelKeys) {
      entries.push({
        input: `${teamKey}/${channelKey}`,
        teamKey,
        channelKey,
      });
    }
  }
  if (entries.length === 0) {
    return {
      teams: projectStableMSTeamsTeamsConfig(params.teams) ?? {},
      mapping: [],
      unresolved,
    };
  }

  const resolved = await resolveMSTeamsChannelAllowlist({
    cfg: params.cfg,
    accountId: params.accountId,
    entries: entries.map((entry) => entry.input),
    teamIdMode: params.teamIdMode,
  });
  const mapping: string[] = [];
  const teams = projectStableMSTeamsTeams(params.teams);

  resolved.forEach((entry, index) => {
    const source = entries[index];
    if (!source) {
      return;
    }
    const sourceTeam = params.teams[source.teamKey] ?? {};
    const resolvedTeamId = params.teamIdMode === "graph" ? entry.graphTeamId : entry.teamId;
    if (!entry.resolved || !resolvedTeamId) {
      unresolved.push(entry.input);
      return;
    }
    mapping.push(
      entry.channelId
        ? `${entry.input}→${resolvedTeamId}/${entry.channelId}`
        : `${entry.input}→${resolvedTeamId}`,
    );
    const existing = teams[resolvedTeamId] ?? {};
    const { channels: _sourceChannels, ...sourceTeamPolicy } = sourceTeam;
    const mergedChannels = {
      ...projectStableMSTeamsChannels(sourceTeam.channels),
      ...existing.channels,
    };
    const mergedTeam = { ...sourceTeamPolicy, ...existing, channels: mergedChannels };
    teams[resolvedTeamId] = mergedTeam;
    if (source.channelKey && entry.channelId) {
      const sourceChannel = sourceTeam.channels?.[source.channelKey];
      if (sourceChannel) {
        teams[resolvedTeamId] = {
          ...mergedTeam,
          channels: {
            ...mergedChannels,
            [entry.channelId]: {
              ...sourceChannel,
              ...mergedChannels?.[entry.channelId],
            },
          },
        };
      }
    }
  });

  return {
    teams: keepConfiguredMSTeamsTeamsActive(
      params.teams,
      dropRedundantUnmatchablePlaceholders(teams),
    ),
    mapping,
    unresolved,
  };
}

export async function resolveMSTeamsUserAllowlist(params: {
  cfg: unknown;
  accountId?: string | null;
  entries: string[];
}): Promise<BasicAllowlistResolutionEntry[]> {
  let tokenPromise: Promise<string> | undefined;
  const getToken = () => {
    tokenPromise ??= resolveGraphToken(params.cfg, { accountId: params.accountId });
    return tokenPromise;
  };
  return await mapAllowlistResolutionInputs({
    inputs: params.entries,
    mapInput: async (input): Promise<BasicAllowlistResolutionEntry> => {
      const query = normalizeMSTeamsUserInput(input);
      if (!query) {
        return { input, resolved: false };
      }
      if (/^[0-9a-fA-F-]{16,}$/.test(query)) {
        return { input, resolved: true, id: query };
      }
      const result = await findGraphUsersByExactIdentity({
        token: await getToken(),
        query,
      });
      if (result.truncated) {
        return { input, resolved: false, note: "user lookup incomplete" };
      }
      const users = findExactMatches(result.items, query, [
        "displayName",
        "mail",
        "userPrincipalName",
      ]);
      const [match] = users;
      if (!match) {
        return { input, resolved: false, note: "user not found" };
      }
      if (users.length > 1) {
        return { input, resolved: false, note: "user identity is ambiguous" };
      }
      return {
        input,
        resolved: true,
        id: match.id,
        name: match.displayName,
      };
    },
  });
}
