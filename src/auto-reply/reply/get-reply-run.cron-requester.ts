import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-operator-authority.types.js";
import { createCronCreatorAuthorityCapability } from "../../agents/cron-creator-authority-context.js";
import { resolvePersonalCronProfileId } from "../../cron/personal-management.js";
import { normalizeCronAuthenticatedChannelRequester } from "../../cron/tools-allow-provenance.js";
import { normalizeAccountId } from "../../routing/account-id.js";
import { getCommandOwnerAuthority } from "../command-owner-authority.js";
import { getRequesterProfile } from "../requester-profile.js";
import type { MsgContext } from "../templating.js";

/** Native rooms do not identify a person; only the verified sender of this input does. */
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

/** A queued human input gets a new run ID. Retain editing, not the original runtime or host grant. */
export function bindQueuedPersonalCronEditor(profileId: string | undefined, allowCreation = false) {
  return profileId
    ? (runId: string, authority?: AdmittedRunOperatorAuthority) =>
        !authority?.roleSessionKey && resolvePersonalCronProfileId(authority) === profileId
          ? createCronCreatorAuthorityCapability(
              runId,
              { kind: "unknown" },
              undefined,
              undefined,
              undefined,
              allowCreation && !authority?.participationCeiling?.personalAutomationEdits
                ? true
                : undefined,
              {
                personalProfileId: profileId,
                personalEditsOnly:
                  allowCreation && !authority?.participationCeiling?.personalAutomationEdits
                    ? undefined
                    : true,
              },
            )
          : undefined
    : undefined;
}

/** Map fresh native ingress identity, not message text or stored delivery, to a requester. */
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

export function getNativeCronManagementOwner(
  context: object,
  source?: AdmittedRunOperatorAuthority,
): ReturnType<typeof getCommandOwnerAuthority> {
  const owner = getCommandOwnerAuthority(context);
  return source?.channelOwner &&
    source.grant.automations === "manage" &&
    !source.roleSessionKey &&
    !source.participationCeiling &&
    owner?.operatorAuthority === source
    ? owner
    : undefined;
}

export function admitNativeOwnerCron(
  runId: string,
  context: object,
  source?: AdmittedRunOperatorAuthority,
) {
  const owner = getNativeCronManagementOwner(context, source);
  const subject = owner?.operatorAuthority?.channelOwner;
  if (!subject || !owner.isCurrent()) {
    return undefined;
  }
  const requester = normalizeCronAuthenticatedChannelRequester({
    version: 1,
    channel: subject.channelId,
    accountId: subject.accountId,
    senderId: subject.senderId,
  });
  if (!requester) {
    return undefined;
  }
  return createCronCreatorAuthorityCapability(
    runId,
    { kind: "external", channel: subject.channelId },
    { source: "channel-owner" },
    undefined,
    requester,
  );
}
