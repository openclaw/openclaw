import {
  buildChannelGroupsScopeTree,
  resolveScopeRequireMention,
  type ScopeTree,
} from "openclaw/plugin-sdk/channel-policy";
import type { OpenClawConfig } from "openclaw/plugin-sdk/core";
import { resolveGoogleChatConfigAccessorAccount } from "./accounts.js";

type GroupContext = { cfg: OpenClawConfig; accountId?: string | null; groupId?: string | null };

export function buildGoogleChatGroupPolicyScope(params: {
  tree: ScopeTree;
  groupId?: string | null;
}) {
  const matchKey =
    params.groupId && Object.hasOwn(params.tree.scopes, params.groupId)
      ? params.groupId
      : undefined;
  return { tree: params.tree, path: matchKey ? [matchKey] : [], matchKey };
}

export function resolveGoogleChatGroupRequireMention(params: GroupContext): boolean {
  return resolveScopeRequireMention(
    buildGoogleChatGroupPolicyScope({
      tree: buildChannelGroupsScopeTree(params.cfg, "googlechat", params.accountId),
      groupId: params.groupId,
    }),
  );
}

export function resolveGoogleChatGroupSystemPrompt(
  params: GroupContext & { chatType: string; groupChannel?: string | null },
): string | undefined {
  const { chatType, groupChannel, groupId } = params;
  const isRecordedSpace = chatType === "channel";
  if (!isRecordedSpace && chatType !== "group") {
    return undefined;
  }
  const { "*": fallback, ...scopes } =
    resolveGoogleChatConfigAccessorAccount(params).config.groups ?? {};
  let key = buildGoogleChatGroupPolicyScope({
    tree: { scopes },
    groupId: groupChannel ?? groupId,
  }).matchKey;
  if (isRecordedSpace && !groupChannel) {
    const matches = Object.keys(scopes).filter(
      (candidate) => candidate.toLowerCase() === groupId?.toLowerCase(),
    );
    if (matches.length > 1) {
      return undefined;
    }
    key = matches[0];
  }
  return (key ? scopes[key] : isRecordedSpace ? fallback : undefined)?.systemPrompt;
}
