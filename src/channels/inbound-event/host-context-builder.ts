import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import { bindCommandOwnerAuthority } from "../../auto-reply/command-owner-authority.js";
import {
  bindRequesterProfile,
  bindUnlinkedChannelRequester,
} from "../../auto-reply/requester-profile.js";
import type { MsgContext } from "../../auto-reply/templating.js";
import { buildInboundSessionCreationStamp } from "../../config/sessions/session-entry-provenance.js";
import type { ChannelOperatorDenial } from "../../gateway/channel-operator-authority.js";
import { decideChannelOwnerPrincipal } from "../../gateway/operator-admission.js";
import { captureChannelOperatorRunAuthority } from "../../gateway/operator-run-authority.js";
import { DEFAULT_ACCOUNT_ID } from "../../routing/account-id.js";
import { prepareSessionParticipantInput } from "../../sessions/session-participant-input.js";
import {
  bindHostChannelContextAdmissionEvidence,
  prepareHostChannelContextAdmissionEvidence,
  takeChannelParticipantInput,
  type AdmittedChannelIngressScope,
} from "../message-access/admission-evidence.js";
import { bindChildSessionPublication } from "../message-access/child-session-publication.js";
import type { ChannelIngressHostOwner } from "../message-access/ingress-host-owner.js";

type HostContextParams = {
  channel: string;
  accountId?: string;
  channelIngress?: Parameters<typeof prepareHostChannelContextAdmissionEvidence>[0]["ingress"];
  sender: { id?: string };
  route: {
    agentId: string;
    accountId?: string;
    routeSessionKey: string;
    dispatchSessionKey?: string;
  };
  reply: { nativeChannelId?: string; messageThreadId?: string | number; threadParentId?: string };
  conversation: {
    kind: "direct" | "group" | "channel";
    id: string;
    parentId?: string;
    threadId?: string;
    nativeChannelId?: string;
  };
  messageId?: string;
  message: { inboundEventKind?: "user_request" | "room_event" };
};
type MaybePromise<T> = T | Promise<T>;

/**
 * Build the context in the conversation, route and sender the host admitted. Plugin values are
 * kept only where they already name the admitted fact, so their own types (numeric thread ids)
 * and route carriers stay unchanged.
 */
function admittedContextParams<Params extends HostContextParams>(
  params: Params,
  admitted: AdmittedChannelIngressScope,
): Params {
  const { conversation, contextBinding } = admitted;
  const accountId = admitted.accountId || DEFAULT_ACCOUNT_ID;
  const nativeId = params.reply.nativeChannelId ?? params.conversation.nativeChannelId;
  const nativeChannelId =
    contextBinding.nativeChannelId ??
    ([conversation.id, conversation.parentId, conversation.threadId].includes(nativeId)
      ? nativeId
      : undefined);
  const replyThreadId = params.reply.messageThreadId;
  return {
    ...params,
    messageId: contextBinding.messageId ?? params.messageId,
    sender: {
      ...params.sender,
      id: admitted.rawPrincipalRef == null ? undefined : String(admitted.rawPrincipalRef),
    },
    route: {
      ...params.route,
      agentId: contextBinding.agentId,
      ...((params.route.accountId ?? params.accountId ?? DEFAULT_ACCOUNT_ID) === accountId
        ? {}
        : { accountId }),
      ...((params.route.dispatchSessionKey ?? params.route.routeSessionKey) ===
      contextBinding.sessionKey
        ? {}
        : { dispatchSessionKey: contextBinding.sessionKey }),
    },
    conversation: { ...params.conversation, ...conversation, nativeChannelId },
    reply: {
      ...params.reply,
      nativeChannelId,
      threadParentId: conversation.parentId,
      messageThreadId:
        replyThreadId !== undefined && String(replyThreadId) === conversation.threadId
          ? replyThreadId
          : conversation.threadId,
    },
    message: { ...params.message, inboundEventKind: contextBinding.inboundEventKind },
  };
}

/** Wrap the ordinary builder with the private bundled-channel evidence binding. */
export function createHostChannelInboundEventContextBuilder<
  Params extends HostContextParams,
  Built extends MsgContext,
>(
  buildContext: (params: Params) => MaybePromise<Built>,
  owner?: ChannelIngressHostOwner,
): (params: Params) => MaybePromise<Built> {
  return (params) => {
    const { preparation, admitted: scope } = prepareHostChannelContextAdmissionEvidence({
      owner,
      channelId: params.channel,
      ingress: params.channelIngress,
    });
    const result = buildContext(scope ? admittedContextParams(params, scope) : params);
    const bindEvidence = (built: Built) => {
      const ingress = params.channelIngress;
      if (owner && scope && ingress && ingress !== "unsupported") {
        const binding = scope.contextBinding;
        const bindParticipants = () => {
          const batch = (Array.isArray(ingress) ? ingress : [ingress]).map(
            takeChannelParticipantInput,
          );
          if (
            !owner.isLive() ||
            batch.some(
              (input) => !input || input.gatewayContext !== owner.resolveGatewayContext?.(),
            )
          ) {
            return;
          }
          for (const input of batch) {
            if (input) {
              prepareSessionParticipantInput(built, input.identity, input.promptedAt);
            }
          }
          // Publication remains single-source; ordinary ingress can renew without a public audience.
          const publication = batch.length === 1 ? batch[0]?.childSessionPublication : undefined;
          if (publication) {
            const gateway = owner.resolveGatewayContext?.();
            const ownerIsCurrent = () =>
              owner.isLive() && Boolean(gateway) && owner.resolveGatewayContext?.() === gateway;
            const assertOwnerCurrent = () => {
              if (!ownerIsCurrent()) {
                throw new Error("Public ingress owner is no longer current.");
              }
            };
            const prepare = publication.prepare;
            bindChildSessionPublication(
              built,
              binding.sessionKey,
              () => {
                assertOwnerCurrent();
                publication.assertCurrent();
              },
              prepare
                ? async () => {
                    if (!ownerIsCurrent()) {
                      return null;
                    }
                    const assertCurrent = await prepare();
                    if (!ownerIsCurrent() || !assertCurrent) {
                      return null;
                    }
                    return () => {
                      assertOwnerCurrent();
                      assertCurrent();
                    };
                  }
                : undefined,
              publication.audience === "public" && binding.inboundEventKind === "user_request",
            );
          }
          const principal = batch.at(-1)?.verifiedPrincipal;
          const principalKey = principal && JSON.stringify(principal);
          const gateway = owner.resolveGatewayContext?.();
          if (!gateway) {
            return;
          }
          const requester = batch.at(-1)?.requesterProfile;
          // Retain an actual absent linkage result, not the later absence of a live grant.
          // Mixed/batched ingress keeps ordinary explicit-user validation.
          if (
            batch.length === 1 &&
            principal &&
            !requester &&
            binding.inboundEventKind === "user_request" &&
            built.SenderId === principal.senderId &&
            (built.AccountId ?? DEFAULT_ACCOUNT_ID) === principal.accountId &&
            built.OriginatingChannel === principal.channelId
          ) {
            bindUnlinkedChannelRequester(
              built,
              () => owner.isLive() && owner.resolveGatewayContext?.() === gateway,
            );
          }
          const sender =
            principal &&
            built.SenderId === principal.senderId &&
            (built.AccountId ?? DEFAULT_ACCOUNT_ID) === principal.accountId &&
            built.OriginatingChannel === principal.channelId &&
            batch.every((input) => JSON.stringify(input?.verifiedPrincipal) === principalKey)
              ? principal
              : undefined;
          const sameRequester =
            sender &&
            requester &&
            batch.every((input) => input?.requesterProfile?.id === requester.id);
          const linked =
            sameRequester && batch.every((input) => input?.requesterProfile?.isCurrent());
          if (linked && requester) {
            // Retain the remote provenance and record the attested human contribution too.
            for (const input of batch) {
              if (input) {
                prepareSessionParticipantInput(
                  built,
                  { type: "profile", id: requester.id },
                  input.promptedAt,
                );
              }
            }
          }
          const links = batch.map((input) => input?.operatorAuthority);
          const prepared = links.at(-1);
          const config = gateway.getRuntimeConfig();
          // The operator decision is fixed here, when the message is admitted. A listed owner is
          // the owner principal even when linked; another linked operator profile keeps its grant.
          const admitted =
            sender && owner.isLive() && owner.resolveGatewayContext?.() === gateway
              ? (decideChannelOwnerPrincipal(config, sender) ??
                (linked &&
                prepared?.state === "linked" &&
                links.every((link) => link?.state === "linked" && link.isCurrent(config))
                  ? { ...prepared.operatorProfile, recoveryReference: prepared.recoveryReference }
                  : undefined))
              : undefined;
          const operatorAuthority =
            admitted &&
            captureChannelOperatorRunAuthority({
              ...admitted,
              getRuntimeConfig: () => gateway.getRuntimeConfig(),
            });
          if (operatorAuthority?.rolePolicy?.sandboxRequired) {
            // Inbound metadata can create the row before dispatch. Carry the
            // already-admitted requirement through that existing creation owner.
            const creation = buildInboundSessionCreationStamp(built);
            built.SessionCreation = {
              ...(built.SessionCreation ?? {
                via: creation.createdVia,
                actor: creation.createdActor,
              }),
              sandbox: "required",
            };
          }
          // A linked sender runs under its role or not at all; it never falls back to unlinked.
          const operator =
            operatorAuthority ??
            links.find((link): link is ChannelOperatorDenial => link?.state === "denied") ??
            (links.some((link) => link?.state === "linked")
              ? ({ state: "denied", refusal: "access-ended" } as const)
              : undefined);
          if (requester && (linked || (sameRequester && operator && "refusal" in operator))) {
            bindRequesterProfile(built, {
              ...requester,
              operatorAuthority: operator,
              ...(operatorAuthority && prepared?.state === "linked"
                ? {
                    operatorIsCurrent: () =>
                      owner.isLive() &&
                      owner.resolveGatewayContext?.() === gateway &&
                      batch.every((input) => input?.requesterProfile?.isCurrent()) &&
                      links.every(
                        (link) =>
                          link?.state === "linked" && link.isCurrent(gateway.getRuntimeConfig()),
                      ),
                  }
                : {}),
              isCurrent: () =>
                owner.isLive() &&
                owner.resolveGatewayContext?.() === gateway &&
                batch.every((input) => input?.requesterProfile?.isCurrent()),
            });
          }
          const authority = batch.at(-1)?.commandOwnerAuthority;
          const ownerPrincipal = batch.at(-1)?.commandOwnerPrincipal;
          if (
            !authority?.source ||
            !ownerPrincipal ||
            built.SenderId !== ownerPrincipal.senderId ||
            (built.AccountId ?? DEFAULT_ACCOUNT_ID) !== ownerPrincipal.accountId ||
            built.OriginatingChannel !== ownerPrincipal.channelId ||
            batch.some(
              (input) =>
                JSON.stringify(input?.commandOwnerPrincipal) !== JSON.stringify(ownerPrincipal),
            ) ||
            !authority.isCurrent(gateway.getRuntimeConfig())
          ) {
            return;
          }
          bindCommandOwnerAuthority(built, {
            channelPrincipal: ownerPrincipal,
            recoveryReference: authority.recoveryReference,
            operatorAuthority,
            // The owner decision above is fixed at admission; only the ingress lifetime ends it.
            isCurrent: () => owner.isLive() && owner.resolveGatewayContext?.() === gateway,
          });
        };
        bindParticipants();
      }
      bindHostChannelContextAdmissionEvidence({
        context: built,
        preparation,
      });
      return built;
    };
    return isPromiseLike(result) ? result.then(bindEvidence) : bindEvidence(result);
  };
}
