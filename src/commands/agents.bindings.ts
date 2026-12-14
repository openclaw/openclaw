import { expectDefined } from "@openclaw/normalization-core";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { normalizeSortedUniqueStringEntries } from "@openclaw/normalization-core/string-normalization";
import { getBundledChannelSetupPlugin } from "../channels/plugins/bundled.js";
import { resolveChannelDefaultAccountId } from "../channels/plugins/helpers.js";
import { getLoadedChannelPlugin } from "../channels/plugins/index.js";
import type { ChannelId } from "../channels/plugins/types.public.js";
import { normalizeChatChannelId as normalizeBundledChannelId } from "../channels/registry.js";
import { formatUnknownChannelMessage } from "../cli/error-format.js";
import { isRouteBinding, listRouteBindings } from "../config/bindings.js";
import type { AgentRouteBinding } from "../config/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { listPluginContributionIds } from "../plugins/plugin-registry.js";
import {
  DEFAULT_ACCOUNT_ID,
  normalizeAccountId,
  normalizeAgentId,
  normalizeOptionalAccountId,
} from "../routing/session-key.js";
import type { ChannelChoice } from "./onboard-types.js";

function bindingMatchKey(match: AgentRouteBinding["match"]) {
  const accountId = normalizeOptionalString(match.accountId);
  const identityKey = bindingMatchIdentityKey(match);
  return JSON.stringify([identityKey, accountId === "*" ? "*" : normalizeAccountId(accountId)]);
}

function bindingMatchIdentityKey(match: AgentRouteBinding["match"]) {
  const roles = Array.isArray(match.roles) ? normalizeSortedUniqueStringEntries(match.roles) : [];
  return JSON.stringify([
    normalizeLowercaseStringOrEmpty(match.channel),
    match.peer?.kind ?? "",
    match.peer?.id ?? "",
    match.guildId ?? "",
    match.teamId ?? "",
    roles.join(","),
  ]);
}

export function applyAgentBindings(cfg: OpenClawConfig, bindings: AgentRouteBinding[]) {
  const existingRoutes = [...listRouteBindings(cfg)];
  const nonRouteBindings = (cfg.bindings ?? []).filter((binding) => !isRouteBinding(binding));
  const existingMatchMap = new Map<string, string>();
  for (const binding of existingRoutes) {
    const key = bindingMatchKey(binding.match);
    if (!existingMatchMap.has(key)) {
      existingMatchMap.set(key, normalizeAgentId(binding.agentId));
    }
  }

  const added: AgentRouteBinding[] = [];
  const updated: AgentRouteBinding[] = [];
  const skipped: AgentRouteBinding[] = [];
  const conflicts: Array<{ binding: AgentRouteBinding; existingAgentId: string }> = [];
  // A saved rule whose scope this batch also requests must stay put, whatever the selector order.
  const requestedKeys = new Set(bindings.map((binding) => bindingMatchKey(binding.match)));

  for (const binding of bindings) {
    const agentId = normalizeAgentId(binding.agentId);
    const key = bindingMatchKey(binding.match);
    const existingAgentId = existingMatchMap.get(key);
    if (existingAgentId) {
      if (existingAgentId === agentId) {
        skipped.push(binding);
      } else {
        conflicts.push({ binding, existingAgentId });
      }
      continue;
    }

    const upgradeIndex = normalizeOptionalString(binding.match.accountId)
      ? existingRoutes.findIndex(
          (candidate) =>
            !normalizeOptionalString(candidate.match.accountId) &&
            !requestedKeys.has(bindingMatchKey(candidate.match)) &&
            normalizeAgentId(candidate.agentId) === agentId &&
            bindingMatchIdentityKey(candidate.match) === bindingMatchIdentityKey(binding.match),
        )
      : -1;
    if (upgradeIndex >= 0) {
      const current = existingRoutes[upgradeIndex];
      if (!current) {
        continue;
      }
      const previousKey = bindingMatchKey(current.match);
      const upgradedBinding: AgentRouteBinding = {
        ...current,
        agentId,
        match: {
          ...current.match,
          accountId: binding.match.accountId?.trim(),
        },
      };
      existingRoutes[upgradeIndex] = upgradedBinding;
      existingMatchMap.delete(previousKey);
      existingMatchMap.set(bindingMatchKey(upgradedBinding.match), agentId);
      updated.push(upgradedBinding);
      continue;
    }

    existingMatchMap.set(key, agentId);
    added.push({ ...binding, agentId });
  }

  if (added.length === 0 && updated.length === 0) {
    return { config: cfg, added, updated, skipped, conflicts };
  }

  return {
    config: {
      ...cfg,
      bindings: [...existingRoutes, ...added, ...nonRouteBindings],
    },
    added,
    updated,
    skipped,
    conflicts,
  };
}

function routeMatchesBinding(current: AgentRouteBinding, binding: AgentRouteBinding) {
  if (!normalizeOptionalString(binding.match.accountId)) {
    // A bare fallback stands for a rule saved without an account, not for an explicit `default`.
    return (
      !normalizeOptionalString(current.match.accountId) &&
      bindingMatchIdentityKey(current.match) === bindingMatchIdentityKey(binding.match)
    );
  }
  return bindingMatchKey(current.match) === bindingMatchKey(binding.match);
}

export function removeAgentBindings(
  cfg: OpenClawConfig,
  bindings: AgentRouteBinding[],
  options?: { fallbacks?: ReadonlyArray<readonly AgentRouteBinding[] | undefined> },
) {
  const existingRoutes = listRouteBindings(cfg);
  const nonRouteBindings = (cfg.bindings ?? []).filter((binding) => !isRouteBinding(binding));
  const removeIndexes = new Set<number>();
  const removed: AgentRouteBinding[] = [];
  const missing: AgentRouteBinding[] = [];
  const conflicts: Array<{ binding: AgentRouteBinding; existingAgentId: string }> = [];

  for (const [bindingIndex, binding] of bindings.entries()) {
    const desiredAgentId = normalizeAgentId(binding.agentId);
    const key = bindingMatchKey(binding.match);
    let matchedIndex = -1;
    let conflictingAgentId: string | null = null;
    for (const [i, current] of existingRoutes.entries()) {
      if (removeIndexes.has(i)) {
        continue;
      }
      if (bindingMatchKey(current.match) !== key) {
        continue;
      }
      const currentAgentId = normalizeAgentId(current.agentId);
      if (currentAgentId === desiredAgentId) {
        matchedIndex = i;
        break;
      }
      conflictingAgentId = currentAgentId;
    }
    // Bare selectors also reach the rule an older CLI saved for the same request, but only
    // when the inferred rule was not saved at all, so batch order cannot widen the removal.
    const inferredRuleSaved = existingRoutes.some(
      (current) =>
        normalizeAgentId(current.agentId) === desiredAgentId &&
        bindingMatchKey(current.match) === key,
    );
    const fallbacks = inferredRuleSaved ? [] : (options?.fallbacks?.[bindingIndex] ?? []);
    for (const fallback of matchedIndex < 0 ? fallbacks : []) {
      matchedIndex = existingRoutes.findIndex(
        (current, i) =>
          !removeIndexes.has(i) &&
          normalizeAgentId(current.agentId) === desiredAgentId &&
          routeMatchesBinding(current, fallback),
      );
      if (matchedIndex >= 0) {
        break;
      }
    }
    if (matchedIndex >= 0) {
      const matched = existingRoutes[matchedIndex];
      if (matched) {
        removeIndexes.add(matchedIndex);
        removed.push(matched);
      }
      continue;
    }
    if (conflictingAgentId) {
      conflicts.push({ binding, existingAgentId: conflictingAgentId });
      continue;
    }
    missing.push(binding);
  }

  if (removeIndexes.size === 0) {
    return { config: cfg, removed, missing, conflicts };
  }

  const nextRouteBindings = existingRoutes.filter((_, index) => !removeIndexes.has(index));
  const nextBindings = [...nextRouteBindings, ...nonRouteBindings];
  return {
    config: {
      ...cfg,
      bindings: nextBindings.length > 0 ? nextBindings : undefined,
    },
    removed,
    missing,
    conflicts,
  };
}

type BindingAccountSource = "explicit" | "plugin" | "all-accounts" | "default-account" | "none";

function buildChannelBinding(params: {
  channel: ChannelId;
  config: OpenClawConfig;
  agentId: string;
  explicitAccountId?: string;
}): AgentRouteBinding {
  return resolveChannelBinding(params).binding;
}

function resolveChannelBinding(params: {
  channel: ChannelId;
  config: OpenClawConfig;
  agentId: string;
  explicitAccountId?: string;
}): { binding: AgentRouteBinding; source: BindingAccountSource } {
  let accountId = params.explicitAccountId?.trim();
  let source: BindingAccountSource = accountId ? "explicit" : "none";
  if (!accountId) {
    const plugin =
      getLoadedChannelPlugin(params.channel) ?? getBundledChannelSetupPlugin(params.channel);
    const resolvePluginAccountId =
      plugin?.setupContract?.resolveBindingAccountId ?? plugin?.setup?.resolveBindingAccountId;
    const pluginAccountId = resolvePluginAccountId?.({
      cfg: params.config,
      agentId: params.agentId,
    });
    if (pluginAccountId?.trim()) {
      accountId = pluginAccountId.trim();
      source = "plugin";
    } else if (plugin && plugin.config.listAccountIds(params.config).length > 1) {
      accountId = "*";
      source = "all-accounts";
    } else if (plugin) {
      // A binding without an account matches only the literal `default` account,
      // so pin it when the channel's default account has another id.
      const defaultAccountId = resolveChannelDefaultAccountId({ plugin, cfg: params.config });
      if (
        plugin.meta.forceAccountBinding ||
        normalizeAccountId(defaultAccountId) !== DEFAULT_ACCOUNT_ID
      ) {
        accountId = defaultAccountId;
        source = "default-account";
      }
    }
  }
  const match: AgentRouteBinding["match"] = { channel: params.channel };
  if (accountId) {
    match.accountId = accountId;
  }
  return { binding: { type: "route", agentId: params.agentId, match }, source };
}

export function buildChannelBindings(params: {
  agentId: string;
  selection: ChannelChoice[];
  config: OpenClawConfig;
  accountIds?: Partial<Record<ChannelChoice, string>>;
}): AgentRouteBinding[] {
  const agentId = normalizeAgentId(params.agentId);
  return Array.from(params.selection, (channel) =>
    buildChannelBinding({
      channel,
      config: params.config,
      agentId,
      explicitAccountId: params.accountIds?.[channel],
    }),
  );
}

export function parseBindingSpecs(params: {
  agentId: string;
  specs?: string[];
  config: OpenClawConfig;
}): {
  bindings: AgentRouteBinding[];
  errors: string[];
  /** Per binding: older rules that the same bare selector may have saved, for unbind. */
  removalFallbacks: AgentRouteBinding[][];
} {
  const bindings: AgentRouteBinding[] = [];
  const errors: string[] = [];
  const removalFallbacks: AgentRouteBinding[][] = [];
  const specs = params.specs ?? [];
  const agentId = normalizeAgentId(params.agentId);
  let manifestChannelIds: Set<string> | undefined;
  for (const raw of specs) {
    const trimmed = raw?.trim();
    if (!trimmed) {
      continue;
    }
    const [channelRaw, accountRaw, ...extraSegments] = trimmed.split(":");
    if (extraSegments.length > 0) {
      errors.push(
        `Invalid binding "${trimmed}". Account id cannot contain ":". Use <channel>:<account>, for example telegram:default.`,
      );
      continue;
    }
    let channel: ChannelId | null = normalizeBundledChannelId(channelRaw);
    if (!channel) {
      const normalized = normalizeOptionalString(channelRaw)?.toLowerCase();
      if (normalized) {
        manifestChannelIds ??= new Set(
          listPluginContributionIds({
            contribution: "channels",
            includeDisabled: true,
            config: params.config,
            env: process.env,
          }),
        );
        channel = manifestChannelIds.has(normalized) ? normalized : null;
      }
    }
    if (!channel) {
      errors.push(
        formatUnknownChannelMessage({
          channel: expectDefined(channelRaw, "agents.bindings channel raw"),
        }),
      );
      continue;
    }
    const accountId = accountRaw?.trim();
    if (accountRaw !== undefined && !accountId) {
      errors.push(
        `Invalid binding "${trimmed}". Account id is empty. Use <channel>:<account>, for example telegram:default.`,
      );
      continue;
    }
    if (accountId && accountId !== "*" && !normalizeOptionalAccountId(accountId)) {
      errors.push(
        `Invalid binding "${trimmed}". Use a valid account ID, for example telegram:work.`,
      );
      continue;
    }
    const built = buildChannelBinding({
      channel,
      config: params.config,
      agentId,
      explicitAccountId: accountId,
    });
    bindings.push(built);
    removalFallbacks.push(
      accountId
        ? []
        : buildBareSelectorFallbacks({ built, channel, config: params.config, agentId }),
    );
  }
  return { bindings, errors, removalFallbacks };
}

function buildBareSelectorFallbacks(params: {
  built: AgentRouteBinding;
  channel: ChannelId;
  config: OpenClawConfig;
  agentId: string;
}): AgentRouteBinding[] {
  if (!normalizeOptionalString(params.built.match.accountId)) {
    return [];
  }
  // Some channels count accounts named only by saved bindings; infer as a bind on a
  // binding-free config would, so a bare unbind still finds the rule a bare bind saved.
  const { binding: withoutRoutes, source } = resolveChannelBinding({
    channel: params.channel,
    config: {
      ...params.config,
      bindings: (params.config.bindings ?? []).filter((binding) => !isRouteBinding(binding)),
    },
    agentId: params.agentId,
  });
  // Older CLIs saved a bare rule only where this one pins the sole named default account.
  if (source !== "default-account") {
    return [];
  }
  const fallbacks: AgentRouteBinding[] = [];
  if (bindingMatchKey(withoutRoutes.match) !== bindingMatchKey(params.built.match)) {
    fallbacks.push(withoutRoutes);
  }
  // Rules saved without an account by CLIs that did not infer one.
  fallbacks.push({ type: "route", agentId: params.agentId, match: { channel: params.channel } });
  return fallbacks;
}
