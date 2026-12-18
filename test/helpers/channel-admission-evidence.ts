import {
  bindHostChannelContextAdmissionEvidence,
  prepareHostChannelContextAdmissionEvidence,
  readChannelContextAdmissionEvidence,
  recordChannelIngressResolution,
  type ChannelAdmissionAudit,
  type ChannelAdmissionEvidence,
} from "../../src/channels/message-access/admission-evidence.js";
import type { ResolvedChannelMessageIngress } from "../../src/channels/message-access/runtime-types.js";
import type { GatewayRequestContext } from "../../src/gateway/server-methods/types.js";

export function createTestChannelIngressOwner(params: {
  audit: ChannelAdmissionAudit;
  channelId: string;
  gateway?: GatewayRequestContext;
}) {
  const gateway =
    params.gateway ??
    ({
      channelAdmissionAudit: params.audit,
      getRuntimeConfig: () => ({}),
    } as GatewayRequestContext);
  return {
    channelId: params.channelId,
    record: {},
    epoch: {},
    isLive: () => true,
    resolveGatewayContext: params.gateway?.resolveGatewayContext ?? (() => gateway),
  };
}

export function createChannelParticipantAdmissionEvidence(params: {
  audit: ChannelAdmissionAudit;
  channelId: string;
  accountId?: string;
  participantId: string | number;
  identifierAuthentication?: "affected" | "evaluated" | "not-evaluated";
}): ChannelAdmissionEvidence | undefined {
  return bindTestChannelParticipantAdmissionEvidence({ ...params, context: {} });
}

export function bindTestChannelParticipantAdmissionEvidence(params: {
  audit: ChannelAdmissionAudit;
  context: object;
  channelId: string;
  accountId?: string;
  participantId: string | number;
  identifierAuthentication?: "affected" | "evaluated" | "not-evaluated";
  gateway?: GatewayRequestContext;
}): ChannelAdmissionEvidence | undefined {
  const result = {
    state: {
      conversationKind: "direct",
      event: { kind: "message", authMode: "inbound", mayPair: true },
      routeFacts: [],
    },
    ingress: { admission: "dispatch" },
  } as unknown as ResolvedChannelMessageIngress;
  const owner = createTestChannelIngressOwner(params);
  const ingress = recordChannelIngressResolution({
    result,
    owner,
    channelId: params.channelId,
    accountId: params.accountId,
    rawPrincipalRef: params.participantId,
    participantOutcomeAffecting: false,
    identifierAuthentication: params.identifierAuthentication ?? "not-evaluated",
    scope: {
      conversation: { kind: "direct", id: "test-conversation" },
      contextBinding: {
        agentId: "main",
        sessionKey: "agent:main:test:dm:test-conversation",
        inboundEventKind: "user_request",
      },
    },
  });
  const { preparation } = prepareHostChannelContextAdmissionEvidence({
    owner,
    channelId: params.channelId,
    ingress,
  });
  bindHostChannelContextAdmissionEvidence({ context: params.context, preparation });
  return readChannelContextAdmissionEvidence(params.context);
}
