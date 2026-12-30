import {
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
} from "../../../packages/gateway-protocol/src/client-info.js";
import type { ConversationReadInvocationOrigin } from "../../channels/plugins/conversation-read-origin.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { withMessageActionInvocationConfig } from "../../gateway/message-action-turn-capability.js";
import type { MessageActionGateway } from "../../infra/outbound/message-action-contracts.js";
import type {
  OutboundGatewayRequest,
  OutboundGatewayRequestContext,
} from "../../infra/outbound/message-gateway-options.js";
import { hasInProcessGatewayToolCaller } from "./gateway-caller-availability.js";
import {
  readGatewayCallOptions,
  resolveGatewayOptions,
  resolveMessageActionAgentRuntimeIdentity,
  resolveMessageActionAgentRuntimeIdentityToken,
} from "./gateway.js";
import {
  bindAgentToolGatewayRequest,
  withAgentToolGatewayRuntimeIdentity,
} from "./in-process-gateway.js";

export function createMessageToolGateway(
  params: Record<string, unknown>,
  options?: {
    conversationReadOrigin?: ConversationReadInvocationOrigin;
    messageActionTurnCapability?: string;
    /** Presented only for sends whose channel binds a receipt to the sending session. */
    receiptTurnCapability?: string;
    agentSessionKey?: string;
    runId?: string;
    sessionId?: string;
  },
  signal?: AbortSignal,
  invocation?: {
    resolveConfig: () => OpenClawConfig;
    preserveWriteOutcome: boolean;
    hasScheduledAuthority: boolean;
  },
): MessageActionGateway | undefined {
  delete params.gatewayUrl;
  delete params.gatewayToken;
  if (options?.conversationReadOrigin === "direct-operator") {
    return undefined;
  }
  const boundRequest = hasInProcessGatewayToolCaller()
    ? withMessageActionInvocationConfig(
        options?.messageActionTurnCapability,
        invocation?.resolveConfig,
        () =>
          bindAgentToolGatewayRequest({
            forwardAbortSignal: !invocation?.preserveWriteOutcome,
          }),
      )
    : undefined;
  const { target, ...connection } = resolveGatewayOptions(readGatewayCallOptions(params));
  const requireBoundScheduledGateway =
    invocation?.hasScheduledAuthority === true && !boundRequest
      ? async <T>(): Promise<T> => {
          throw new Error("Scheduled message actions require an active bound Gateway.");
        }
      : undefined;
  const identityParams = ({
    bindsMessageActionSource,
    ...context
  }: OutboundGatewayRequestContext = {}) => ({
    target: boundRequest ? ("local" as const) : target,
    turnCapability:
      options?.messageActionTurnCapability ??
      (bindsMessageActionSource ? options?.receiptTurnCapability : undefined),
    turnCapabilitySessionKey: options?.agentSessionKey,
    runId: options?.runId,
    sessionId: options?.sessionId,
    ...context,
  });
  return {
    ...connection,
    clientName: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
    clientDisplayName: "agent",
    mode: GATEWAY_CLIENT_MODES.BACKEND,
    ...(requireBoundScheduledGateway
      ? { request: requireBoundScheduledGateway }
      : boundRequest
        ? {
            request: async <T>(
              request: OutboundGatewayRequest,
              context?: OutboundGatewayRequestContext,
            ) => {
              const identity = await resolveMessageActionAgentRuntimeIdentity(
                identityParams(context),
              );
              return boundRequest<T>(
                withAgentToolGatewayRuntimeIdentity(
                  { ...request, signal: request.signal ?? signal },
                  identity,
                ),
              );
            },
          }
        : {
            resolveAgentRuntimeIdentityToken: (context?: OutboundGatewayRequestContext) =>
              resolveMessageActionAgentRuntimeIdentityToken(identityParams(context)),
          }),
  };
}
