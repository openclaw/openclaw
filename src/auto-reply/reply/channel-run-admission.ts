import {
  createOperationalRunInstanceRef,
  getAdmittedRunDelegatedAuthority,
  prepareAgentRunAdmission,
  resolveAdmittedRunActiveAssertion,
  type AdmittedRunContext,
  type AdmittedRunOperatorAuthority,
  type PreparedAgentRunAdmission,
} from "../../agents/admitted-run-context.js";
import type { ExecutionIdentityAdmissionFacts } from "../../audit/execution-identity-admission.js";
import {
  consumeChannelAdmissionEvidence,
  recordChannelAdmissionDecision,
  type ChannelAdmissionEvidence,
} from "../../channels/message-access/admission-evidence.js";
import {
  admitChildSessionPublication,
  prepareChildSessionPublication,
} from "../../channels/message-access/child-session-publication.js";
import { ChannelRunAuthorizationError } from "../../channels/message-access/run-authorization-error.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  readGatewayLocalUserIngressFacts,
  type GatewayLocalUserIngress,
} from "../../gateway/local-user-ingress.js";
import { isChannelOwner } from "../../gateway/operator-admission.js";
import { admitUnlinkedChannelRequester } from "../requester-profile.js";

/** Adapt reply ingress to admission; authenticated Gateway attach has no plugin-channel decision. */
function consumeChannelRunAdmission(
  evidence: ChannelAdmissionEvidence | undefined,
  gatewayLocalUserIngress?: GatewayLocalUserIngress,
): {
  ingressState: ExecutionIdentityAdmissionFacts["ingress"]["state"];
  facts: Pick<ExecutionIdentityAdmissionFacts, "invoker" | "assurance" | "representedSubject"> &
    Partial<Pick<ExecutionIdentityAdmissionFacts, "ingress">>;
  onAdmitted: (context: AdmittedRunContext) => void;
} {
  const gatewayFacts = readGatewayLocalUserIngressFacts(gatewayLocalUserIngress);
  if (gatewayFacts) {
    return {
      ingressState: gatewayFacts.ingress.state,
      facts: gatewayFacts,
      onAdmitted: () => undefined,
    };
  }
  const admission = consumeChannelAdmissionEvidence(evidence);
  return {
    ingressState: admission.ingressState,
    facts: {
      invoker: admission.invoker,
      ...(admission.assuranceRef
        ? {
            assurance: [
              {
                kind: "channel-admission" as const,
                rawEvidenceRef: admission.assuranceRef,
                // Core verified the registered record/epoch/scope handoff; the
                // native plugin remains the remote participant-fact producer.
                strength: "boundary-verified" as const,
              },
            ],
          }
        : {}),
    },
    onAdmitted: (context) => {
      const token = context.executionIdentityToken;
      if (token && admission.decisionCoverage && admission.identifierAuthentication) {
        recordChannelAdmissionDecision(evidence, {
          contextId: token.contextId,
          executionId: token.executionId,
          runId: token.runId,
          occurredAt: token.createdAt,
          coverageState: admission.decisionCoverage,
          identifierAuthentication: admission.identifierAuthentication,
        });
      }
    },
  };
}

/** Defer evidence consumption until the selected runtime actually admits the run. */
export function prepareChannelRunAdmission(params: {
  cfg: OpenClawConfig;
  sourceContext?: object;
  runId: string;
  agentId: string;
  ingressKind: ExecutionIdentityAdmissionFacts["ingress"]["kind"];
  boundary: string;
  evidence?: ChannelAdmissionEvidence;
  gatewayLocalUserIngress?: GatewayLocalUserIngress;
  assertSourceCurrent?: () => void;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  /** Captured transport identity used to decide configured-owner audience once at ingress. */
  channelOwnerIdentity?: import("../../gateway/operator-admission.js").ChannelSenderFacts;
  onAdmitted?: (context: AdmittedRunContext) => void;
}): PreparedAgentRunAdmission {
  const operationalRunInstance = createOperationalRunInstanceRef(params.runId);
  let prepared: PreparedAgentRunAdmission | undefined;
  let closed = false;
  const assertSourceCurrent = () => {
    if (prepared) {
      prepared.assertSourceCurrent();
      return;
    }
    params.assertSourceCurrent?.();
  };
  return Object.freeze({
    operationalRunInstance,
    assertSourceCurrent,
    assertCurrent: () => {
      if (closed) {
        throw new Error("prepared execution context is already closed");
      }
      prepared?.assertCurrent();
    },
    readOperatorAuthority: () => {
      if (closed && params.operatorAuthority) {
        throw new Error("prepared execution context is already closed");
      }
      assertSourceCurrent();
      return params.operatorAuthority;
    },
    admit: (runtimeKind, runtimeInstanceId) => {
      if (closed) {
        return Promise.reject(new Error("prepared execution context is already closed"));
      }
      if (!prepared) {
        const channelAdmission = consumeChannelRunAdmission(
          params.evidence,
          params.gatewayLocalUserIngress,
        );
        prepared = prepareAgentRunAdmission({
          cfg: params.cfg,
          assertSourceCurrent: params.assertSourceCurrent,
          operationalRunInstance,
          operatorAuthority: params.operatorAuthority,
          channelOwner:
            params.channelOwnerIdentity === undefined
              ? undefined
              : params.channelOwnerIdentity.authentication === "verified" &&
                isChannelOwner(params.cfg, params.channelOwnerIdentity),
          facts: {
            runId: params.runId,
            agentId: params.agentId,
            ingress: {
              kind: params.ingressKind,
              boundary: params.boundary,
              state: channelAdmission.ingressState,
            },
            ...channelAdmission.facts,
          },
          onAdmitted: async (context) => {
            if (params.sourceContext) {
              await prepareChildSessionPublication(params.sourceContext);
            }
            channelAdmission.onAdmitted(context);
            if (params.sourceContext) {
              try {
                admitChildSessionPublication(
                  params.sourceContext,
                  context.operationalRunInstance,
                  () => {
                    if (!getAdmittedRunDelegatedAuthority(context)) {
                      throw new Error("Public ingress run is no longer active.");
                    }
                  },
                );
              } catch (error) {
                throw new ChannelRunAuthorizationError(error);
              }
            }
            if (
              params.sourceContext &&
              params.ingressKind === "channel" &&
              !params.operatorAuthority
            ) {
              const assertRunCurrent = resolveAdmittedRunActiveAssertion(context);
              if (assertRunCurrent) {
                admitUnlinkedChannelRequester(
                  params.sourceContext,
                  context.operationalRunInstance,
                  assertRunCurrent,
                );
              }
            }
            params.onAdmitted?.(context);
          },
        });
      }
      return prepared.admit(runtimeKind, runtimeInstanceId);
    },
    close: () => {
      closed = true;
      prepared?.close();
    },
  });
}
