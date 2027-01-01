import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-operator-authority.types.js";
import { createCronCreatorAuthorityCapability } from "../../agents/cron-creator-authority-context.js";
import { sessionCreatorProfileId } from "../../config/sessions/session-entry-provenance.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { resolvePersonalCronProfileId } from "../../cron/personal-management.js";
import { normalizeCronAuthenticatedChannelRequester } from "../../cron/tools-allow-provenance.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { normalizeAccountId } from "../../routing/account-id.js";
import { getCommandOwnerAuthority } from "../command-owner-authority.js";
import { getRequesterProfile } from "../requester-profile.js";
import type { MsgContext } from "../templating.js";

const log = createSubsystemLogger("cron");

export function resolveReplyPersonalCronProfileId(
  context: MsgContext,
  authority?: AdmittedRunOperatorAuthority,
) {
  const id = resolvePersonalCronProfileId(authority);
  return id &&
    getRequesterProfile(context)?.id === id &&
    !context.SenderIsBot &&
    !context.InternalTurnSource
    ? id
    : undefined;
}

type CreationSession = Pick<SessionEntry, "owner" | "createdActor">;

function canCreateInSession(session: CreationSession | undefined, profileId: string | undefined) {
  const owner = session?.owner?.actor;
  return (
    (owner?.type === "human" && owner.id === profileId) ||
    sessionCreatorProfileId(session?.createdActor) === profileId
  );
}

export function bindQueuedPersonalCronEditor(
  profileId: string | undefined,
  creationSession?: CreationSession,
) {
  const remindersOnly = creationSession && !canCreateInSession(creationSession, profileId);
  return profileId
    ? (runId: string, authority?: AdmittedRunOperatorAuthority) =>
        resolvePersonalCronProfileId(authority) === profileId
          ? createCronCreatorAuthorityCapability(
              runId,
              { kind: "unknown" },
              undefined,
              undefined,
              undefined,
              undefined,
              {
                personalProfileId: profileId,
                personalEditsOnly: true,
                ...(remindersOnly ? { personalRemindersOnly: true } : {}),
              },
            )
          : undefined
    : undefined;
}

export function resolveReplyCronChannelRequester(
  context: object,
  params: {
    channel?: string;
    senderId?: string;
    accountId?: string;
  },
) {
  const owner = getCommandOwnerAuthority(context);
  const principal = owner?.channelPrincipal;
  if (
    !principal ||
    !owner.isCurrent() ||
    principal.channelId !== params.channel ||
    principal.accountId !== normalizeAccountId(params.accountId) ||
    principal.senderId !== params.senderId
  ) {
    return undefined;
  }
  return normalizeCronAuthenticatedChannelRequester({
    version: 1,
    channel: principal.channelId,
    accountId: principal.accountId,
    senderId: principal.senderId,
  });
}

export function createReplyCronAuthorityFactory(
  context: object,
  params: Parameters<typeof resolveReplyCronChannelRequester>[1] & {
    channel: string;
    personalProfileId?: string;
    creationSession?: CreationSession;
  },
) {
  const authority = getCommandOwnerAuthority(context);
  const requester = resolveReplyCronChannelRequester(context, params);
  const grant = authority?.operatorAuthority?.grant;
  if (!authority || !requester || (grant && grant.automations !== "manage")) {
    const personalProfileId = params.personalProfileId;
    const canCreate = canCreateInSession(params.creationSession, personalProfileId);
    return personalProfileId
      ? (runId: string) =>
          createCronCreatorAuthorityCapability(
            runId,
            { kind: "external", channel: params.channel },
            undefined,
            undefined,
            undefined,
            canCreate ? true : undefined,
            canCreate
              ? { personalProfileId }
              : { personalProfileId, personalEditsOnly: true, personalRemindersOnly: true },
          )
      : undefined;
  }
  return (runId: string, isCurrentOwner = () => authority.isCurrent()) =>
    isCurrentOwner()
      ? createCronCreatorAuthorityCapability(
          runId,
          { kind: "external", channel: params.channel },
          { source: "channel-owner" },
          undefined,
          requester,
          undefined,
          { personalProfileId: params.personalProfileId },
        )
      : undefined;
}

export function logReplyCronOwnerWithoutAuthority(
  context: object,
  params: { channel?: string; accountId?: string },
): void {
  const owner = getCommandOwnerAuthority(context);
  const reason = !owner?.channelPrincipal
    ? "ingress-identity-unbound"
    : !owner.isCurrent()
      ? "owner-revoked"
      : (owner.operatorAuthority?.grant.automations ?? "manage") !== "manage"
        ? "grant-without-manage"
        : "ingress-identity-mismatch";
  log.info("cron: owner turn without management authority", {
    channel: params.channel,
    accountId: normalizeAccountId(params.accountId),
    reason,
  });
}
