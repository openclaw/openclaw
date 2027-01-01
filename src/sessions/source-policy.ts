import { Type } from "typebox";
import { Value } from "typebox/value";
import {
  SessionPermissionModeSchema,
  SessionToolOverridesSchema,
} from "../../packages/gateway-protocol/src/schema/sessions-row.js";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import {
  appMessageSender,
  decodeRequesterOrigin,
  type RequesterOrigin,
} from "../agents/requester-origin.js";
import type { SessionEventSourcePolicy } from "../auto-reply/reply/session-event-contract.js";
import { getResidentUserProfileDisplay } from "../state/user-profile-list.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel-constants.js";
import type { FollowupRun } from "./session-controller.contracts.js";

const names = Type.Array(Type.String());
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
  sender: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  requesterMayJoin: Type.Optional(Type.Literal(true)),
  runtimePolicySessionKey: Type.Optional(Type.String()),
});

export const captureSourcePolicy = (
  { toolsAllow, settings }: SessionEventSourcePolicy,
  origin: Partial<RequesterOrigin> = {},
): SessionEventSourcePolicy => {
  const {
    sessionKey: _sessionKey,
    operatorProfileId: _operatorProfileId,
    delegatedCreatorProfileId: _delegatedCreatorProfileId,
    messageThreadId: _messageThreadId,
    asker: _asker,
    ...sender
  } = origin.asker ?? origin;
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

function readAppSender(authority: AdmittedRunOperatorAuthority | undefined) {
  if (
    !authority ||
    authority.channelOwner ||
    authority.channelRecoverySource ||
    authority.profileId === GATEWAY_OWNER_PROFILE_ID
  ) {
    return undefined;
  }
  const { id, displayName } = getResidentUserProfileDisplay(authority.profileId);
  return appMessageSender({ id, name: displayName });
}

export function restoreSourcePolicy(
  saved: unknown,
  authority: AdmittedRunOperatorAuthority | undefined,
  sessionKey: string,
  neverSignedIn?: true,
): SessionEventSourcePolicy {
  const policy = Value.Check(savedPolicy, saved) ? saved : undefined;
  const origin = policy && decodeRequesterOrigin({ ...policy.sender, sessionKey });
  const signIn = authority?.channelOwner ?? authority?.channelRecoverySource?.sender;
  const trusted =
    (saved === undefined && !neverSignedIn) ||
    (origin && (!signIn || (origin.senderId || signIn.senderId) === signIn.senderId));
  const captured = captureSourcePolicy(policy ?? {}, origin);
  return {
    ...captured,
    runtimePolicySessionKey: policy?.runtimePolicySessionKey,
    ...(trusted ? { requesterMayJoin: policy?.requesterMayJoin } : { toolsAllow: [] }),
    sender: signIn
      ? {
          ...captured.sender,
          messageProvider: signIn.channelId,
          accountId: signIn.accountId,
          senderId: signIn.senderId,
        }
      : neverSignedIn || origin?.messageProvider === INTERNAL_MESSAGE_CHANNEL
        ? captured.sender
        : saved === undefined
          ? readAppSender(authority)
          : undefined,
  };
}
