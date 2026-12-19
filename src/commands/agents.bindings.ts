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

function bindingTargetKey({ agentId, match }: AgentRouteBinding) {
  return JSON.stringify([normalizeAgentId(agentId), bindingMatchKey(match)]);
}

// A bare rule and an explicit :default share a routing key. Keep both forms when
// choosing a stored record, independent of their order in the config.
type BindingForms = { bare?: boolean; explicit?: boolean };

function bindingForm(binding: AgentRouteBinding) {
  return normalizeOptionalString(binding.match.accountId) ? "explicit" : "bare";
}

function indexBindingForms(routes: AgentRouteBinding[]) {
  const targets = new Map<string, BindingForms>();
  for (const route of routes) {
    const key = bindingTargetKey(route);
    const forms = targets.get(key) ?? {};
    forms[bindingForm(route)] = true;
    targets.set(key, forms);
  }
  return targets;
}

export function applyAgentBindings(cfg: OpenClawConfig, bindings: AgentRouteBinding[]) {
  const existingRoutes = [...listRouteBindings(cfg)];
  const nonRouteBindings = (cfg.bindings ?? []).filter((binding) => !isRouteBinding(binding));
  const requestedTargets = new Set(bindings.map(bindingTargetKey));
  const storedForms = indexBindingForms(existingRoutes);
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

  for (const binding of bindings) {
    const agentId = normalizeAgentId(binding.agentId);
    const key = bindingMatchKey(binding.match);
    const existingAgentId = existingMatchMap.get(key);
    if (existingAgentId && existingAgentId !== agentId) {
      conflicts.push({ binding, existingAgentId });
      continue;
    }

    // An explicit :default has the same routing key as a bare rule, but must survive a later
    // shorthand unbind of the named account. Record that intent on the existing rule.
    const accountId = normalizeOptionalString(binding.match.accountId);
    const recordDefault =
      normalizeOptionalAccountId(accountId) === DEFAULT_ACCOUNT_ID &&
      !storedForms.get(bindingTargetKey(binding))?.explicit;
    const upgradeIndex =
      accountId && (!existingAgentId || recordDefault)
        ? existingRoutes.findIndex(
            (candidate) =>
              !normalizeOptionalString(candidate.match.accountId) &&
              normalizeAgentId(candidate.agentId) === agentId &&
              bindingMatchIdentityKey(candidate.match) === bindingMatchIdentityKey(binding.match) &&
              (recordDefault || !requestedTargets.has(bindingTargetKey(candidate))),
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
          accountId,
        },
      };
      existingRoutes[upgradeIndex] = upgradedBinding;
      existingMatchMap.delete(previousKey);
      existingMatchMap.set(bindingMatchKey(upgradedBinding.match), agentId);
      if (recordDefault) {
        storedForms.set(bindingTargetKey(binding), { explicit: true });
      }
      updated.push(upgradedBinding);
      continue;
    }

    if (existingAgentId) {
      skipped.push(binding);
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

export function removeAgentBindings(cfg: OpenClawConfig, bindings: AgentRouteBinding[]) {
  const existingRoutes = listRouteBindings(cfg);
  const nonRouteBindings = (cfg.bindings ?? []).filter((binding) => !isRouteBinding(binding));
  const storedForms = indexBindingForms(existingRoutes);
  const removeIndexes = new Set<number>();
  const removed: AgentRouteBinding[] = [];
  const missing: AgentRouteBinding[] = [];
  const conflicts: Array<{ binding: AgentRouteBinding; existingAgentId: string }> = [];

  for (const binding of bindings) {
    const desiredAgentId = normalizeAgentId(binding.agentId);
    const key = bindingMatchKey(binding.match);
    const forms = storedForms.get(bindingTargetKey(binding));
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
        if (forms?.bare && forms.explicit && bindingForm(current) !== bindingForm(binding)) {
          continue;
        }
        matchedIndex = i;
        break;
      }
      conflictingAgentId = currentAgentId;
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

function buildChannelBinding(params: {
  channel: ChannelId;
  config: OpenClawConfig;
  agentId: string;
  explicitAccountId?: string;
  unbindTargets?: ReadonlyMap<string, BindingForms>;
}): AgentRouteBinding {
  const match: AgentRouteBinding["match"] = { channel: params.channel };
  let accountId = params.explicitAccountId?.trim();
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
    } else if (plugin) {
      const accountConfig = { ...params.config, bindings: undefined };
      const accountIds = plugin.config.listAccountIds(accountConfig);
      const ownedForms = (id?: string) =>
        params.unbindTargets?.get(
          bindingTargetKey({ agentId: params.agentId, match: { ...match, accountId: id } }),
        );
      const soleAccount = accountIds[0];
      if (accountIds.length > 1) {
        accountId = "*";
      } else if (plugin.meta.forceAccountBinding) {
        accountId = resolveChannelDefaultAccountId({ plugin, cfg: accountConfig, accountIds });
      } else if (
        ownedForms("*") &&
        !ownedForms(soleAccount) &&
        plugin.config.listAccountIds(params.config).length > 1
      ) {
        accountId = "*";
      } else if (soleAccount !== DEFAULT_ACCOUNT_ID && !ownedForms()?.bare) {
        accountId = soleAccount;
      }
    }
  }
  if (accountId) {
    match.accountId = accountId;
  }
  return { type: "route", agentId: params.agentId, match };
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
  operation?: "bind" | "unbind";
  config: OpenClawConfig;
}): { bindings: AgentRouteBinding[]; errors: string[] } {
  const bindings: AgentRouteBinding[] = [];
  const errors: string[] = [];
  const specs = params.specs ?? [];
  const unbindTargets =
    params.operation === "unbind" ? indexBindingForms(listRouteBindings(params.config)) : undefined;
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
    bindings.push(
      buildChannelBinding({
        channel,
        config: params.config,
        agentId,
        explicitAccountId: accountId,
        unbindTargets,
      }),
    );
  }
  return { bindings, errors };
}
