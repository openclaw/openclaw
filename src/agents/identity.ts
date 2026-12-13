import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { AgentConfig } from "../config/types.agents.js";
import type { HumanDelayConfig, IdentityConfig } from "../config/types.base.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveChannelAccountEntry } from "../routing/account-lookup.js";
import { normalizeAgentId, normalizeAgentIdStrict } from "../routing/session-key.js";
import { listAgentEntries, resolveAgentEntry } from "./agent-scope-config.js";

const DEFAULT_ACK_REACTION = "👀";

export function resolveAgentIdentity(
  cfg: OpenClawConfig,
  agentId: string,
): IdentityConfig | undefined {
  return resolveAgentEntry(cfg, normalizeAgentId(agentId))?.identity;
}

export function resolveAgentEntryDisplayName(
  entry: Pick<AgentConfig, "name" | "identity">,
): string | undefined {
  return normalizeOptionalString(entry.name) ?? normalizeOptionalString(entry.identity?.name);
}

export function describeAgentIdForName(
  cfg: OpenClawConfig,
  input: string,
  isTarget: (agentId: string) => boolean,
): string | undefined {
  const wanted = input.trim().toLowerCase();
  if (!wanted) {
    return undefined;
  }
  const inputId = normalizeAgentIdStrict(input);
  const matches = new Map<string, string>();
  for (const entry of listAgentEntries(cfg)) {
    const id = normalizeAgentId(entry.id);
    if (inputId.ok && id === inputId.value) {
      return undefined;
    }
    if (!isTarget(id)) {
      continue;
    }
    for (const name of [entry.name, entry.identity?.name]) {
      const trimmed = normalizeOptionalString(name);
      if (trimmed?.toLowerCase() === wanted) {
        matches.set(id, trimmed);
      }
    }
  }
  const [match] = matches;
  return matches.size === 1 && match
    ? `Did you mean agent id "${match[0]}" (${match[1]})?`
    : undefined;
}

export function resolveAckReaction(
  cfg: OpenClawConfig,
  agentId: string,
  opts?: { channel?: string; accountId?: string },
): string {
  const configured = resolveChannelMessageSetting(cfg, "ackReaction", opts);
  if (configured !== undefined) {
    return configured.trim();
  }

  const emoji = resolveAgentIdentity(cfg, agentId)?.emoji?.trim();
  return emoji || DEFAULT_ACK_REACTION;
}

export function resolveIdentityNamePrefix(
  cfg: OpenClawConfig,
  agentId: string,
): string | undefined {
  const name = resolveAgentIdentity(cfg, agentId)?.name?.trim();
  if (!name) {
    return undefined;
  }
  return `[${name}]`;
}

function getChannelConfig(
  cfg: OpenClawConfig,
  channel: string,
): Record<string, unknown> | undefined {
  const channels = cfg.channels as Record<string, unknown> | undefined;
  const value = channels?.[channel];
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function resolveChannelMessageSetting(
  cfg: OpenClawConfig,
  key: "ackReaction" | "responsePrefix",
  opts?: { channel?: string; accountId?: string },
): string | undefined {
  if (opts?.channel) {
    const channelCfg = getChannelConfig(cfg, opts.channel);
    if (opts.accountId) {
      const accounts = channelCfg?.accounts as Record<string, Record<string, unknown>> | undefined;
      const accountValue = resolveChannelAccountEntry(
        accounts,
        opts.accountId,
        opts.channel,
        (id) => id,
      )?.[key] as string | undefined;
      if (accountValue !== undefined) {
        return accountValue;
      }
    }
    const channelValue = channelCfg?.[key] as string | undefined;
    if (channelValue !== undefined) {
      return channelValue;
    }
  }
  return cfg.messages?.[key];
}

export function resolveResponsePrefix(
  cfg: OpenClawConfig,
  agentId: string,
  opts?: { channel?: string; accountId?: string },
): string | undefined {
  const configured = resolveChannelMessageSetting(cfg, "responsePrefix", opts);
  return configured === "auto" ? resolveIdentityNamePrefix(cfg, agentId) : configured;
}

export function resolveEffectiveMessagesConfig(
  cfg: OpenClawConfig,
  agentId: string,
  opts?: {
    hasAllowFrom?: boolean;
    fallbackMessagePrefix?: string;
    channel?: string;
    accountId?: string;
  },
): { messagePrefix: string; responsePrefix?: string } {
  return {
    messagePrefix:
      opts?.hasAllowFrom === true
        ? ""
        : (resolveIdentityNamePrefix(cfg, agentId) ?? opts?.fallbackMessagePrefix ?? "[openclaw]"),
    responsePrefix: resolveResponsePrefix(cfg, agentId, opts),
  };
}

export function resolveHumanDelayConfig(
  cfg: OpenClawConfig,
  agentId: string,
): HumanDelayConfig | undefined {
  const defaults = cfg.agents?.defaults?.humanDelay;
  const overrides = resolveAgentEntry(cfg, normalizeAgentId(agentId))?.humanDelay;
  if (!defaults && !overrides) {
    return undefined;
  }
  return {
    mode: overrides?.mode ?? defaults?.mode,
    minMs: overrides?.minMs ?? defaults?.minMs,
    maxMs: overrides?.maxMs ?? defaults?.maxMs,
  };
}
