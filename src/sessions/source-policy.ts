import { Type } from "typebox";
import { Value } from "typebox/value";
import {
  SessionPermissionModeSchema,
  SessionToolOverridesSchema,
} from "../../packages/gateway-protocol/src/schema/sessions-row.js";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import type { RequesterOrigin } from "../agents/requester-origin.js";
import type { SessionEventSourcePolicy } from "../auto-reply/reply/session-event-contract.js";
import type { FollowupRun } from "./session-controller.contracts.js";

const names = Type.Array(Type.String());
const fact = Type.Optional(Type.Union([Type.String(), Type.Null()]));
const senderFacts = Type.Object({
  senderId: fact,
  senderAliases: Type.Optional(names),
  senderName: fact,
  senderUsername: fact,
  senderE164: fact,
  chatType: Type.Optional(Type.Literal("direct")),
  conversationId: fact,
});
const savedPolicy = Type.Object({
  toolsAllow: Type.Optional(
    Type.Union([names, Type.Object({ mode: Type.Literal("exact"), allow: names })]),
  ),
  settings: Type.Optional(
    Type.Object({
      permissionMode: Type.Optional(SessionPermissionModeSchema),
      toolOverrides: Type.Optional(SessionToolOverridesSchema),
    }),
  ),
  sender: Type.Optional(senderFacts),
});

export const captureSourcePolicy = (
  { toolsAllow, settings }: SessionEventSourcePolicy,
  origin: Partial<RequesterOrigin> = {},
): SessionEventSourcePolicy => {
  const { chatType, conversationId, ...facts } = origin.asker ?? origin;
  const { senderId, senderAliases, senderName, senderUsername, senderE164 } = facts;
  const sender = {
    senderId,
    senderAliases,
    senderName,
    senderUsername,
    senderE164,
    ...(chatType === "direct" && { chatType, conversationId }),
  };
  return { toolsAllow, settings, sender };
};

export const captureRunSourcePolicy = ({ run, toolsAllow, disableTools }: FollowupRun) =>
  captureSourcePolicy(
    {
      toolsAllow: disableTools ? [] : toolsAllow,
      settings: { permissionMode: run.permissionMode, toolOverrides: run.toolOverrides },
    },
    run.internalEventExecution?.requesterOrigin ?? run.requesterOrigin,
  );

export function restoreSourcePolicy(
  saved: unknown,
  authority: AdmittedRunOperatorAuthority | undefined,
): SessionEventSourcePolicy {
  const policy = Value.Check(savedPolicy, saved) ? saved : undefined;
  const signIn = authority?.channelOwner ?? authority?.channelRecoverySource?.sender;
  const trusted =
    saved === undefined ||
    (policy && (!signIn || (policy.sender?.senderId || signIn.senderId) === signIn.senderId));
  return {
    ...policy,
    ...(!trusted && { toolsAllow: [] }),
    sender: signIn && {
      ...policy?.sender,
      messageProvider: signIn.channelId,
      accountId: signIn.accountId,
      senderId: signIn.senderId,
    },
  };
}
