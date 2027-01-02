import {
  addAllowlistUserEntriesFromConfigEntry,
  buildAllowlistResolutionSummary,
  mergeAllowlist,
  patchAllowlistUsersInConfigEntries,
  summarizeMapping,
} from "openclaw/plugin-sdk/allow-from";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { isDangerousNameMatchingEnabled } from "openclaw/plugin-sdk/dangerous-name-runtime";
import { resolveChannelMediaLimit } from "openclaw/plugin-sdk/media-store";
import { resolvePromptHistoryLimit } from "openclaw/plugin-sdk/number-runtime";
import { resolveTextChunkLimit } from "openclaw/plugin-sdk/reply-chunking";
import { normalizeMainKey } from "openclaw/plugin-sdk/routing";
import { createRuntimeConfigReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { warn, type RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import {
  resolveDefaultGroupPolicy,
  resolveOpenProviderRuntimeGroupPolicy,
  warnMissingProviderGroupPolicyFallbackOnce,
} from "openclaw/plugin-sdk/runtime-group-policy";
import { normalizeStringEntries } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  resolveSlackAccountAllowFrom,
  resolveSlackAccountDmPolicy,
  mergeSlackAccountConfig,
} from "../accounts.js";
import {
  mergeSlackBoundChannelEntries,
  setSlackChannelPolicyBindings,
} from "../channel-policy-state.js";
import { formatSlackError } from "../errors.js";
import { SLACK_TEXT_LIMIT } from "../limits.js";
import { parseSlackChannelMention, resolveSlackChannelAllowlist } from "../resolve-channels.js";
import { resolveSlackUserAllowlist, type SlackUserResolution } from "../resolve-users.js";
import type { SlackMessageEvent } from "../types.js";
import {
  assertEnterpriseSlackPolicyConfig,
  type SlackInstallationIdentity,
} from "./enterprise-install.js";
import type { SlackEventScope } from "./event-scope.js";
import { formatSlackChannelResolved, formatSlackUserResolved } from "./provider-support.js";
import { createSlackSystemEventRouteResolver } from "./system-event-session.js";

type SlackRuntimePolicyContext = ReturnType<typeof resolveSlackMonitorPolicy> & {
  cfg: OpenClawConfig;
  installationIdentity: SlackInstallationIdentity;
  accountId: string;
  teamId: string;
  runtime: RuntimeEnv;
  recallSlackChannelType: (
    channelId: string | null | undefined,
    eventScope?: SlackEventScope,
  ) => SlackMessageEvent["channel_type"] | undefined;
  resolveSlackSystemEventRoute: ReturnType<typeof createSlackSystemEventRouteResolver>;
  resolveChannelName: (
    channelId: string,
    eventScope?: SlackEventScope,
    mode?: "fresh",
  ) => Promise<{ name?: string }>;
  readRuntimeContext: () => Promise<unknown>;
  isRuntimePolicyCurrent: () => boolean;
};

export function resolveSlackMonitorPolicy(
  cfg: OpenClawConfig,
  accountId: string,
  runtime?: RuntimeEnv,
) {
  const slack = mergeSlackAccountConfig(cfg, accountId);
  const { groupPolicy, providerMissingFallbackApplied } = resolveOpenProviderRuntimeGroupPolicy({
    providerConfigPresent: cfg.channels?.slack !== undefined,
    groupPolicy: slack.groupPolicy,
    defaultGroupPolicy: resolveDefaultGroupPolicy(cfg),
  });
  warnMissingProviderGroupPolicyFallbackOnce({
    providerMissingFallbackApplied,
    providerKey: "slack",
    accountId,
    log: (message) => runtime?.log?.(warn(message)),
  });
  return {
    historyLimit: resolvePromptHistoryLimit(
      slack.historyLimit ?? cfg.messages?.groupChat?.historyLimit,
    ),
    dmHistoryLimit: resolvePromptHistoryLimit(slack.dmHistoryLimit, 0),
    sessionScope: cfg.session?.scope ?? ("per-sender" as const),
    mainKey: normalizeMainKey(cfg.session?.mainKey),
    dmEnabled: slack.dm?.enabled ?? true,
    dmPolicy: resolveSlackAccountDmPolicy({ cfg, accountId }) ?? "pairing",
    allowFrom: normalizeStringEntries(resolveSlackAccountAllowFrom({ cfg, accountId })),
    allowNameMatching: isDangerousNameMatchingEnabled(slack),
    groupDmEnabled: slack.dm?.groupEnabled ?? false,
    groupDmChannels: normalizeStringEntries(slack.dm?.groupChannels),
    defaultRequireMention: slack.requireMention ?? true,
    channelsConfig: slack.channels,
    channelsConfigKeys: Object.keys(slack.channels ?? {}),
    groupPolicy,
    useAccessGroups: true,
    reactionMode: slack.reactionNotifications ?? ("own" as const),
    reactionAllowlist: slack.reactionAllowlist ?? [],
    replyToMode: slack.replyToMode ?? ("off" as const),
    threadHistoryScope: slack.thread?.historyScope ?? ("thread" as const),
    threadInheritParent: slack.thread?.inheritParent ?? false,
    textLimit: resolveTextChunkLimit(cfg, "slack", accountId, { fallbackLimit: SLACK_TEXT_LIMIT }),
    typingReaction: slack.typingReaction?.trim() ?? "",
    mediaMaxBytes: (slack.mediaMaxMb ?? 20) * 1024 * 1024,
    mediaLimit: resolveChannelMediaLimit({ cfg, channel: "slack", accountId }),
  };
}

export function createSlackRuntimeContextReader<T extends SlackRuntimePolicyContext>(
  ctx: T,
  lookupToken: string,
): () => Promise<T> {
  const readConfig = createRuntimeConfigReader(ctx.cfg);
  let current:
    | {
        cfg: OpenClawConfig;
        identity: SlackInstallationIdentity;
        pending: Promise<T>;
      }
    | undefined;
  return async () => {
    for (;;) {
      const cfg = readConfig();
      const identity = ctx.installationIdentity;
      if (!current || current.cfg !== cfg || current.identity !== identity) {
        // SAFETY: The prototype supplies the complete typed monitor; only policy fields are replaced.
        const next = Object.create(ctx) as T;
        const mutableNext: SlackRuntimePolicyContext = next;
        Object.assign(next, { cfg }, resolveSlackMonitorPolicy(cfg, ctx.accountId, ctx.runtime));
        mutableNext.resolveSlackSystemEventRoute = createSlackSystemEventRouteResolver({
          cfg,
          accountId: ctx.accountId,
          getTeamId: () => ctx.teamId,
          mainKey: next.mainKey,
          threadInheritParent: next.threadInheritParent,
          recallSlackChannelType: ctx.recallSlackChannelType,
        });
        mutableNext.readRuntimeContext = async () => next;
        mutableNext.isRuntimePolicyCurrent = () =>
          readConfig() === cfg && ctx.installationIdentity === identity;
        current = {
          cfg,
          identity,
          pending: resolveWorkspacePolicy(next, lookupToken).then(() => next),
        };
      }
      try {
        const resolved = await current.pending;
        if (resolved.isRuntimePolicyCurrent()) {
          return resolved;
        }
      } catch (error) {
        if (readConfig() === cfg && ctx.installationIdentity === identity) {
          throw error;
        }
      }
    }
  };
}

function resolveStableSlackUserIdEntry(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  const mention = /^<@([A-Z][A-Z0-9]+)>$/i.exec(trimmed);
  if (mention) {
    return mention[1]?.toUpperCase();
  }
  const prefixed = /^(?:slack:|user:)([A-Z][A-Z0-9]+)$/i.exec(trimmed);
  if (prefixed) {
    return prefixed[1]?.toUpperCase();
  }
  return /^[UW][A-Z0-9]+$/i.test(trimmed) ? trimmed.toUpperCase() : undefined;
}

async function resolveWorkspacePolicy(ctx: SlackRuntimePolicyContext, resolveToken: string) {
  const channelBindings = new Map<string, string>();
  if (ctx.installationIdentity.kind !== "workspace") {
    setSlackChannelPolicyBindings(ctx.accountId, channelBindings);
  }
  if (ctx.installationIdentity.kind === "enterprise") {
    assertEnterpriseSlackPolicyConfig({
      config: mergeSlackAccountConfig(ctx.cfg, ctx.accountId),
      accountId: ctx.accountId,
    });
    return;
  }
  const runtime = ctx.runtime;
  const allowNameMatching = ctx.allowNameMatching;
  const allowFrom = ctx.allowFrom;
  let channelsConfig = ctx.channelsConfig;
  if (ctx.installationIdentity.kind !== "workspace") {
    return;
  }
  const channelEntries = Object.keys(channelsConfig ?? {}).filter((key) => key !== "*");
  if (channelEntries.length > 0) {
    try {
      const resolved = await resolveSlackChannelAllowlist({
        token: resolveToken,
        entries: channelEntries,
      });
      const mapping: string[] = [];
      for (const entry of resolved) {
        if (!channelsConfig?.[entry.input] || !entry.resolved || !entry.id) {
          continue;
        }
        const resolvedLabel = formatSlackChannelResolved(entry);
        if (resolvedLabel) {
          mapping.push(resolvedLabel);
        }
        channelBindings.set(entry.input, entry.id);
      }
      channelsConfig = mergeSlackBoundChannelEntries(channelsConfig, channelBindings);
      ctx.channelsConfig = channelsConfig;
      summarizeMapping("slack channels", mapping, [], runtime);
    } catch (err) {
      runtime.log?.(`slack channel lookup failed. ${formatSlackError(err)}`);
    }
  }

  if (ctx.isRuntimePolicyCurrent()) {
    setSlackChannelPolicyBindings(ctx.accountId, channelBindings);
  }

  const dmEntries = new Set(allowFrom.filter((entry) => entry !== "*"));
  const userEntries = new Set(dmEntries);
  for (const channel of Object.values(channelsConfig ?? {})) {
    addAllowlistUserEntriesFromConfigEntry(userEntries, channel);
  }
  const entries = [...userEntries];
  const resolved: SlackUserResolution[] = entries.flatMap((input) => {
    const id = resolveStableSlackUserIdEntry(input);
    return id ? [{ input, resolved: true, id }] : [];
  });
  if (allowNameMatching && entries.length > 0) {
    try {
      resolved.push(...(await resolveSlackUserAllowlist({ token: resolveToken, entries })));
    } catch (err) {
      runtime.log?.(`slack user resolve failed; using config entries. ${formatSlackError(err)}`);
    }
  }
  const { additions } = buildAllowlistResolutionSummary(
    resolved.filter((entry) => dmEntries.has(entry.input)),
    { formatResolved: formatSlackUserResolved },
  );
  ctx.allowFrom = mergeAllowlist({ existing: allowFrom, additions });
  const { resolvedMap, mapping, unresolved } = buildAllowlistResolutionSummary(resolved, {
    formatResolved: formatSlackUserResolved,
  });
  if (channelsConfig) {
    ctx.channelsConfig = patchAllowlistUsersInConfigEntries({
      entries: channelsConfig,
      resolvedMap,
    });
  }
  summarizeMapping("slack users", mapping, unresolved, runtime);
  ctx.channelsConfigKeys = Object.keys(ctx.channelsConfig ?? {});
  bindChannelNamesWhenSeen(ctx, channelEntries, channelBindings);
}

function bindChannelNamesWhenSeen(
  ctx: SlackRuntimePolicyContext,
  entries: string[],
  bindings: Map<string, string>,
) {
  const nameOf = (key: string) => {
    const { id, name } = parseSlackChannelMention(key);
    return id || bindings.has(key) || /^team:/i.test(key) ? undefined : name;
  };
  const unresolved = entries.filter(nameOf);
  if (unresolved.length === 0) {
    return;
  }
  ctx.runtime.log?.(
    warn(
      `slack settings for ${unresolved.join(", ")} do not apply, tool limits included, until Slack returns a channel with that name. Use the channel ID, or give the app channels:read (groups:read for private channels).`,
    ),
  );
  for (const key of entries) {
    const { id } = parseSlackChannelMention(key);
    if (id) {
      bindings.set(key, id);
    }
  }
  const resolveChannelName = ctx.resolveChannelName;
  ctx.resolveChannelName = async (channelId, eventScope, mode) => {
    const keysFor = ({ name }: { name?: string }) =>
      unresolved.filter((key) => name && nameOf(key) === name.trim().toLowerCase());
    const info = await resolveChannelName(channelId, eventScope, mode);
    if (keysFor(info).length === 0) {
      return info;
    }
    const current =
      mode === "fresh" ? info : await resolveChannelName(channelId, eventScope, "fresh");
    if (!current.name) {
      return info;
    }
    const keys = keysFor(current);
    if (keys.length > 0) {
      keys.forEach((key) => bindings.set(key, channelId));
      ctx.channelsConfig = mergeSlackBoundChannelEntries(ctx.channelsConfig, bindings);
      ctx.channelsConfigKeys = Object.keys(ctx.channelsConfig ?? {});
      if (ctx.isRuntimePolicyCurrent()) {
        setSlackChannelPolicyBindings(ctx.accountId, bindings);
      }
    }
    return current;
  };
}
