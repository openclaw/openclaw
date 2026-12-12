import {
  addAllowlistUserEntriesFromConfigEntry,
  buildAllowlistResolutionSummary,
  mergeAllowlist,
  patchAllowlistUsersInConfigEntries,
  summarizeMapping,
} from "openclaw/plugin-sdk/allow-from";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { isDangerousNameMatchingEnabled } from "openclaw/plugin-sdk/dangerous-name-runtime";
import { resolveChannelMediaLimit } from "openclaw/plugin-sdk/media-runtime";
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
import { resolveSlackChannelAllowlist } from "../resolve-channels.js";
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
    mediaLimit: resolveChannelMediaLimit({
      cfg,
      channel: "slack",
      accountId,
      direction: "inbound",
    }),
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
        // Identity and transport caches stay monitor-owned; policy and name resolution
        // finish on an unpublished snapshot so later reloads cannot rewrite admitted work.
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
      // A lookup does not admit work; resolve again if its policy changed while waiting.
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
    // Only workspace installs resolve channel names; drop bindings from an earlier identity.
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
  if (channelsConfig && Object.keys(channelsConfig).length > 0) {
    try {
      const entries = Object.keys(channelsConfig).filter((key) => key !== "*");
      if (entries.length > 0) {
        const resolved = await resolveSlackChannelAllowlist({ token: resolveToken, entries });
        const mapping: string[] = [];
        const unresolved: string[] = [];
        for (const entry of resolved) {
          const source = channelsConfig?.[entry.input];
          if (!source) {
            continue;
          }
          if (!entry.resolved || !entry.id) {
            unresolved.push(entry.input);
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
        summarizeMapping("slack channels", mapping, unresolved, runtime);
      }
    } catch (err) {
      runtime.log?.(`slack channel resolve failed; using config entries. ${formatSlackError(err)}`);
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
}
