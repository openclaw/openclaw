import { resolveAllowlistMatchByCandidates } from "openclaw/plugin-sdk/allow-from";
import type { StableChannelIngressIdentityParams } from "openclaw/plugin-sdk/channel-ingress-runtime";
import {
  resolveScopeRequireMention,
  resolveScopeToolsPolicy,
  type ScopeTree,
} from "openclaw/plugin-sdk/channel-policy";
import {
  buildChannelKeyCandidates,
  normalizeChannelSlug,
  resolveChannelEntryMatchWithFallback,
} from "openclaw/plugin-sdk/channel-targets";
import {
  mergeNextcloudTalkAccountConfig,
  resolveDefaultNextcloudTalkAccountId,
} from "../configured-state.js";
import type { AllowlistMatch, ChannelGroupContext, GroupToolPolicyConfig } from "../runtime-api.js";
import { resolveNextcloudTalkAccount } from "./accounts.js";
import type { CoreConfig, NextcloudTalkRoomConfig } from "./types.js";

export function normalizeNextcloudTalkAllowEntry(raw: string): string {
  const normalized = raw
    .trim()
    .replace(/^(nextcloud-talk|nc-talk|nc):/i, "")
    .trim()
    .toLowerCase();
  return normalized && normalized !== "*" && !normalized.includes("/")
    ? `users/${normalized}`
    : normalized;
}

export const nextcloudTalkIngressIdentity = {
  key: "nextcloud-talk-user-id",
  authentication: "verified",
  normalize: (value: string) => normalizeNextcloudTalkAllowEntry(value) || null,
  sensitivity: "pii",
  entryIdPrefix: "nextcloud-talk-entry",
} satisfies StableChannelIngressIdentityParams;

export function normalizeNextcloudTalkAllowlist(
  values: Array<string | number> | undefined,
): string[] {
  return (values ?? [])
    .map((value) => normalizeNextcloudTalkAllowEntry(String(value)))
    .filter(Boolean);
}

export function resolveNextcloudTalkAllowlistMatch(params: {
  allowFrom: Array<string | number> | undefined;
  senderId: string;
}): AllowlistMatch<"wildcard" | "id"> {
  const allowFrom = normalizeNextcloudTalkAllowlist(params.allowFrom);
  const senderId = normalizeNextcloudTalkAllowEntry(params.senderId);
  return resolveAllowlistMatchByCandidates({
    allowList: allowFrom,
    candidates: [{ value: senderId, source: "id" }],
  });
}

export function resolveNextcloudTalkRoomMatch(params: {
  rooms?: Record<string, NextcloudTalkRoomConfig>;
  roomToken: string;
}) {
  const rooms = params.rooms ?? {};
  const allowlistConfigured = Object.keys(rooms).length > 0;
  const match = resolveChannelEntryMatchWithFallback({
    entries: rooms,
    keys: buildChannelKeyCandidates(params.roomToken),
    wildcardKey: "*",
    normalizeKey: normalizeChannelSlug,
  });
  const roomConfig = match.entry;
  const allowed = !allowlistConfigured || Boolean(roomConfig);

  return {
    roomConfig,
    allowed,
    allowlistConfigured,
  };
}

export function resolveNextcloudTalkGroupToolPolicy(
  params: ChannelGroupContext,
): GroupToolPolicyConfig | undefined {
  const roomToken = params.groupId?.trim();
  if (!roomToken) {
    return undefined;
  }
  const account = resolveNextcloudTalkAccount({
    cfg: params.cfg as CoreConfig,
    accountId: params.accountId,
  });
  const { tree, toolsPath } = buildNextcloudTalkRoomScope(account.config.rooms, roomToken);
  return resolveScopeToolsPolicy({ tree, path: toolsPath });
}

export function resolveNextcloudTalkGroupSystemPrompt(
  params: ChannelGroupContext & { chatType: string },
): string | undefined {
  const { accountId, cfg, chatType, groupChannel, groupId } = params;
  if (chatType !== "group" || !groupId) {
    return undefined;
  }
  const { rooms } = mergeNextcloudTalkAccountConfig(
    cfg,
    accountId ?? resolveDefaultNextcloudTalkAccountId(cfg),
  );
  const { "*": _wildcard, ...namedRooms } = rooms ?? {};
  return resolveNextcloudTalkRoomMatch({
    rooms: groupChannel ? rooms : namedRooms,
    roomToken: groupId,
  }).roomConfig?.systemPrompt;
}

function buildNextcloudTalkRoomScope(
  rooms: Record<string, NextcloudTalkRoomConfig> | undefined,
  roomToken: string,
) {
  const { "*": defaults, ...scopes } = rooms ?? {};
  const tree: ScopeTree = { defaults, scopes };
  const exactPath = Object.hasOwn(scopes, roomToken) ? [roomToken] : [];
  const toolsMatch = resolveChannelEntryMatchWithFallback({
    entries: scopes,
    keys: buildChannelKeyCandidates(roomToken),
    normalizeKey: normalizeChannelSlug,
  });
  return { tree, exactPath, toolsPath: toolsMatch.matchKey ? [toolsMatch.matchKey] : [] };
}

export function resolveNextcloudTalkGroupRequireMention(params: ChannelGroupContext): boolean {
  if (!params.groupId) {
    return true;
  }
  const account = resolveNextcloudTalkAccount({
    cfg: params.cfg as CoreConfig,
    accountId: params.accountId,
  });
  const { tree, exactPath } = buildNextcloudTalkRoomScope(account.config.rooms, params.groupId);
  return resolveScopeRequireMention({ tree, path: exactPath });
}
