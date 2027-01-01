import {
  buildChannelOutboundSessionRoute,
  type ChannelOutboundSessionRouteParams,
} from "openclaw/plugin-sdk/channel-core";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveGoogleChatAccount, type ResolvedGoogleChatAccount } from "./accounts.js";
import { findGoogleChatDirectMessage, getGoogleChatSpace } from "./api.js";
import type { GoogleChatSpace } from "./types.js";

export function normalizeGoogleChatTarget(raw?: string | null): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return undefined;
  }
  const withoutPrefix = trimmed.replace(/^(googlechat|google-chat|gchat):/i, "");
  const normalized = withoutPrefix
    .replace(/^user:(users\/)?/i, "users/")
    .replace(/^space:(spaces\/)?/i, "spaces/");
  if (isGoogleChatUserTarget(normalized)) {
    const suffix = normalized.slice("users/".length);
    return suffix.includes("@") ? `users/${normalizeLowercaseStringOrEmpty(suffix)}` : normalized;
  }
  if (isGoogleChatSpaceTarget(normalized)) {
    return normalized;
  }
  if (normalized.includes("@")) {
    return `users/${normalizeLowercaseStringOrEmpty(normalized)}`;
  }
  return normalized;
}

export function isGoogleChatUserTarget(value: string): boolean {
  return normalizeLowercaseStringOrEmpty(value).startsWith("users/");
}

export function isGoogleChatSpaceTarget(value: string): boolean {
  return normalizeLowercaseStringOrEmpty(value).startsWith("spaces/");
}

function resolveGoogleChatSpaceChatType(space: GoogleChatSpace): "direct" | "group" | undefined {
  const spaceType = (space.spaceType ?? "").toUpperCase();
  if (spaceType === "DIRECT_MESSAGE") {
    return "direct";
  }
  if (spaceType === "SPACE" || spaceType === "GROUP_CHAT") {
    return "group";
  }
  if (space.singleUserBotDm === true || (space.type ?? "").toUpperCase() === "DM") {
    return "direct";
  }
  if ((space.type ?? "").toUpperCase() === "ROOM") {
    return "group";
  }
  return undefined;
}

export function isGoogleChatGroupSpace(space: GoogleChatSpace): boolean {
  return resolveGoogleChatSpaceChatType(space) !== "direct";
}

export function normalizeGoogleChatParentTarget(target: string) {
  const normalized = normalizeGoogleChatTarget(target);
  if (!normalized) {
    return undefined;
  }
  const index = normalized.indexOf("/messages/");
  return index === -1 ? normalized : normalized.slice(0, index);
}

async function resolveGoogleChatOutboundSpaceDetails(params: {
  account: ResolvedGoogleChatAccount;
  target: string;
  assertDirectAdapterHandoff?: () => void;
}) {
  const base = normalizeGoogleChatParentTarget(params.target);
  if (!base) {
    throw new Error("Missing Google Chat target.");
  }
  if (isGoogleChatUserTarget(base)) {
    const dm = await findGoogleChatDirectMessage({
      account: params.account,
      userName: base,
      assertDirectAdapterHandoff: params.assertDirectAdapterHandoff,
    });
    if (!dm?.name) {
      throw new Error(`No Google Chat DM found for ${base}`);
    }
    return { name: dm.name, resource: dm };
  }
  return { name: base };
}

export async function resolveGoogleChatOutboundSpace(
  params: Parameters<typeof resolveGoogleChatOutboundSpaceDetails>[0],
): Promise<string> {
  return (await resolveGoogleChatOutboundSpaceDetails(params)).name;
}

export async function resolveGoogleChatOutboundSessionRoute(
  params: ChannelOutboundSessionRouteParams,
) {
  const account = resolveGoogleChatAccount({ cfg: params.cfg, accountId: params.accountId });
  const resolvedSpace = await resolveGoogleChatOutboundSpaceDetails({
    account,
    target: params.target,
    assertDirectAdapterHandoff: params.assertDirectAdapterHandoff,
  });
  const spaceName = resolvedSpace.name;
  if (!isGoogleChatSpaceTarget(spaceName)) {
    return null;
  }
  let chatType = resolvedSpace.resource
    ? resolveGoogleChatSpaceChatType(resolvedSpace.resource)
    : undefined;
  if (!chatType) {
    try {
      chatType = resolveGoogleChatSpaceChatType(
        await getGoogleChatSpace({
          account,
          spaceName,
          assertDirectAdapterHandoff: params.assertDirectAdapterHandoff,
        }),
      );
    } catch {
      return null;
    }
  }
  if (!chatType) {
    return null;
  }
  return buildChannelOutboundSessionRoute({
    cfg: params.cfg,
    agentId: params.agentId,
    channel: "googlechat",
    accountId: params.accountId,
    recipientSessionExact: true,
    peer: { kind: chatType, id: spaceName },
    chatType,
    from: `googlechat:${spaceName}`,
    to: spaceName,
  });
}
