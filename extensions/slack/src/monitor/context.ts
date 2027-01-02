import type { App } from "@slack/bolt";
import {
  WebAPIHTTPError,
  WebAPIPlatformError,
  WebAPIRateLimitedError,
  WebAPIRequestError,
} from "@slack/web-api";
import { formatAllowlistMatchMeta } from "openclaw/plugin-sdk/allow-from";
import type { ChannelRuntimeSurface } from "openclaw/plugin-sdk/channel-contract";
import type { PluginRuntime } from "openclaw/plugin-sdk/channel-core";
import type {
  OpenClawConfig,
  SlackSlashCommandConfig,
  GroupPolicy,
} from "openclaw/plugin-sdk/config-contracts";
import { createDedupeCache } from "openclaw/plugin-sdk/dedupe-runtime";
import { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";
import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
import { logVerbose, getChildLogger } from "openclaw/plugin-sdk/runtime-env";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { normalizeStringEntriesLower } from "openclaw/plugin-sdk/string-normalization-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { formatSlackError } from "../errors.js";
import { buildSlackChannelIdCandidates } from "../group-policy.js";
import { getOptionalSlackRuntime } from "../runtime.js";
import { renameSlackSession, setSlackSessionStatus } from "../session-status.js";
import type { SlackMessageEvent } from "../types.js";
import {
  readCachedSlackUserProfile,
  resetSlackUserProfileCache,
  resolveSlackUserProfile,
} from "../user-profiles.js";
import { normalizeSlackSlug } from "./allow-list.js";
import { createSlackAssistantThreadContextStore } from "./assistant-thread-context.js";
import { resolveSlackChannelConfig, type SlackChannelConfigEntries } from "./channel-config.js";
import { normalizeSlackChannelType, parseSlackChannelType } from "./channel-type.js";
import type { SlackIdentityHealth, SlackInstallationIdentity } from "./enterprise-install.js";
import type { SlackEventScope } from "./event-scope.js";
import { readLruMapEntry, writeLruMapEntry } from "./lru-map-cache.js";
import { saveRemoteMedia } from "./media.runtime.js";
import { isSlackChannelAllowedByPolicy } from "./policy.js";
import {
  createSlackRuntimeContextReader,
  type resolveSlackMonitorPolicy,
} from "./runtime-policy.js";
import { isGovSlackClient } from "./slack-client-kind.js";
import {
  type SlackSuggestedPromptsInput,
  updateSlackSuggestedPrompts,
} from "./suggested-prompts.js";
import { createSlackSystemEventRouteResolver } from "./system-event-session.js";
import { isTransientSlackApiError } from "./transient-api-error.js";

export { buildSlackAssistantThreadMetadata } from "./assistant-thread-context.js";
export type { SlackAssistantThreadContext } from "./assistant-thread-context.js";
export { normalizeSlackChannelType, resolveSlackChatType } from "./channel-type.js";

const SLACK_AGENT_VIEW_STATE_NAMESPACE = "agent-view-workspaces";
const SLACK_AGENT_VIEW_THREAD_STATE_NAMESPACE = "agent-view-threads";
const SLACK_AGENT_VIEW_STATE_MAX_ENTRIES = 4096;
const SLACK_AGENT_VIEW_THREAD_STATE_MAX_ENTRIES = 4096;
const SLACK_MANAGED_THREAD_CACHE_MAX_ENTRIES = 4096;
type StoredSlackAgentViewState = {
  experience: "agent";
  observedAt: number;
};
type StoredSlackManagedThreadState = {
  experience: "managed-thread";
  observedAt: number;
};

type SlackChannelCacheEntry = {
  info: SlackChannelInfo;
  metadataLoaded: boolean;
};

type SlackChannelInfo = {
  name?: string;
  type?: SlackMessageEvent["channel_type"];
  topic?: string;
  purpose?: string;
  lookupFailureCategory?:
    | "rate_limited"
    | "not_found"
    | "permission"
    | "network"
    | "unavailable"
    | "other";
};

function classifySlackChannelLookupFailure(
  error: unknown,
): NonNullable<SlackChannelInfo["lookupFailureCategory"]> {
  if (error instanceof WebAPIRateLimitedError) {
    return "rate_limited";
  }
  if (error instanceof WebAPIHTTPError) {
    if (error.statusCode === 429) {
      return "rate_limited";
    }
    if (error.statusCode === 404) {
      return "not_found";
    }
  }
  if (error instanceof WebAPIPlatformError) {
    if (error.data.error === "ratelimited") {
      return "rate_limited";
    }
    if (error.data.error === "channel_not_found" || error.data.error === "not_found") {
      return "not_found";
    }
    if (error.data.error === "missing_scope" || error.data.error === "not_in_channel") {
      return "permission";
    }
  }
  if (error instanceof WebAPIRequestError) {
    return /^A rate limit was exceeded \(url: .+, retry-after: \d+\)$/.test(error.original.message)
      ? "rate_limited"
      : "network";
  }
  return isTransientSlackApiError(error) ? "unavailable" : "other";
}

type SlackChannelPolicyContext = {
  accountId: string;
  dmEnabled: boolean;
  groupDmEnabled: boolean;
  groupDmChannels: string[];
  installationIdentity: SlackInstallationIdentity;
  channelsConfig?: SlackChannelConfigEntries;
  channelsConfigKeys: string[];
  defaultRequireMention: boolean;
  allowNameMatching: boolean;
  groupPolicy: GroupPolicy;
};

type SlackSessionStatusParams = {
  channelId: string;
  threadTs?: string;
  status: "processing" | "active" | "suspended";
  title?: string;
  eventScope?: SlackEventScope;
};

type SlackSessionTitleParams = Omit<SlackSessionStatusParams, "status"> & {
  threadTs: string;
  title: string;
};

type SlackUserInfo = {
  name?: string;
  imageUrl?: string;
  error?: unknown;
  inactive?: true;
  missingProfileScope?: true;
};

const SLACK_CHANNEL_CACHE_MAX_ENTRIES = 1024;
const SLACK_AVATAR_CACHE_MAX_ENTRIES = 128;
const SLACK_AVATAR_MAX_BYTES = 256 * 1024;
const SLACK_AVATAR_SSRF_POLICY = {
  allowedHostnames: ["avatars.slack-edge.com", "*.slack-edge.com"],
  hostnameAllowlist: ["avatars.slack-edge.com", "*.slack-edge.com"],
};
const SLACK_CHANNEL_DENIAL_WARNING_TTL_MS = 5 * 60_000;
const SLACK_CHANNEL_DENIAL_WARNING_MAX_ENTRIES = 1024;

export type CreateSlackMonitorContextParams = ReturnType<typeof resolveSlackMonitorPolicy> & {
  cfg: OpenClawConfig;
  accountId: string;
  botToken: string;
  lookupToken?: string;
  app: App;
  runtime: RuntimeEnv;
  channelRuntime?: ChannelRuntimeSurface;

  botUserId: string;
  botId?: string;
  identityHealth: SlackIdentityHealth;
  teamId: string;
  apiAppId: string;
  installationIdentity?: SlackInstallationIdentity;

  slashCommand: Required<SlackSlashCommandConfig>;
};

function createSlackMonitorContextFields(
  params: Omit<CreateSlackMonitorContextParams, "lookupToken">,
) {
  let identity = { teamId: params.teamId, apiAppId: params.apiAppId };
  const logger = getChildLogger({ module: "slack-auto-reply" });
  const channelCache = new Map<string, SlackChannelCacheEntry>();
  resetSlackUserProfileCache(params.accountId);
  const avatarCache = new Map<string, string>();
  const pendingAvatars = new Set<string>();
  const channelDenialWarnings = createDedupeCache({
    ttlMs: SLACK_CHANNEL_DENIAL_WARNING_TTL_MS,
    maxSize: SLACK_CHANNEL_DENIAL_WARNING_MAX_ENTRIES,
  });
  const assistantThreadContextStore = createSlackAssistantThreadContextStore({
    accountId: params.accountId,
  });
  const agentViewAccountId = params.accountId;

  let enabled = false;
  let loaded = false;
  let persisted = false;
  let warned = false;
  const managedThreads = new Map<string, true>();

  const warnOnce = (action: string, error: unknown) => {
    if (warned) {
      return;
    }
    warned = true;
    logger.warn({ error: formatSlackError(error) }, `Slack Agent View state failed to ${action}`);
  };

  const createStoreOpener = <T>(namespace: string, maxEntries: number) => {
    let store: PluginStateKeyedStore<T> | undefined;
    return () => {
      if (store) {
        return store;
      }
      const runtime = getOptionalSlackRuntime();
      if (!runtime) {
        return undefined;
      }
      try {
        store = runtime.state.openKeyedStore<T>({ namespace, maxEntries });
        return store;
      } catch (error) {
        warnOnce("open", error);
        return undefined;
      }
    };
  };

  const openWorkspaceStore = createStoreOpener<StoredSlackAgentViewState>(
    SLACK_AGENT_VIEW_STATE_NAMESPACE,
    SLACK_AGENT_VIEW_STATE_MAX_ENTRIES,
  );
  const openThreadStore = createStoreOpener<StoredSlackManagedThreadState>(
    SLACK_AGENT_VIEW_THREAD_STATE_NAMESPACE,
    SLACK_AGENT_VIEW_THREAD_STATE_MAX_ENTRIES,
  );

  const resolveStateKey = (thread?: [channelId: string, threadTs: string]) => {
    const apiAppId = identity.apiAppId;
    return apiAppId
      ? JSON.stringify([
          thread ? "thread" : "workspace",
          agentViewAccountId,
          identity.teamId,
          apiAppId,
          ...(thread ?? []),
        ])
      : undefined;
  };
  const record = async () => {
    enabled = true;
    loaded = true;
    const stateKey = resolveStateKey();
    if (persisted || !stateKey) {
      return;
    }
    const openedStore = openWorkspaceStore();
    if (!openedStore) {
      return;
    }
    try {
      await openedStore.register(stateKey, {
        experience: "agent",
        observedAt: Date.now(),
      });
      persisted = true;
    } catch (error) {
      warnOnce("persist", error);
    }
  };

  const isEnabled = async () => {
    if (enabled) {
      return true;
    }
    if (loaded) {
      return false;
    }
    const stateKey = resolveStateKey();
    if (!stateKey) {
      return false;
    }
    const openedStore = openWorkspaceStore();
    if (!openedStore) {
      return false;
    }
    try {
      const stored = await openedStore.lookup(stateKey);
      loaded = true;
      enabled = stored?.experience === "agent";
      persisted = enabled;
      return enabled;
    } catch (error) {
      warnOnce("load", error);
      return false;
    }
  };

  const managedThreadKey = (channelId: string, threadTs: string) =>
    JSON.stringify([channelId, threadTs]);
  const rememberManagedThread = (key: string) => {
    writeLruMapEntry(managedThreads, key, true, SLACK_MANAGED_THREAD_CACHE_MAX_ENTRIES);
  };

  const recordManagedThread = async (channelId: string, threadTs: string) => {
    const key = managedThreadKey(channelId, threadTs);
    rememberManagedThread(key);
    const stateKey = resolveStateKey([channelId, threadTs]);
    const openedStore = stateKey ? openThreadStore() : undefined;
    if (!openedStore || !stateKey) {
      return;
    }
    try {
      await openedStore.register(stateKey, {
        experience: "managed-thread",
        observedAt: Date.now(),
      });
    } catch (error) {
      warnOnce("persist", error);
    }
  };

  const isManagedThread = async (channelId: string, threadTs: string) => {
    const key = managedThreadKey(channelId, threadTs);
    if (managedThreads.has(key)) {
      return true;
    }
    const stateKey = resolveStateKey([channelId, threadTs]);
    const openedStore = stateKey ? openThreadStore() : undefined;
    if (!openedStore || !stateKey) {
      return false;
    }
    try {
      const stored = await openedStore.lookup(stateKey);
      const found = stored?.experience === "managed-thread";
      if (found) {
        rememberManagedThread(key);
      }
      return found;
    } catch (error) {
      warnOnce("load", error);
      return false;
    }
  };

  const scopedKey = (key: string, eventScope?: SlackEventScope) =>
    eventScope ? `${params.accountId}:${eventScope.teamId}:${key}` : key;

  const rememberSlackChannelType = (
    channelId: string | null | undefined,
    channelType: string | null | undefined,
    eventScope?: SlackEventScope,
  ) => {
    const id = normalizeOptionalString(channelId);
    const normalizedType = parseSlackChannelType(channelType);
    if (!id || !normalizedType) {
      return;
    }
    const cacheKey = scopedKey(id, eventScope);
    const cached = readLruMapEntry(channelCache, cacheKey);
    const type = normalizeSlackChannelType(normalizedType, id);
    if (cached?.info.type === type) {
      return;
    }
    writeLruMapEntry(
      channelCache,
      cacheKey,
      {
        info: { ...cached?.info, type },
        metadataLoaded: cached?.metadataLoaded ?? false,
      },
      SLACK_CHANNEL_CACHE_MAX_ENTRIES,
    );
  };

  const recallSlackChannelType = (
    channelId: string | null | undefined,
    eventScope?: SlackEventScope,
  ): SlackMessageEvent["channel_type"] | undefined => {
    const id = normalizeOptionalString(channelId);
    return id ? readLruMapEntry(channelCache, scopedKey(id, eventScope))?.info.type : undefined;
  };

  const resolveSlackSystemEventRoute = createSlackSystemEventRouteResolver({
    cfg: params.cfg,
    accountId: params.accountId,
    getTeamId: () => identity.teamId,
    mainKey: params.mainKey,
    threadInheritParent: params.threadInheritParent,
    recallSlackChannelType,
  });

  const resolveChannelName = async (
    channelId: string,
    eventScope?: SlackEventScope,
    mode?: "fresh",
  ): Promise<SlackChannelInfo> => {
    const cacheKey = scopedKey(channelId, eventScope);
    const cached = readLruMapEntry(channelCache, cacheKey);
    if (mode !== "fresh" && cached?.metadataLoaded) {
      return cached.info;
    }
    if (cached) {
      cached.metadataLoaded = false;
    }
    try {
      const info = await (eventScope?.client ?? params.app.client).conversations.info({
        token: params.botToken,
        channel: channelId,
      });
      const name = info.channel && "name" in info.channel ? info.channel.name : undefined;
      const channel = info.channel ?? undefined;
      if (mode === "fresh" && (!info.ok || channel?.id !== channelId || !name?.trim())) {
        return { lookupFailureCategory: "other" };
      }
      const type: SlackMessageEvent["channel_type"] | undefined = channel?.is_im
        ? "im"
        : channel?.is_mpim
          ? "mpim"
          : channel?.is_channel
            ? "channel"
            : channel?.is_group
              ? "group"
              : undefined;
      const topic = channel && "topic" in channel ? (channel.topic?.value ?? undefined) : undefined;
      const purpose =
        channel && "purpose" in channel ? (channel.purpose?.value ?? undefined) : undefined;
      const entry: SlackChannelCacheEntry = {
        info: { name, type: cached?.info.type ?? type, topic, purpose },
        metadataLoaded: true,
      };
      writeLruMapEntry(channelCache, cacheKey, entry, SLACK_CHANNEL_CACHE_MAX_ENTRIES);
      return entry.info;
    } catch (error) {
      return {
        ...(mode === "fresh" ? {} : cached?.info),
        lookupFailureCategory: classifySlackChannelLookupFailure(error),
      };
    }
  };

  let warnedMissingProfileScope = false;
  const resolveUserName = async (
    userId: string,
    eventScope?: SlackEventScope,
    mode?: "cache-only" | "interaction" | "fresh",
  ): Promise<SlackUserInfo> => {
    try {
      const scope = {
        accountId: params.accountId,
        teamId: eventScope?.teamId,
        token: params.botToken,
      };
      const profile =
        mode === "cache-only"
          ? readCachedSlackUserProfile(scope, userId)
          : await resolveSlackUserProfile({
              ...scope,
              userId,
              refresh: mode === "fresh",
              client: eventScope?.client ?? params.app.client,
            });
      if (!profile) {
        return {};
      }
      if (profile.inactive) {
        return { inactive: true };
      }
      const name = profile.displayName || profile.realName || profile.handle;
      return { name, imageUrl: profile.imageUrl };
    } catch (error) {
      if (
        (mode === "interaction" || mode === "fresh") &&
        error instanceof WebAPIPlatformError &&
        error.data.error === "missing_scope"
      ) {
        if (!warnedMissingProfileScope) {
          warnedMissingProfileScope = true;
          logger.warn(
            "OpenClaw can't verify the Slack interaction sender. Add the users:read scope to the Slack app and reauthorize it in your workspace.",
          );
        }
        return { error, missingProfileScope: true };
      }
      return { error };
    }
  };

  const resolveUserAvatar = (userId: string, eventScope?: SlackEventScope) => {
    const client = eventScope?.client ?? params.app.client;
    if (isGovSlackClient(client)) {
      return undefined;
    }
    const imageUrl = readCachedSlackUserProfile(
      { accountId: params.accountId, teamId: eventScope?.teamId, token: params.botToken },
      userId,
    )?.imageUrl;
    if (!imageUrl) {
      return undefined;
    }
    const cacheKey = scopedKey(`${userId}\0${imageUrl}`, eventScope);
    const cached = readLruMapEntry(avatarCache, cacheKey);
    if (cached) {
      return cached;
    }
    if (pendingAvatars.has(cacheKey) || pendingAvatars.size >= SLACK_AVATAR_CACHE_MAX_ENTRIES) {
      return undefined;
    }
    pendingAvatars.add(cacheKey);
    void saveRemoteMedia({
      url: imageUrl,
      filePathHint: "conversation-avatar.png",
      maxBytes: SLACK_AVATAR_MAX_BYTES,
      ssrfPolicy: SLACK_AVATAR_SSRF_POLICY,
    })
      .then((media) => {
        writeLruMapEntry(avatarCache, cacheKey, media.path, SLACK_AVATAR_CACHE_MAX_ENTRIES);
      })
      .catch((error: unknown) => {
        logger.debug(
          { error: formatSlackError(error), userId },
          "Slack conversation avatar download failed",
        );
      })
      .finally(() => {
        pendingAvatars.delete(cacheKey);
      });
    return undefined;
  };

  const sessionTitles = new Map<string, string>();
  const recordSlackSessionTitle = (p: SlackSessionTitleParams) => {
    writeLruMapEntry(
      sessionTitles,
      scopedKey(`${p.channelId}:${p.threadTs}`, p.eventScope),
      truncateUtf16Safe(p.title, 200),
      1024,
    );
  };
  // Turns on one thread overlap: a slow "active" from the previous turn must not
  // land after the next turn's "processing".
  const sessionStatusWrites = new KeyedAsyncQueue();
  const updateSessionStatus = async (p: SlackSessionStatusParams) => {
    const key = scopedKey(`${p.channelId}:${p.threadTs}`, p.eventScope);
    const previousTitle = readLruMapEntry(sessionTitles, key);
    const client = p.eventScope?.client ?? params.app.client;
    const updated = await sessionStatusWrites.enqueue(key, () =>
      setSlackSessionStatus({
        ...p,
        client,
        token: params.botToken,
        runtime: params.runtime,
      }),
    );
    if (!updated.ok || p.status !== "processing" || !p.threadTs || p.title === undefined) {
      return updated.ok;
    }
    const title = truncateUtf16Safe(p.title, 200);
    if (readLruMapEntry(sessionTitles, key) !== previousTitle) {
      return true;
    }
    if (
      updated.title === title ||
      (previousTitle !== title &&
        (await renameSlackSession({
          client,
          token: params.botToken,
          channelId: p.channelId,
          threadTs: p.threadTs,
          title,
        })))
    ) {
      if (readLruMapEntry(sessionTitles, key) === previousTitle) {
        recordSlackSessionTitle({ ...p, threadTs: p.threadTs, title });
      }
    }
    return true;
  };

  const setSlackSuggestedPrompts = (input: SlackSuggestedPromptsInput) =>
    updateSlackSuggestedPrompts({
      ...input,
      botToken: params.botToken,
      client: params.app.client,
    });

  function isChannelAllowed(
    this: SlackChannelPolicyContext,
    p: {
      teamId?: string;
      channelId?: string;
      channelName?: string;
      channelType?: SlackMessageEvent["channel_type"];
    },
  ) {
    const channelType = normalizeSlackChannelType(p.channelType, p.channelId);
    const isDirectMessage = channelType === "im";
    const isGroupDm = channelType === "mpim";
    const isRoom = channelType === "channel" || channelType === "group";

    if (isDirectMessage && !this.dmEnabled) {
      return false;
    }
    if (isGroupDm && !this.groupDmEnabled) {
      return false;
    }

    if (isGroupDm && this.groupDmChannels.length > 0) {
      const groupDmChannelsLower = new Set(
        normalizeStringEntriesLower(this.groupDmChannels).map((entry) =>
          entry.replace(/^channel:/, ""),
        ),
      );
      const candidates = [
        ...buildSlackChannelIdCandidates(p.channelId, p.teamId, {
          allowUnscoped: this.installationIdentity?.kind !== "enterprise",
        }),
        p.channelName ? `#${p.channelName}` : undefined,
        p.channelName,
        p.channelName ? normalizeSlackSlug(p.channelName) : undefined,
      ]
        .filter((value): value is string => Boolean(value))
        .map((value) => normalizeLowercaseStringOrEmpty(value));
      const permitted =
        groupDmChannelsLower.has("*") ||
        candidates.some((candidate) => groupDmChannelsLower.has(candidate));
      if (!permitted) {
        return false;
      }
    }

    if (isRoom && p.channelId) {
      const channelConfig = resolveSlackChannelConfig({
        teamId: p.teamId,
        allowUnscoped: this.installationIdentity?.kind !== "enterprise",
        channelId: p.channelId,
        channelName: p.channelName,
        channels: this.channelsConfig,
        channelKeys: this.channelsConfigKeys,
        defaultRequireMention: this.defaultRequireMention,
        allowNameMatching: this.allowNameMatching,
      });
      const channelMatchMeta = formatAllowlistMatchMeta(channelConfig);
      const channelAllowed = channelConfig?.allowed !== false;
      const channelAllowlistConfigured = this.channelsConfigKeys.length > 0;
      const allowedByPolicy = isSlackChannelAllowedByPolicy({
        groupPolicy: this.groupPolicy,
        channelAllowlistConfigured,
        channelAllowed,
      });
      const explicitlyDisabled =
        this.groupPolicy !== "disabled" &&
        channelConfig?.allowed === false &&
        channelConfig.matchSource !== undefined;
      const shouldDrop = !allowedByPolicy || (this.groupPolicy === "open" && explicitlyDisabled);
      if (shouldDrop) {
        if (explicitlyDisabled) {
          const reason = "channel_not_allowed";
          const warningKey = `${this.accountId}:${p.teamId ? `${p.teamId}:` : ""}${p.channelId}:${reason}`;
          if (!channelDenialWarnings.peek(warningKey)) {
            channelDenialWarnings.check(warningKey);
            logger.warn(
              {
                provider: "slack",
                accountId: this.accountId,
                channelId: p.channelId,
                reason,
                cause: "channel_disabled",
                groupPolicy: this.groupPolicy,
                matchSource: channelConfig.matchSource,
                matchKey: channelConfig.matchKey,
              },
              "Slack channel denied by configuration",
            );
          }
        }
        logVerbose(
          `slack: drop channel ${p.channelId} (groupPolicy=${this.groupPolicy}, ${channelMatchMeta})`,
        );
        return false;
      }
      logVerbose(`slack: allow channel ${p.channelId} (${channelMatchMeta})`);
    }

    return true;
  }

  const shouldDropMismatchedSlackEvent = (body: unknown) => {
    if (!body || typeof body !== "object") {
      return false;
    }
    const raw = body as {
      api_app_id?: unknown;
      team_id?: unknown;
      team?: { id?: unknown };
    };
    const incomingApiAppId = typeof raw.api_app_id === "string" ? raw.api_app_id : "";
    const incomingTeamId =
      typeof raw.team_id === "string"
        ? raw.team_id
        : typeof raw.team?.id === "string"
          ? raw.team.id
          : "";

    if (identity.apiAppId && incomingApiAppId && incomingApiAppId !== identity.apiAppId) {
      logVerbose(
        `slack: drop event with api_app_id=${incomingApiAppId} (expected ${identity.apiAppId})`,
      );
      return true;
    }
    if (identity.teamId && incomingTeamId && incomingTeamId !== identity.teamId) {
      logVerbose(`slack: drop event with team_id=${incomingTeamId} (expected ${identity.teamId})`);
      return true;
    }
    return false;
  };

  const channelRuntime = params.channelRuntime as PluginRuntime["channel"];
  const fields = {
    ...params,
    buildContext: channelRuntime.inbound.buildContext,
    dispatchReplyFromConfig: channelRuntime?.reply?.dispatchReplyFromConfig,
    installationIdentity: params.installationIdentity ?? {
      kind: "degraded",
      reason: "auth_test_failed",
    },
    logger,
    shouldDropMismatchedSlackEvent,
    resolveSlackSystemEventRoute,
    isChannelAllowed,
    resolveChannelName,
    rememberSlackChannelType,
    recallSlackChannelType,
    resolveUserName,
    resolveUserAvatar,
    setSlackSessionStatus: updateSessionStatus,
    recordSlackSessionTitle,
    getSlackAssistantThreadContext: assistantThreadContextStore.get,
    saveSlackAssistantThreadContext: assistantThreadContextStore.save,
    setSlackSuggestedPrompts,
    recordSlackAgentView: record,
    isSlackAgentView: isEnabled,
    recordSlackManagedViewThread: recordManagedThread,
    isSlackManagedViewThread: isManagedThread,
  };
  return {
    fields,
    bindIdentity(next: { teamId: string; apiAppId: string }) {
      identity = next;
    },
  };
}

type SlackMonitorContextFields = ReturnType<typeof createSlackMonitorContextFields>["fields"];

export type SlackMonitorContext = SlackMonitorContextFields & {
  isInstallationCurrent: () => boolean;
  readRuntimeContext: () => Promise<SlackMonitorContext>;
  isRuntimePolicyCurrent: () => boolean;
};

export function createSlackMonitorContext(
  params: CreateSlackMonitorContextParams,
): SlackMonitorContext {
  const { lookupToken, ...contextParams } = params;
  const built = createSlackMonitorContextFields(contextParams);
  const ctx: SlackMonitorContext = {
    ...built.fields,
    isInstallationCurrent: () => false,
    readRuntimeContext: async () => ctx,
    isRuntimePolicyCurrent: () => false,
  };
  built.bindIdentity(ctx);
  ctx.readRuntimeContext = createSlackRuntimeContextReader(ctx, lookupToken ?? params.botToken);
  return ctx;
}
