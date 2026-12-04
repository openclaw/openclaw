import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import { DEFAULT_PROVIDER } from "../../agents/defaults.js";
import { resolveDefaultModelForAgent } from "../../agents/model-selection-config.js";
import { createModelVisibilityPolicy } from "../../agents/model-visibility-policy.js";
import {
  captureOperatorModelPolicySnapshot,
  resolveOperatorModelDefault,
} from "../../agents/operator-model-policy.js";
import type { PreparedOperatorModelPolicy } from "../../agents/operator-model-policy.types.js";
import { bindCommandOwnerAuthority } from "../../auto-reply/command-owner-authority.js";
import {
  bindRequesterProfile,
  bindUnlinkedChannelRequester,
} from "../../auto-reply/requester-profile.js";
import type { MsgContext } from "../../auto-reply/templating.js";
import { buildInboundSessionCreationStamp } from "../../config/sessions/session-entry-provenance.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ChannelOperatorDenial } from "../../gateway/channel-operator-authority.js";
import { decideChannelOwnerPrincipal } from "../../gateway/operator-admission.js";
import { captureChannelOperatorRunAuthority } from "../../gateway/operator-run-authority.js";
import { getProcessGatewayPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata-state.js";
import { DEFAULT_ACCOUNT_ID } from "../../routing/account-id.js";
import { prepareSessionParticipantInput } from "../../sessions/session-participant-input.js";
import {
  bindHostChannelContextAdmissionEvidence,
  prepareHostChannelContextAdmissionEvidence,
  takeChannelParticipantInput,
} from "../message-access/admission-evidence.js";
import { bindChildSessionPublication } from "../message-access/child-session-publication.js";
import type { ChannelIngressHostOwner } from "../message-access/ingress-host-owner.js";
import type { ChannelIngressContextBinding } from "../message-access/runtime-types.js";

type HostContextParams = {
  channel: string;
  accountId?: string;
  channelIngress?: Parameters<typeof prepareHostChannelContextAdmissionEvidence>[0]["ingress"];
  sender: { id?: string | number | null };
  route: { agentId: string; routeSessionKey: string; dispatchSessionKey?: string };
  reply: { nativeChannelId?: string };
  conversation: { nativeChannelId?: string };
  messageId?: string;
  message: { inboundEventKind?: "user_request" | "room_event" };
};
type MaybePromise<T> = T | Promise<T>;

/**
 * Whether the role leaves this agent any model to run on, chosen as model selection will choose.
 * A role wildcard can match models only the live catalog lists, so a policy with one always does.
 */
function operatorModelPolicyLeavesAgentModel(
  cfg: OpenClawConfig,
  agentId: string,
  policy: PreparedOperatorModelPolicy | undefined,
): boolean {
  if (!policy || captureOperatorModelPolicySnapshot(policy)?.allowed.wildcards.length !== 0) {
    return true;
  }
  const manifestPlugins = getProcessGatewayPluginMetadataSnapshot() ?? [];
  const primary = resolveDefaultModelForAgent({
    cfg,
    agentId,
    manifestPlugins,
    allowPluginNormalization: false,
  });
  const visibility = createModelVisibilityPolicy({
    cfg,
    agentId,
    manifestPlugins,
    catalog: [],
    defaultProvider: primary?.provider ?? DEFAULT_PROVIDER,
    defaultModel: primary,
  });
  return Boolean(
    resolveOperatorModelDefault({
      cfg,
      agentId,
      manifestPlugins,
      policy,
      model: undefined,
      allows: visibility.allows,
    }),
  );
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
    const preparation = prepareHostChannelContextAdmissionEvidence({
      owner,
      channelId: params.channel,
      accountId: params.accountId,
      ingress: params.channelIngress,
      rawPrincipalRef: params.sender.id,
      contextParams: params,
    });
    const result = buildContext(params);
    const bindEvidence = (built: Built) => {
      if (owner?.channelId === params.channel) {
        const binding: ChannelIngressContextBinding = {
          agentId: params.route.agentId,
          sessionKey: params.route.dispatchSessionKey ?? params.route.routeSessionKey,
          nativeChannelId: params.reply.nativeChannelId ?? params.conversation.nativeChannelId,
          messageId: params.messageId,
          inboundEventKind: params.message.inboundEventKind ?? "user_request",
        };
        const bindParticipants = () => {
          if (!params.channelIngress || params.channelIngress === "unsupported") {
            return;
          }
          const resolutions = Array.isArray(params.channelIngress)
            ? params.channelIngress
            : [params.channelIngress];
          const batch = resolutions.map(takeChannelParticipantInput);
          // Batched ingress uses the final transport message id; every source keeps its own accepted time.
          if (
            batch.at(-1)?.binding.messageId !== binding.messageId ||
            !owner.isLive() ||
            batch.some(
              (input) =>
                !input ||
                input.owner !== owner ||
                input.gatewayContext !== owner.resolveGatewayContext?.() ||
                input.identity.pluginId !== params.channel ||
                input.binding.agentId !== binding.agentId ||
                input.binding.sessionKey !== binding.sessionKey ||
                input.binding.nativeChannelId !== binding.nativeChannelId ||
                input.binding.inboundEventKind !== binding.inboundEventKind,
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
          // A role that leaves this agent no model refuses here, once, instead of at model selection.
          const operator =
            operatorAuthority &&
            !operatorModelPolicyLeavesAgentModel(
              config,
              binding.agentId,
              operatorAuthority.modelPolicy,
            )
              ? ({ state: "denied", refusal: "role-denies" } as const)
              : (operatorAuthority ??
                links.find((link): link is ChannelOperatorDenial => link?.state === "denied") ??
                (links.some((link) => link?.state === "linked")
                  ? ({ state: "denied", refusal: "access-ended" } as const)
                  : undefined));
          if (requester && (linked || (sameRequester && operator && "refusal" in operator))) {
            bindRequesterProfile(built, {
              ...requester,
              operatorAuthority: operator,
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
