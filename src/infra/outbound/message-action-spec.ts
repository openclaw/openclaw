import {
  hasNonEmptyString,
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
  normalizeOptionalStringifiedId,
} from "@openclaw/normalization-core/string-coerce";
import { getBootstrapChannelPlugin } from "../../channels/plugins/bootstrap-registry.js";
import { resolveChannelMessageActionFacts } from "../../channels/plugins/message-action-names.js";
import type {
  ChannelMessageActionAdapter,
  ChannelMessageActionName,
  ChannelThreadingAdapter,
} from "../../channels/plugins/types.public.js";
import { readTrimmedStringAlias } from "../../utils/string-readers.js";
import { hasPotentialPluginActionParam } from "./message-action-param-keys.js";

export function resolveActionThreadTarget(
  action: ChannelMessageActionName,
  threading?: ChannelThreadingAdapter,
) {
  const mode =
    resolveChannelMessageActionFacts(action)?.threadTarget ??
    (threading?.deliveryThreadIds?.[action] ||
    (action === "sticker" && threading?.isThreadAddressedByTarget)
      ? "delivery"
      : undefined);
  const delivery = mode === "delivery";
  // An edit can select the current topic before account binding without
  // requiring support for content delivery into that topic.
  const inherit = delivery || mode === "contextual";
  return { mode, delivery, inherit, select: inherit || mode === "explicit" };
}

export function readActionDestinationFields(
  args: Record<string, unknown>,
  preferChannelId = false,
) {
  return readTrimmedStringAlias(args, preferChannelId ? ["channelId", "to"] : ["to", "channelId"]);
}

export type ActionDeliveryTargetAliasSpec = NonNullable<
  NonNullable<ChannelMessageActionAdapter["messageActionTargetAliases"]>[ChannelMessageActionName]
>;

type ActionTargetAliasOptions = {
  channel?: string;
  aliasSpec?: ActionDeliveryTargetAliasSpec | null;
};

function resolvePluginActionTargetAliasSpec(
  action: ChannelMessageActionName,
  params: Record<string, unknown>,
  options?: ActionTargetAliasOptions,
): ActionDeliveryTargetAliasSpec | null | undefined {
  const channel = normalizeOptionalLowercaseString(options?.channel);
  if (!channel || !hasPotentialPluginActionParam(params)) {
    return undefined;
  }
  const selected = options?.aliasSpec;
  return selected !== undefined
    ? selected
    : getBootstrapChannelPlugin(channel)?.actions?.messageActionTargetAliases?.[action];
}

const ACTION_TARGET_ALIASES: Partial<Record<ChannelMessageActionName, string[]>> = {
  unsend: ["messageId"],
  edit: ["messageId"],
  react: ["chatGuid", "chatIdentifier", "chatId"],
  renameGroup: ["chatGuid", "chatIdentifier", "chatId"],
  setGroupIcon: ["chatGuid", "chatIdentifier", "chatId"],
  addParticipant: ["chatGuid", "chatIdentifier", "chatId"],
  removeParticipant: ["chatGuid", "chatIdentifier", "chatId"],
  leaveGroup: ["chatGuid", "chatIdentifier", "chatId"],
};

export function resolveActionDeliveryTargetAlias(
  action: ChannelMessageActionName,
  params: Record<string, unknown>,
  options?: ActionTargetAliasOptions,
): string | undefined {
  const aliases = resolvePluginActionTargetAliasSpec(action, params, options);
  if (!aliases) {
    return undefined;
  }
  const resolved = aliases.resolveDeliveryTarget?.({ args: params });
  if (resolved !== undefined) {
    return normalizeOptionalString(resolved);
  }
  const deliveryAliases = aliases.deliveryTargetAliases ?? [];
  // A resolver may decline to use the thread ID as a standalone
  // destination when the caller supplied a parent. Keep that parent.
  const usesParent =
    aliases.resolveDeliveryTarget &&
    (hasNonEmptyString(params.target) ||
      hasNonEmptyString(params.to) ||
      hasNonEmptyString(params.channelId));
  const targets = deliveryAliases
    .filter((alias) => alias !== "threadId" || !usesParent)
    .map((alias) => normalizeOptionalStringifiedId(params[alias]))
    .filter((value): value is string => Boolean(value));
  if (new Set(targets).size > 1) {
    throw new Error(`Action ${action} received conflicting delivery target aliases.`);
  }
  return targets[0];
}

export function resolveNativeActionTarget(
  action: ChannelMessageActionName,
  args: Record<string, unknown>,
  options: ActionTargetAliasOptions,
) {
  if (!options.aliasSpec) {
    return undefined;
  }
  // A plugin can consume its own destination even alongside a generic target.
  // Resolve it separately so policy, binding and thread inheritance agree.
  const { target: _target, to: _to, ...aliases } = args;
  return resolveActionDeliveryTargetAlias(action, aliases, options);
}

export function actionHasResourceReference(
  action: ChannelMessageActionName,
  params: Record<string, unknown>,
  options?: ActionTargetAliasOptions,
): boolean {
  const aliases = resolvePluginActionTargetAliasSpec(action, params, options);
  if (!aliases?.deliveryTargetAliases) {
    return false;
  }
  const deliveryAliases = new Set(aliases.deliveryTargetAliases);
  return aliases.aliases.some(
    (alias) =>
      !deliveryAliases.has(alias) && normalizeOptionalStringifiedId(params[alias]) !== undefined,
  );
}

export function actionRequiresTarget(action: ChannelMessageActionName): boolean {
  return resolveChannelMessageActionFacts(action)?.targetMode !== "none";
}

export function actionHasTarget(
  action: ChannelMessageActionName,
  params: Record<string, unknown>,
  options?: ActionTargetAliasOptions,
): boolean {
  if (hasNonEmptyString(params.to) || hasNonEmptyString(params.channelId)) {
    return true;
  }
  const pluginAliases = resolvePluginActionTargetAliasSpec(action, params, options)?.aliases;
  return [...(ACTION_TARGET_ALIASES[action] ?? []), ...(pluginAliases ?? [])].some(
    (alias) => normalizeOptionalStringifiedId(params[alias]) !== undefined,
  );
}
