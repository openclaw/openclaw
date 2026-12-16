import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveRegisteredChannelPluginLookup } from "../channels/registry-lookup.js";
import type { ActivePluginChannelRegistry } from "../plugins/channel-registry-state.types.js";
import { normalizeAccountId } from "../routing/session-key.js";
import { isDeliverableMessageChannel, normalizeMessageChannel } from "../utils/message-channel.js";

function resolveScopedChannelCandidate(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = normalizeMessageChannel(value);
  if (!normalized || !isDeliverableMessageChannel(normalized)) {
    return undefined;
  }
  return normalized;
}

export function resolveMessageTargetChannel(
  target: unknown,
  registry?: ActivePluginChannelRegistry,
): string | undefined {
  const trimmed = normalizeOptionalString(target);
  if (!trimmed) {
    return undefined;
  }
  const separator = trimmed.indexOf(":");
  if (separator <= 0) {
    return undefined;
  }
  const prefix = trimmed.slice(0, separator).trim().toLowerCase();
  // CLI inspection loads configured plugins without replacing the process registry.
  return registry
    ? resolveRegisteredChannelPluginLookup(registry).byKey.get(prefix)?.plugin.id
    : resolveScopedChannelCandidate(prefix);
}

function resolveChannelFromTargets(targets: unknown): string | undefined {
  if (!Array.isArray(targets)) {
    return undefined;
  }
  const channels = new Set(
    targets
      .map((target) => resolveMessageTargetChannel(target))
      .filter((channel) => channel !== undefined),
  );
  return channels.size === 1 ? [...channels][0] : undefined;
}

function resolveScopedAccountId(value: unknown): string | undefined {
  const trimmed = normalizeOptionalString(value);
  if (!trimmed) {
    return undefined;
  }
  return normalizeAccountId(trimmed);
}

export function resolveMessageSecretScope(params: {
  channel?: unknown;
  target?: unknown;
  targets?: unknown;
  fallbackChannel?: string | null;
  accountId?: unknown;
  fallbackAccountId?: string | null;
}): {
  channel?: string;
  accountId?: string;
} {
  const channel =
    resolveScopedChannelCandidate(params.channel) ??
    resolveMessageTargetChannel(params.target) ??
    resolveChannelFromTargets(params.targets) ??
    resolveScopedChannelCandidate(params.fallbackChannel);

  const accountId =
    resolveScopedAccountId(params.accountId) ??
    resolveScopedAccountId(params.fallbackAccountId ?? undefined);

  return {
    ...(channel ? { channel } : {}),
    ...(accountId ? { accountId } : {}),
  };
}
