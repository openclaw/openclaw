import { randomUUID } from "node:crypto";
import {
  createChannelCommandSource,
  projectChannelCommandText,
} from "openclaw/plugin-sdk/channel-inbound";
import type { ChannelMessageSendResult } from "openclaw/plugin-sdk/channel-outbound";
import { normalizeCommandBody } from "openclaw/plugin-sdk/command-surface";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import {
  asDateTimestampMs,
  asFiniteNumberInRange,
  parseStrictFiniteNumber,
  parseStrictNonNegativeInteger,
  resolveTimerTimeoutMs,
} from "openclaw/plugin-sdk/number-runtime";
import { withTimeout } from "openclaw/plugin-sdk/security-runtime";
import {
  asOptionalRecord,
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
  normalizeOptionalStringifiedId,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { sleep } from "openclaw/plugin-sdk/text-utility-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { snapshotApiCredentials, type ZaloCredentialPayload } from "./credential-persistence.js";
import { buildZaloNameIndex } from "./directory-index.js";
import { normalizeZaloReactionIcon } from "./reaction.js";
import { sendZaloTextWithApi } from "./send-api.js";
import { withZaloSendContext } from "./send-context.js";
import { createZalouserSendReceipt } from "./send-receipt.js";
import {
  getZaloSessionState,
  invalidateApi,
  resetQrLogin,
  type ActiveZaloQrLogin,
} from "./session-runtime.js";
import {
  captureZalouserCredentialsEnv,
  loadStoredZaloCredentials,
  normalizeZalouserCredentialProfile as normalizeProfile,
  refreshStoredZaloCredentials,
} from "./session-state.js";
import type {
  ZaloAuthStatus,
  ZaloEventMessage,
  ZaloGroupContext,
  ZaloGroup,
  ZaloGroupMember,
  ZaloInboundMessage,
  ZaloSendOptions,
  ZaloSendHandoff,
  ZcaFriend,
  ZcaUserInfo,
} from "./types.js";
import {
  type API,
  type GroupInfo,
  type LoginQRCallbackEvent,
  type Message,
  type User,
  createZalo,
} from "./zca-client.js";
import { LoginQRCallbackEventType, ThreadType } from "./zca-constants.js";

const QR_LOGIN_TTL_MS = 3 * 60_000;
const GROUP_INFO_CHUNK_SIZE = 80;
const LISTENER_WATCHDOG_INTERVAL_MS = 30_000;
const ZALO_TIMESTAMP_MS_THRESHOLD = 1_000_000_000_000;
const MAX_SAFE_ZALO_TIMESTAMP_SECONDS = Number.MAX_SAFE_INTEGER / 1000;

type CredentialPersistenceMode = "persist" | "read-only";
type CredentialPersistenceOptions = {
  cfg?: OpenClawConfig;
  credentialPersistence?: CredentialPersistenceMode;
};

type AccountInfoResponse = Awaited<ReturnType<API["fetchAccountInfo"]>>;

function toNumberId(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(Math.trunc(value));
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length > 0) {
      return trimmed.replace(/_\d+$/, "");
    }
  }
  return "";
}

function toStringValue(value: unknown): string {
  return normalizeOptionalStringifiedId(value) ?? "";
}

function normalizeAccountInfoUser(info: AccountInfoResponse): User | null {
  if (!info || typeof info !== "object") {
    return null;
  }
  if ("profile" in info) {
    const profile = (info as { profile?: unknown }).profile;
    if (profile && typeof profile === "object") {
      return profile as User;
    }
    return null;
  }
  return info;
}

function toInteger(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.trunc(value);
  }
  const parsed = Number.parseInt(
    typeof value === "string" ? value : typeof value === "number" ? String(value) : "",
    10,
  );
  return Number.isFinite(parsed) ? parsed : 0;
}

function normalizeMessageContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!content || typeof content !== "object") {
    return "";
  }
  const record = content as Record<string, unknown>;
  const title = typeof record.title === "string" ? record.title.trim() : "";
  const description = typeof record.description === "string" ? record.description.trim() : "";
  const href = typeof record.href === "string" ? record.href.trim() : "";
  const combined = [title, description, href].filter(Boolean).join("\n").trim();
  if (combined) {
    return combined;
  }
  try {
    return JSON.stringify(content);
  } catch {
    return "";
  }
}

function resolveInboundTimestamp(rawTs: unknown): number {
  const parsed =
    typeof rawTs === "number"
      ? rawTs
      : typeof rawTs === "string"
        ? parseStrictFiniteNumber(rawTs)
        : undefined;
  const timestamp = asFiniteNumberInRange(parsed, {
    min: 0,
    minExclusive: true,
    max: Number.MAX_SAFE_INTEGER,
  });
  if (timestamp === undefined) {
    return Date.now();
  }
  if (timestamp > ZALO_TIMESTAMP_MS_THRESHOLD) {
    return asDateTimestampMs(Math.trunc(timestamp)) ?? Date.now();
  }
  if (timestamp > MAX_SAFE_ZALO_TIMESTAMP_SECONDS) {
    return Date.now();
  }
  return asDateTimestampMs(Math.trunc(timestamp * 1000)) ?? Date.now();
}

function extractMentionIds(rawMentions: unknown): string[] {
  if (!Array.isArray(rawMentions)) {
    return [];
  }
  const sink = new Set<string>();
  for (const entry of rawMentions) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const record = entry as { uid?: unknown };
    const id = toNumberId(record.uid);
    if (id) {
      sink.add(id);
    }
  }
  return Array.from(sink);
}

type MentionSpan = {
  start: number;
  end: number;
};

function toNonNegativeInteger(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    const normalized = Math.trunc(value);
    return normalized >= 0 ? normalized : null;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    return parseStrictNonNegativeInteger(value) ?? null;
  }
  return null;
}

function extractMentionSpans(
  rawMentions: unknown,
  ownUserId: string | undefined,
  contentLength: number,
): MentionSpan[] {
  if (!Array.isArray(rawMentions) || contentLength <= 0) {
    return [];
  }
  const spans: MentionSpan[] = [];
  for (const entry of rawMentions) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const record = entry as {
      uid?: unknown;
      pos?: unknown;
      start?: unknown;
      offset?: unknown;
      len?: unknown;
      length?: unknown;
    };
    const uid = toNumberId(record.uid);
    if (!uid || (ownUserId !== undefined && uid !== ownUserId)) {
      continue;
    }
    const startRaw = toNonNegativeInteger(record.pos ?? record.start ?? record.offset);
    const lengthRaw = toNonNegativeInteger(record.len ?? record.length);
    if (startRaw === null || lengthRaw === null || lengthRaw <= 0) {
      continue;
    }
    const start = Math.min(startRaw, contentLength);
    const end = Math.min(start + lengthRaw, contentLength);
    if (end <= start) {
      continue;
    }
    spans.push({ start, end });
  }
  if (spans.length <= 1) {
    return spans;
  }
  spans.sort((a, b) => a.start - b.start);
  const merged: MentionSpan[] = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (!last || span.start > last.end) {
      merged.push({ ...span });
      continue;
    }
    last.end = Math.max(last.end, span.end);
  }
  return merged;
}

function stripOwnMentionsForCommandBody(
  content: string,
  rawMentions: unknown,
  ownUserId: string,
): string {
  if (!content || !ownUserId) {
    return content;
  }
  const spans = extractMentionSpans(rawMentions, ownUserId, content.length);
  if (spans.length === 0) {
    return stripLeadingAtMentionForCommand(content);
  }
  let cursor = 0;
  let output = "";
  for (const span of spans) {
    if (span.start > cursor) {
      output += content.slice(cursor, span.start);
    }
    cursor = Math.max(cursor, span.end);
  }
  output = (output + content.slice(cursor)).trim();
  return output.startsWith("/") && /[\r\n]/.test(output) ? output : output.replace(/\s+/g, " ");
}

function stripLeadingAtMentionForCommand(content: string): string {
  const fallbackMatch = content.match(/^\s*@[^\s]+(?:\s+|[:,-]\s*)([/!][\s\S]*)$/);
  if (!fallbackMatch) {
    return content;
  }
  return expectDefined(fallbackMatch[1], "leading mention command capture").trim();
}

function resolveGroupNameFromMessageData(data: Record<string, unknown>): string | undefined {
  const candidates = [data.groupName, data.gName, data.idToName, data.threadName, data.roomName];
  for (const candidate of candidates) {
    const value = toStringValue(candidate);
    if (value) {
      return value;
    }
  }
  return undefined;
}

function buildEventMessage(data: Record<string, unknown>): ZaloEventMessage | undefined {
  const msgId = toStringValue(data.msgId);
  const cliMsgId = toStringValue(data.cliMsgId);
  const uidFrom = toStringValue(data.uidFrom);
  const idTo = toStringValue(data.idTo);
  if (!msgId || !cliMsgId || !uidFrom || !idTo) {
    return undefined;
  }
  return {
    msgId,
    cliMsgId,
    uidFrom,
    idTo,
    msgType: toStringValue(data.msgType) || "webchat",
    st: toInteger(data.st),
    at: toInteger(data.at),
    cmd: toInteger(data.cmd),
    ts: toStringValue(data.ts) || Date.now(),
  };
}

function mapFriend(friend: User): ZcaFriend {
  return {
    userId: friend.userId,
    displayName: friend.displayName || friend.zaloName || friend.username || friend.userId,
    avatar: friend.avatar || undefined,
  };
}

function mapGroup(groupId: string, group: GroupInfo): ZaloGroup {
  const totalMember =
    typeof group.totalMember === "number" && Number.isFinite(group.totalMember)
      ? group.totalMember
      : undefined;
  return {
    groupId,
    name: group.name?.trim() || groupId,
    memberCount: totalMember,
  };
}

async function ensureApi(
  profile: string,
  timeoutMs?: number,
  credentialPersistence: CredentialPersistenceMode = "persist",
  cfg?: OpenClawConfig,
): Promise<API> {
  const { apiByProfile, apiInitByProfile, credentials } = getZaloSessionState();
  const env = captureZalouserCredentialsEnv();
  const pendingRevocation = credentials.pendingRevocation(profile);
  if (pendingRevocation) {
    await pendingRevocation;
  }
  const cached = apiByProfile.get(profile);
  if (cached) {
    return cached;
  }

  const pending = apiInitByProfile.get(profile);
  if (pending) {
    return await pending;
  }

  const initPromise: Promise<API> = (async () => {
    const isCurrent = () => apiInitByProfile.get(profile) === initPromise;
    const stored = await loadStoredZaloCredentials(profile, env).catch(() => null);
    if (!stored || !isCurrent()) {
      throw new Error(`No saved Zalo session for profile "${profile}"`);
    }
    const zalo = await createZalo();
    const api = await withTimeout(
      zalo.login({
        imei: stored.imei,
        cookie: stored.cookie,
        userAgent: stored.userAgent,
        language: stored.language,
      }),
      timeoutMs ?? resolveTimeoutMs("plugin.zalouser.session-restore", 20_000, cfg),
      { message: `Timed out restoring Zalo session for profile "${profile}"` },
    );
    const persisted =
      credentialPersistence === "persist"
        ? await refreshStoredZaloCredentials(
            profile,
            snapshotApiCredentials(api, stored),
            isCurrent,
            env,
          )
        : stored;
    if (!isCurrent() || !persisted) {
      throw new Error(`Zalo session restore was superseded for profile "${profile}"`);
    }
    credentials.rememberCredentials(profile, persisted);
    apiByProfile.set(profile, api);
    return api;
  })();

  apiInitByProfile.set(profile, initPromise);
  try {
    return await initPromise;
  } finally {
    if (apiInitByProfile.get(profile) === initPromise) {
      apiInitByProfile.delete(profile);
    }
  }
}

async function withZaloApi<T>(
  profileInput: string | null | undefined,
  operation: (api: API) => Promise<T>,
  options: {
    cfg?: OpenClawConfig;
    timeoutMs?: number;
    credentialPersistence?: CredentialPersistenceMode;
    handoff?: ZaloSendHandoff;
  } = {},
): Promise<T> {
  const { credentials } = getZaloSessionState();
  const profile = normalizeProfile(profileInput);
  const credentialPersistence = options.credentialPersistence ?? "persist";
  options.handoff?.signal?.throwIfAborted();
  options.handoff?.assertDirectAdapterHandoff?.();
  const api = await ensureApi(profile, options.timeoutMs, credentialPersistence, options.cfg);
  const result = options.handoff
    ? await withZaloSendContext(options.handoff, () => operation(api))
    : await operation(api);
  if (credentialPersistence === "persist") {
    await credentials.persistApiCredentialsIfChanged(profile, api);
  }
  return result;
}

function isQrLoginFresh(login: ActiveZaloQrLogin): boolean {
  return Date.now() - login.startedAt < QR_LOGIN_TTL_MS;
}

async function fetchGroupsByIds(api: API, ids: string[]): Promise<Map<string, GroupInfo>> {
  const result = new Map<string, GroupInfo>();
  for (let index = 0; index < ids.length; index += GROUP_INFO_CHUNK_SIZE) {
    const chunk = ids.slice(index, index + GROUP_INFO_CHUNK_SIZE);
    const response = await api.getGroupInfo(chunk);
    const map = response.gridInfoMap ?? {};
    for (const [groupId, info] of Object.entries(map)) {
      result.set(groupId, info);
    }
  }
  return result;
}

function extractGroupMembersFromInfo(groupInfo: GroupInfo | undefined): string[] | undefined {
  if (!groupInfo || !Array.isArray(groupInfo.currentMems)) {
    return undefined;
  }
  const members = groupInfo.currentMems
    .map((member) => {
      if (!member || typeof member !== "object") {
        return "";
      }
      const record = member as { dName?: unknown; zaloName?: unknown };
      return toStringValue(record.dName) || toStringValue(record.zaloName);
    })
    .filter(Boolean);
  if (members.length === 0) {
    return undefined;
  }
  return members;
}

export function normalizeZaloInboundMessage(
  message: Message,
  ownUserId?: string,
): ZaloInboundMessage | null {
  const data = message.data;
  const isGroup = message.type === ThreadType.Group;
  const senderId = toNumberId(data.uidFrom);
  const threadId = isGroup
    ? toNumberId(data.idTo)
    : toNumberId(data.uidFrom) || toNumberId(data.idTo);
  if (!threadId || !senderId) {
    return null;
  }
  const content = normalizeMessageContent(data.content);
  const normalizedOwnUserId = toNumberId(ownUserId);
  const mentionIds = extractMentionIds(data.mentions);
  const quote =
    data.quote && typeof data.quote === "object"
      ? (data.quote as Record<string, unknown>)
      : undefined;
  const quoteOwnerId = toNumberId(quote?.ownerId);
  const quotedGlobalMsgId = toStringValue(quote?.globalMsgId);
  const quotedBody = toStringValue(quote?.msg);
  const hasAnyMention = mentionIds.length > 0;
  const canResolveExplicitMention = Boolean(normalizedOwnUserId);
  const wasExplicitlyMentioned = Boolean(
    normalizedOwnUserId && mentionIds.some((id) => id === normalizedOwnUserId),
  );
  const commandSource = createChannelCommandSource(
    content,
    extractMentionSpans(data.mentions, undefined, content.length),
  );
  const commandInvocationText = wasExplicitlyMentioned
    ? stripOwnMentionsForCommandBody(content, data.mentions, normalizedOwnUserId)
    : hasAnyMention && !canResolveExplicitMention
      ? stripLeadingAtMentionForCommand(content)
      : content;
  const commandContent =
    commandSource.ranges.length > 0
      ? normalizeCommandBody(projectChannelCommandText(commandSource), { preserveArguments: true })
      : commandInvocationText;
  const implicitMention = Boolean(
    normalizedOwnUserId && quoteOwnerId && quoteOwnerId === normalizedOwnUserId,
  );
  const eventMessage = buildEventMessage(data);
  const attachmentKind =
    data.msgType === "share.file"
      ? "document"
      : data.msgType === "chat.photo"
        ? "image"
        : data.msgType === "chat.video.msg"
          ? "video"
          : undefined;
  const attachmentContent = asOptionalRecord(data.content);
  return {
    threadId,
    isGroup,
    senderId,
    senderName: typeof data.dName === "string" ? data.dName.trim() || undefined : undefined,
    groupName: isGroup ? resolveGroupNameFromMessageData(data) : undefined,
    content,
    commandContent,
    commandInvocationText,
    commandSource,
    timestampMs: resolveInboundTimestamp(data.ts),
    msgId: typeof data.msgId === "string" ? data.msgId : undefined,
    cliMsgId: typeof data.cliMsgId === "string" ? data.cliMsgId : undefined,
    hasAnyMention,
    canResolveExplicitMention,
    wasExplicitlyMentioned,
    implicitMention,
    quotedGlobalMsgId: quotedGlobalMsgId || undefined,
    quotedBody: quotedBody || undefined,
    eventMessage,
    attachment:
      attachmentKind && typeof attachmentContent?.href === "string"
        ? {
            kind: attachmentKind,
            url: attachmentContent.href,
            fileName:
              attachmentKind === "document"
                ? normalizeOptionalString(attachmentContent.title)
                : undefined,
          }
        : undefined,
  };
}

export async function checkZaloAuthenticated(
  profileInput?: string | null,
  options?: CredentialPersistenceOptions,
): Promise<boolean> {
  const { apiByProfile } = getZaloSessionState();
  const profile = normalizeProfile(profileInput);
  if (!(await loadStoredZaloCredentials(profile).catch(() => null))) {
    return false;
  }
  try {
    const authTimeoutMs = resolveTimeoutMs("plugin.zalouser.auth-check", 12_000, options?.cfg);
    await withZaloApi(
      profile,
      async (api) => {
        try {
          return await withTimeout(api.fetchAccountInfo(), authTimeoutMs, {
            message: "Timed out checking Zalo session",
          });
        } catch (error) {
          if (apiByProfile.get(profile) === api) {
            invalidateApi(profile);
          }
          throw error;
        }
      },
      {
        timeoutMs: authTimeoutMs,
        credentialPersistence: options?.credentialPersistence ?? "persist",
      },
    );
    return true;
  } catch {
    return false;
  }
}

export async function getZaloUserInfo(
  profileInput?: string | null,
  options?: { cfg?: OpenClawConfig; timeoutMs?: number },
): Promise<ZcaUserInfo | null> {
  return await withZaloApi(
    profileInput,
    async (api) => {
      const info = await api.fetchAccountInfo();
      const user = normalizeAccountInfoUser(info);
      if (!user?.userId) {
        return null;
      }
      return {
        userId: user.userId,
        displayName: user.displayName || user.zaloName || user.userId,
        avatar: user.avatar || undefined,
      };
    },
    options,
  );
}

export async function listZaloFriends(
  profileInput?: string | null,
  options?: CredentialPersistenceOptions,
): Promise<ZcaFriend[]> {
  return await withZaloApi(
    profileInput,
    async (api) => {
      const friends = await api.getAllFriends();
      return friends.map(mapFriend);
    },
    options,
  );
}

export async function listZaloFriendsMatching(
  profileInput: string | null | undefined,
  query?: string | null,
  options?: CredentialPersistenceOptions,
): Promise<ZcaFriend[]> {
  const friends = await listZaloFriends(profileInput, options);
  const q = normalizeOptionalLowercaseString(query);
  if (!q) {
    return friends;
  }
  const scored = friends
    .map((friend) => {
      const id = normalizeLowercaseStringOrEmpty(friend.userId);
      const name = normalizeLowercaseStringOrEmpty(friend.displayName);
      const exact = id === q || name === q;
      const includes = id.includes(q) || name.includes(q);
      return { friend, exact, includes };
    })
    .filter((entry) => entry.includes)
    .toSorted((a, b) => Number(b.exact) - Number(a.exact));
  return scored.map((entry) => entry.friend);
}

export async function listZaloGroups(
  profileInput?: string | null,
  options?: CredentialPersistenceOptions,
): Promise<ZaloGroup[]> {
  return await withZaloApi(
    profileInput,
    async (api) => {
      const allGroups = await api.getAllGroups();
      const ids = Object.keys(allGroups.gridVerMap ?? {});
      if (ids.length === 0) {
        return [];
      }
      const details = await fetchGroupsByIds(api, ids);
      return ids.map((id) => {
        const info = details.get(id);
        return info ? mapGroup(id, info) : { groupId: id, name: id };
      });
    },
    options,
  );
}

export async function listZaloGroupsMatching(
  profileInput: string | null | undefined,
  query?: string | null,
  options?: CredentialPersistenceOptions & { includeDirectoryId?: boolean },
): Promise<ZaloGroup[]> {
  const groups = await listZaloGroups(profileInput, options);
  const q = normalizeOptionalLowercaseString(query);
  if (!q) {
    return groups;
  }
  return groups.filter((group) => {
    const id = normalizeLowercaseStringOrEmpty(group.groupId);
    const name = normalizeLowercaseStringOrEmpty(group.name);
    return (
      id.includes(q) || name.includes(q) || (options?.includeDirectoryId && q === `group:${id}`)
    );
  });
}

export async function listZaloGroupMembers(
  profileInput: string | null | undefined,
  groupId: string,
  cfg?: OpenClawConfig,
): Promise<ZaloGroupMember[]> {
  return await withZaloApi(
    profileInput,
    async (api) => {
      const infoResponse = await api.getGroupInfo(groupId);
      const groupInfo = infoResponse.gridInfoMap?.[groupId];
      if (!groupInfo) {
        return [];
      }

      const memberIds = Array.isArray(groupInfo.memberIds)
        ? groupInfo.memberIds.map((id: unknown) => toNumberId(id)).filter(Boolean)
        : [];
      const memVerIds = Array.isArray(groupInfo.memVerList)
        ? groupInfo.memVerList.map((id: unknown) => toNumberId(id)).filter(Boolean)
        : [];
      const currentMembers = Array.isArray(groupInfo.currentMems) ? groupInfo.currentMems : [];

      const currentById = new Map<string, { displayName?: string; avatar?: string }>();
      for (const member of currentMembers) {
        const id = toNumberId(member?.id);
        if (!id) {
          continue;
        }
        currentById.set(id, {
          displayName:
            normalizeOptionalString(member.dName) ?? normalizeOptionalString(member.zaloName),
          avatar: member.avatar || undefined,
        });
      }

      const uniqueIds = Array.from(
        new Set<string>([...memberIds, ...memVerIds, ...currentById.keys()]),
      );

      const profileMap = new Map<string, { displayName?: string; avatar?: string }>();
      if (uniqueIds.length > 0) {
        const profiles = await api.getGroupMembersInfo(uniqueIds);
        for (const [rawId, profileValue] of Object.entries(profiles.profiles)) {
          const id = toNumberId(rawId) || toNumberId(profileValue?.id);
          if (!id || !profileValue) {
            continue;
          }
          profileMap.set(id, {
            displayName:
              normalizeOptionalString(profileValue.displayName) ??
              normalizeOptionalString(profileValue.zaloName),
            avatar: profileValue.avatar || undefined,
          });
        }
      }

      return uniqueIds.map((id) => ({
        userId: id,
        displayName: profileMap.get(id)?.displayName || currentById.get(id)?.displayName || id,
        avatar: profileMap.get(id)?.avatar || currentById.get(id)?.avatar,
      }));
    },
    { cfg },
  );
}

export async function resolveZaloGroupContext(
  profileInput: string | null | undefined,
  groupId: string,
  cfg?: OpenClawConfig,
): Promise<ZaloGroupContext> {
  const { groupContextCache } = getZaloSessionState();
  const profile = normalizeProfile(profileInput);
  const normalizedGroupId = toNumberId(groupId) || groupId.trim();
  if (!normalizedGroupId) {
    throw new Error("groupId is required");
  }
  const { value } = await groupContextCache.read(
    `${profile}:${normalizedGroupId}`,
    () =>
      withZaloApi(
        profile,
        async (api) => {
          const response = await api.getGroupInfo(normalizedGroupId);
          const groupInfo = response.gridInfoMap?.[normalizedGroupId];
          return {
            name: normalizeOptionalString(groupInfo?.name),
            members: extractGroupMembersFromInfo(groupInfo),
          };
        },
        { cfg },
      ),
    { allowStale: false },
  );
  return value;
}

export async function sendZaloTextMessage(
  threadId: string,
  text: string,
  options: ZaloSendOptions = {},
  onDeliveryResult?: (result: ChannelMessageSendResult) => Promise<void> | void,
): Promise<ChannelMessageSendResult> {
  const trimmedThreadId = threadId.trim();
  if (!trimmedThreadId) {
    throw new Error("No threadId provided");
  }

  return await withZaloApi(
    options.profile,
    (api) => sendZaloTextWithApi(api, trimmedThreadId, text, options, onDeliveryResult),
    { handoff: options, cfg: options.cfg },
  );
}

export async function sendZaloTypingEvent(
  threadId: string,
  options: Pick<ZaloSendOptions, "profile" | "isGroup" | "cfg"> = {},
): Promise<void> {
  const trimmedThreadId = threadId.trim();
  if (!trimmedThreadId) {
    throw new Error("No threadId provided");
  }
  await withZaloApi(
    options.profile,
    async (api) => {
      const type = options.isGroup ? ThreadType.Group : ThreadType.User;
      await api.sendTypingEvent(trimmedThreadId, type);
    },
    { cfg: options.cfg },
  );
}

export async function resolveZaloOwnUserId(
  profileInput?: string | null,
  cfg?: OpenClawConfig,
): Promise<string> {
  return await withZaloApi(profileInput, async (api) => toNumberId(api.getOwnId()), { cfg });
}

export async function sendZaloReaction(params: {
  cfg?: OpenClawConfig;
  profile?: string | null;
  threadId: string;
  isGroup?: boolean;
  msgId: string;
  cliMsgId: string;
  emoji: string;
  remove?: boolean;
}): Promise<void> {
  const threadId = params.threadId.trim();
  const msgId = toStringValue(params.msgId);
  const cliMsgId = toStringValue(params.cliMsgId);
  if (!threadId || !msgId || !cliMsgId) {
    throw new Error("threadId, msgId, and cliMsgId are required");
  }
  await withZaloApi(
    params.profile,
    async (api) => {
      const type = params.isGroup ? ThreadType.Group : ThreadType.User;
      const icon = params.remove
        ? { rType: -1, source: 6, icon: "" }
        : normalizeZaloReactionIcon(params.emoji);
      await api.addReaction(icon, {
        data: { msgId, cliMsgId },
        threadId,
        type,
      });
    },
    { cfg: params.cfg },
  );
}

export async function sendZaloDeliveredEvent(params: {
  cfg?: OpenClawConfig;
  profile?: string | null;
  isGroup?: boolean;
  message: ZaloEventMessage;
}): Promise<void> {
  await withZaloApi(
    params.profile,
    async (api) => {
      const type = params.isGroup ? ThreadType.Group : ThreadType.User;
      await api.sendDeliveredEvent(true, params.message, type);
    },
    { cfg: params.cfg },
  );
}

export async function sendZaloSeenEvent(params: {
  cfg?: OpenClawConfig;
  profile?: string | null;
  isGroup?: boolean;
  message: ZaloEventMessage;
}): Promise<void> {
  await withZaloApi(
    params.profile,
    async (api) => {
      const type = params.isGroup ? ThreadType.Group : ThreadType.User;
      await api.sendSeenEvent(params.message, type);
    },
    { cfg: params.cfg },
  );
}

export async function sendZaloLink(
  threadId: string,
  url: string,
  options: ZaloSendOptions = {},
): Promise<ChannelMessageSendResult> {
  const trimmedThreadId = threadId.trim();
  const trimmedUrl = url.trim();
  if (!trimmedThreadId) {
    throw new Error("No threadId provided");
  }
  if (!trimmedUrl) {
    throw new Error("No URL provided");
  }

  return await withZaloApi(
    options.profile,
    async (api) => {
      const type = options.isGroup ? ThreadType.Group : ThreadType.User;
      const response = await api.sendLink(
        { link: trimmedUrl, msg: options.caption },
        trimmedThreadId,
        type,
      );
      const messageId = String(response.msgId);
      return {
        messageId,
        receipt: createZalouserSendReceipt({
          messageId,
          conversationId: trimmedThreadId,
          kind: "card",
        }),
      };
    },
    { handoff: options, cfg: options.cfg },
  );
}

export async function startZaloQrLogin(params: {
  cfg?: OpenClawConfig;
  profile?: string | null;
  force?: boolean;
  timeoutMs?: number;
  beforeCredentialPersistence?: () => Promise<void>;
  assertCredentialPersistenceCurrent?: () => void;
}): Promise<{ qrDataUrl?: string; message: string }> {
  const state = getZaloSessionState();
  const { activeQrLogins, apiByProfile, credentials } = state;
  const profile = normalizeProfile(params.profile);

  if (!params.force && (await checkZaloAuthenticated(profile, { cfg: params.cfg }))) {
    const info = await getZaloUserInfo(profile, { cfg: params.cfg }).catch(() => null);
    const name = info?.displayName ? ` (${info.displayName})` : "";
    return {
      message: `Zalo is already linked${name}.`,
    };
  }

  params.assertCredentialPersistenceCurrent?.();
  if (params.force) {
    await logoutZaloProfile(profile, { assertCurrent: params.assertCredentialPersistenceCurrent });
  }

  let existing = activeQrLogins.get(profile);
  if (
    existing &&
    ((params.beforeCredentialPersistence &&
      existing.beforeCredentialPersistence !== params.beforeCredentialPersistence) ||
      (params.assertCredentialPersistenceCurrent &&
        existing.assertCredentialPersistenceCurrent !== params.assertCredentialPersistenceCurrent))
  ) {
    resetQrLogin(profile);
    existing = undefined;
  }
  if (existing && isQrLoginFresh(existing)) {
    if (existing.qrDataUrl) {
      return {
        qrDataUrl: existing.qrDataUrl,
        message: "QR already active. Scan it with the Zalo app.",
      };
    }
  } else if (existing) {
    resetQrLogin(profile);
  }

  let active = activeQrLogins.get(profile);
  if (!active) {
    const login: ActiveZaloQrLogin = {
      id: randomUUID(),
      startedAt: Date.now(),
      ...(params.beforeCredentialPersistence
        ? { beforeCredentialPersistence: params.beforeCredentialPersistence }
        : {}),
      ...(params.assertCredentialPersistenceCurrent
        ? { assertCredentialPersistenceCurrent: params.assertCredentialPersistenceCurrent }
        : {}),
      connected: false,
      waitPromise: Promise.resolve(),
    };

    login.waitPromise = (async () => {
      let capturedCredentials: ZaloCredentialPayload | null = null;
      try {
        const zalo = await createZalo();
        if (activeQrLogins.get(profile)?.id !== login.id) {
          return;
        }
        const api = await zalo.loginQR(undefined, (event: LoginQRCallbackEvent) => {
          const current = activeQrLogins.get(profile);
          if (!current || current.id !== login.id) {
            event.actions?.abort?.();
            return;
          }

          if (event.actions?.abort) {
            current.abort = () => {
              event.actions?.abort?.();
            };
          }

          switch (event.type) {
            case LoginQRCallbackEventType.QRCodeGenerated: {
              const image = event.data.image.replace(/^data:image\/png;base64,/, "");
              current.qrDataUrl = image.startsWith("data:image")
                ? image
                : `data:image/png;base64,${image}`;
              break;
            }
            case LoginQRCallbackEventType.QRCodeExpired: {
              try {
                event.actions.retry();
              } catch {
                current.error = "QR expired before confirmation. Start login again.";
              }
              break;
            }
            case LoginQRCallbackEventType.QRCodeDeclined: {
              current.error = "QR login was declined on the phone.";
              break;
            }
            case LoginQRCallbackEventType.GotLoginInfo: {
              capturedCredentials = {
                imei: event.data.imei,
                cookie: event.data.cookie,
                userAgent: event.data.userAgent,
              };
              break;
            }
            default:
              break;
          }
        });

        if (!capturedCredentials) {
          const ctx = api.getContext();
          const cookieJar = api.getCookie();
          const cookieJson = cookieJar.toJSON();
          capturedCredentials = {
            imei: ctx.imei,
            cookie: cookieJson?.cookies ?? [],
            userAgent: ctx.userAgent,
            language: ctx.language,
          };
        }

        const assertCurrent = () => {
          login.assertCredentialPersistenceCurrent?.();
          if (activeQrLogins.get(profile)?.id !== login.id) {
            throw new Error("Zalo QR login was superseded before credential persistence");
          }
        };
        assertCurrent();
        await login.beforeCredentialPersistence?.();
        assertCurrent();
        await credentials.writeApiCredentials(profile, api, assertCurrent, capturedCredentials);
        assertCurrent();
        invalidateApi(profile, state);
        apiByProfile.set(profile, api);
        login.connected = true;
      } catch (error) {
        const current = activeQrLogins.get(profile);
        if (current && current.id === login.id) {
          current.error = formatErrorMessage(error);
        }
      }
    })();

    activeQrLogins.set(profile, login);
    active = login;
  }

  const timeoutMs = resolveTimerTimeoutMs(
    params.timeoutMs,
    resolveTimeoutMs("plugin.zalouser.qr-start", 30_000, params.cfg),
    3000,
  );
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (active.error) {
      resetQrLogin(profile);
      return {
        message: `Failed to start QR login: ${active.error}`,
      };
    }
    if (active.connected) {
      resetQrLogin(profile);
      return {
        message: "Zalo already connected.",
      };
    }
    if (active.qrDataUrl) {
      return {
        qrDataUrl: active.qrDataUrl,
        message: "Scan this QR with the Zalo app.",
      };
    }
    await sleep(150);
  }

  return {
    message: "Still preparing QR. Call wait to continue checking login status.",
  };
}

export async function waitForZaloQrLogin(params: {
  cfg?: OpenClawConfig;
  profile?: string | null;
  timeoutMs?: number;
}): Promise<ZaloAuthStatus> {
  const { activeQrLogins } = getZaloSessionState();
  const profile = normalizeProfile(params.profile);
  const active = activeQrLogins.get(profile);

  if (!active) {
    const connected = await checkZaloAuthenticated(profile, { cfg: params.cfg });
    return {
      connected,
      message: connected ? "Zalo session is ready." : "No active Zalo QR login in progress.",
    };
  }

  if (!isQrLoginFresh(active)) {
    resetQrLogin(profile);
    return {
      connected: false,
      message: "QR login expired. Start again to generate a fresh QR code.",
    };
  }

  const timeoutMs = resolveTimerTimeoutMs(
    params.timeoutMs,
    resolveTimeoutMs("plugin.zalouser.qr-wait", 120_000, params.cfg),
    1000,
  );
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (active.error) {
      const message = `Zalo login failed: ${active.error}`;
      resetQrLogin(profile);
      return {
        connected: false,
        message,
      };
    }
    if (active.connected) {
      resetQrLogin(profile);
      return {
        connected: true,
        message: "Login successful.",
      };
    }
    await Promise.race([active.waitPromise, sleep(400)]);
  }

  return {
    connected: false,
    message: "Still waiting for QR scan confirmation.",
  };
}

export async function logoutZaloProfile(
  profileInput?: string | null,
  options?: { assertCurrent?: () => void },
) {
  const { groupContextCache, activeListeners, credentials } = getZaloSessionState();
  const profile = normalizeProfile(profileInput);
  options?.assertCurrent?.();
  resetQrLogin(profile);
  groupContextCache.clear();

  const listener = activeListeners.get(profile);
  if (listener) {
    try {
      listener.stop();
    } catch {}
    activeListeners.delete(profile);
  }

  invalidateApi(profile);
  const cleared = await credentials.clearCredentials(profile, options?.assertCurrent);

  return {
    cleared,
    loggedOut: true,
    message: cleared ? "Logged out and cleared local session." : "No local session to clear.",
  };
}

export async function startZaloListener(params: {
  cfg?: OpenClawConfig;
  accountId: string;
  profile?: string | null;
  abortSignal: AbortSignal;
  onMessage: (message: Message) => void | Promise<void>;
  onError: (error: Error) => void;
}): Promise<{ stop: () => void }> {
  const state = getZaloSessionState();
  const { activeListeners } = state;
  const profile = normalizeProfile(params.profile);
  const api = await withZaloApi(profile, async (apiLocal) => apiLocal, { cfg: params.cfg });
  const existing = activeListeners.get(profile);
  if (existing) {
    throw new Error(
      `Zalo listener already running for profile "${profile}" (account "${existing.accountId}")`,
    );
  }
  if (params.abortSignal.aborted) {
    return { stop: () => {} };
  }
  let stopped = false;
  let lastWatchdogTickAt = Date.now();
  const onConnected = () => clearTimeout(connectTimer);
  const detachTerminalHandlers = () => {
    api.listener.off("error", onError);
    api.listener.off("closed", onClosed);
  };
  const cleanup = () => {
    if (stopped) {
      return;
    }
    stopped = true;
    clearTimeout(connectTimer);
    clearInterval(watchdogTimer);
    params.abortSignal.removeEventListener("abort", cleanup);
    api.listener.off("message", onMessage);
    api.listener.off("connected", onConnected);
    activeListeners.delete(profile);
    invalidateApi(profile, state);
  };
  const failListener = (error: Error) => {
    if (stopped || params.abortSignal.aborted) {
      return;
    }
    cleanup();
    params.onError(error);
  };
  const onError = (error: unknown) => {
    failListener(error instanceof Error ? error : new Error(String(error)));
  };
  const onMessage = (incoming: Message) => {
    if (incoming.isSelf) {
      return;
    }
    void Promise.resolve(params.onMessage(incoming)).catch(onError);
  };
  const onClosed = (code: number, reason: string) => {
    detachTerminalHandlers();
    failListener(new Error(`Zalo listener closed (${code}): ${reason || "no reason"}`));
  };
  const connectTimer = setTimeout(
    () => {
      failListener(new Error("Zalo listener websocket handshake timed out"));
    },
    resolveTimeoutMs("plugin.zalouser.listener-handshake", 30_000, params.cfg),
  );
  connectTimer.unref?.();
  const maxTickGapMs =
    LISTENER_WATCHDOG_INTERVAL_MS +
    resolveTimeoutMs("plugin.zalouser.listener-watchdog-grace", 5_000, params.cfg);
  const watchdogTimer = setInterval(() => {
    const now = Date.now();
    const gapMs = now - lastWatchdogTickAt;
    lastWatchdogTickAt = now;
    if (gapMs <= maxTickGapMs) {
      return;
    }
    failListener(
      new Error(
        `Zalo listener watchdog gap detected (${Math.round(gapMs / 1000)}s): forcing reconnect`,
      ),
    );
  }, LISTENER_WATCHDOG_INTERVAL_MS);
  watchdogTimer.unref?.();
  api.listener.on("message", onMessage);
  api.listener.on("error", onError);
  api.listener.on("closed", onClosed);
  api.listener.on("connected", onConnected);
  params.abortSignal.addEventListener("abort", cleanup, { once: true });
  activeListeners.set(profile, { accountId: params.accountId, stop: cleanup });
  try {
    api.listener.start({ retryOnClose: false });
  } catch (error) {
    cleanup();
    detachTerminalHandlers();
    throw error;
  }
  return { stop: cleanup };
}

function resolveZaloEntries<T>(
  entries: string[],
  byName: Map<string, T[]>,
  resolveMatch: (match: T, matches: T[]) => { id: string; note?: string },
) {
  return entries.map((input) => {
    const trimmed = input.trim();
    if (!trimmed) {
      return { input, resolved: false };
    }
    if (/^\d+$/.test(trimmed)) {
      return { input, resolved: true, id: trimmed };
    }
    const matches = byName.get(normalizeLowercaseStringOrEmpty(trimmed)) ?? [];
    const match = matches[0];
    return match
      ? { input, resolved: true, ...resolveMatch(match, matches) }
      : { input, resolved: false };
  });
}

export async function resolveZaloGroupsByEntries(params: {
  profile?: string | null;
  entries: string[];
  cfg?: OpenClawConfig;
}): Promise<Array<{ input: string; resolved: boolean; id?: string }>> {
  const groups = await listZaloGroups(params.profile, {
    cfg: params.cfg,
    credentialPersistence: "read-only",
  });
  const byName = buildZaloNameIndex(groups, (group) => group.name);

  return resolveZaloEntries(params.entries, byName, (match) => ({ id: match.groupId }));
}

export async function resolveZaloAllowFromEntries(params: {
  profile?: string | null;
  entries: string[];
  cfg?: OpenClawConfig;
}): Promise<Array<{ input: string; resolved: boolean; id?: string; note?: string }>> {
  const friends = await listZaloFriends(params.profile, {
    cfg: params.cfg,
    credentialPersistence: "read-only",
  });
  const byName = buildZaloNameIndex(friends, (friend) => friend.displayName);

  return resolveZaloEntries(params.entries, byName, (match, matches) => ({
    id: match.userId,
    note: matches.length > 1 ? "multiple matches; chose first" : undefined,
  }));
}
