import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { getRuntimeConfig } from "../../config/config.js";
import { bindCommandOwnerAuthority } from "../command-owner-authority.js";
import { isConfiguredCommandOwner } from "../command-owner-facts.js";
import {
  createPreparedReplyTurn as turn,
  createProviderSurface,
  ownerParams,
} from "./get-reply-run.test-support.js";

export function createOwnerIngress(kind: string, channel: string, body: string, runId: string) {
  const params = ownerParams();
  params.command.senderId = "owner-1";
  params.command.senderIsOwner = kind !== "non-owner" && kind !== "discord-promoted-before-drain";
  return {
    ...params,
    ...turn(body, {
      ...createProviderSurface(channel),
      ChatType: "group",
      AccountId: kind === "telegram-named-account" ? "work" : undefined,
      SenderId:
        kind === "owner-alias" || kind === "discord-owner-alias" ? "transport-alias" : "owner-1",
      InboundEventKind: kind === "room-event" ? "room_event" : undefined,
      InputProvenance:
        kind === "internal" || kind === "inter-session"
          ? { kind: "inter_session" as const, sourceTool: "sessions_send" }
          : undefined,
    }),
    conversation: undefined,
    sessionEntry:
      kind === "spawned"
        ? { sessionId: "spawned-session", updatedAt: 1, spawnedBy: "agent:parent:main" }
        : undefined,
    opts: { runId, suppressNextUserMessagePersistence: kind === "replay" },
  };
}

export function bindOwnerIngress(
  params: ReturnType<typeof createOwnerIngress>,
  channel: string,
  kind: string,
  isCurrent = () => isConfiguredCommandOwner(getRuntimeConfig(), { channel, senderId: "owner-1" }),
) {
  if (kind === "non-owner" || kind === "configured-owner" || kind === "configured-owner-revoked") {
    return;
  }
  const channelPrincipal = {
    channelId: channel,
    accountId: kind === "telegram-named-account" ? "work" : "default",
    senderId: "owner-1",
  };
  bindCommandOwnerAuthority(params.sessionCtx, {
    channelPrincipal,
    operatorAuthority: createTestOperatorAuthority({
      profileId: "native-owner",
      scopes: ["operator.admin"],
      channelOwner: channelPrincipal,
    }),
    isCurrent,
  });
}
