import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { ChannelId } from "../channels/plugins/channel-id.types.js";
import { resolveChannelGroups } from "./channel-groups.js";
import { resolveToolsBySender, type GroupToolPolicySender } from "./tools-by-sender.js";
import type { OpenClawConfig } from "./types.openclaw.js";
import type { GroupToolPolicyBySenderConfig, GroupToolPolicyConfig } from "./types.tools.js";

export type ScopeNode = {
  requireMention?: boolean;
  tools?: GroupToolPolicyConfig;
  toolsBySender?: GroupToolPolicyBySenderConfig;
  introHint?: string;
};

export type ScopeTree = {
  defaults?: ScopeNode;
  scopes: Record<string, ScopeNode>;
};

export type ScopePath = string[];

export const encodeScopeSegment = (value: string) => `${value.length}:${value}`;

export function scopeKey(...segments: Array<readonly [prefix: string, value: string]>): string {
  return segments.map(([prefix, value]) => `${prefix}:${encodeScopeSegment(value)}`).join("/");
}

export function buildChannelGroupsScopeTree(
  cfg: OpenClawConfig,
  channel: ChannelId,
  accountId?: string | null,
): ScopeTree {
  const groups = resolveChannelGroups(cfg, channel, accountId) ?? {};
  const { "*": defaults, ...scopes } = groups;
  return { defaults, scopes };
}

export function resolveScopeKeyCaseInsensitive(
  tree: ScopeTree,
  key: string | null | undefined,
): string | undefined {
  if (!key) {
    return undefined;
  }
  if (Object.hasOwn(tree.scopes, key)) {
    return key;
  }
  const target = normalizeLowercaseStringOrEmpty(key);
  return Object.keys(tree.scopes).find(
    (candidate) => normalizeLowercaseStringOrEmpty(candidate) === target,
  );
}

function resolveFromScopes<Value>(params: {
  tree: ScopeTree;
  path: ScopePath;
  resolveNode: (node: ScopeNode) => Value | undefined;
}): Value | undefined {
  for (let index = params.path.length - 1; index >= 0; index -= 1) {
    const key = params.path[index];
    if (key === undefined || !Object.hasOwn(params.tree.scopes, key)) {
      continue;
    }
    const node = params.tree.scopes[key];
    if (!node) {
      continue;
    }
    const value = params.resolveNode(node);
    if (value !== undefined) {
      return value;
    }
  }
  return params.tree.defaults ? params.resolveNode(params.tree.defaults) : undefined;
}

export function resolveScopeRequireMention(params: {
  tree: ScopeTree;
  path: ScopePath;
  requireMentionOverride?: boolean;
  overrideOrder?: "before-config" | "after-config";
  configuredScopeDefaultsToNoMention?: boolean;
}): boolean {
  const { requireMentionOverride, overrideOrder = "after-config" } = params;
  const configuredMention = resolveFromScopes({
    tree: params.tree,
    path: params.path,
    resolveNode: (node) => node.requireMention,
  });

  if (overrideOrder === "before-config" && typeof requireMentionOverride === "boolean") {
    return requireMentionOverride;
  }
  if (typeof configuredMention === "boolean") {
    return configuredMention;
  }
  if (overrideOrder !== "before-config" && typeof requireMentionOverride === "boolean") {
    return requireMentionOverride;
  }
  if (
    params.configuredScopeDefaultsToNoMention &&
    params.path.some((key) => Object.hasOwn(params.tree.scopes, key))
  ) {
    return false;
  }
  return true;
}

export function resolveScopeToolsPolicy(
  params: {
    tree: ScopeTree;
    path: ScopePath;
  } & GroupToolPolicySender,
): GroupToolPolicyConfig | undefined {
  const { tree, path } = params;
  if (params.requesterIsOwner) {
    const base = resolveFromScopes({ tree, path, resolveNode: (node) => node.tools });
    const hasSenderRules = resolveFromScopes({
      tree,
      path,
      resolveNode: (node) =>
        Object.keys(node.toolsBySender ?? {}).length > 0 || (node.tools ? false : undefined),
    });
    return hasSenderRules
      ? { alsoAllow: [...(base?.allow ?? []), ...(base?.alsoAllow ?? [])], deny: [] }
      : base;
  }
  return resolveFromScopes({
    tree,
    path,
    resolveNode: (node) => {
      const senderPolicy =
        params.senderPolicyMode === "never"
          ? undefined
          : resolveToolsBySender({
              toolsBySender: node.toolsBySender,
              senderId: params.senderId,
              senderAliases: params.senderAliases,
              senderName: params.senderName,
              senderUsername: params.senderUsername,
              senderE164: params.senderE164,
              messageProvider: params.messageProvider,
            });
      return senderPolicy ?? node.tools;
    },
  });
}

export function resolveScopeIntroHint(params: {
  tree: ScopeTree;
  path: ScopePath;
}): string | undefined {
  return resolveFromScopes({
    tree: params.tree,
    path: params.path,
    resolveNode: (node) => node.introHint,
  });
}
