import type { GatewayUiCommandTarget } from "../gateway/ui-command-target.types.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import type { ReplyTurnParticipants } from "../sessions/session-controller.contracts.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel-constants.js";
import type { AdmittedRunOperatorAuthority } from "./admitted-run-operator-authority.types.js";
import type { WebchatMcpRequester } from "./agent-bundle-mcp-webchat-requester.types.js";
import { isPersonStartedRun } from "./run-requester-profile.js";
import { getGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";

export function readWebchatMcpRequester(run: {
  sessionKey?: string;
}): WebchatMcpRequester | undefined {
  const caller = getGatewayToolCallerIdentity();
  return caller?.sessionKey === run.sessionKey ? caller?.webchatMcpRequester : undefined;
}

export function captureRunMcpRequester(
  attempt: {
    sessionId: string;
    gatewayUiCommandTarget?: GatewayUiCommandTarget;
    senderId?: string | null;
    messageChannel?: string | null;
    messageProvider?: string | null;
    inputProvenance?: InputProvenance;
    spawnedBy?: string | null;
    controlOperation?: unknown;
    scheduledToolPolicy?: unknown;
  },
  params: {
    mcpRequesterProfileId?: string;
    operatorAuthority?: AdmittedRunOperatorAuthority;
    assertActive: () => void;
    participants?: ReplyTurnParticipants;
    directBrowserTurn: boolean;
    trigger?: string;
  },
): WebchatMcpRequester | undefined {
  const { operatorAuthority, mcpRequesterProfileId: profileId, participants } = params;
  if (!profileId || !isPersonStartedRun({ ...attempt, trigger: params.trigger })) {
    return undefined;
  }
  const browser = attempt.gatewayUiCommandTarget;
  if (
    browser &&
    (!params.directBrowserTurn ||
      !participants ||
      !browser.connId ||
      browser.profileId !== profileId ||
      attempt.senderId?.trim() ||
      (attempt.messageChannel ?? attempt.messageProvider) !== "webchat")
  ) {
    return undefined;
  }
  return Object.freeze({
    sessionId: attempt.sessionId,
    requesterSenderId: profileId,
    assertCurrent: () => {
      params.assertActive();
      if (operatorAuthority?.profileId !== profileId) {
        throw new Error("Personal MCP requires the current authenticated requester.");
      }
      const person = participants?.resolve();
      if (
        (participants && person?.profileId !== profileId) ||
        (browser &&
          (!person ||
            (person.operatorAuthority.source ?? person.operatorAuthority) !==
              (operatorAuthority.source ?? operatorAuthority) ||
            person.gatewayUiCommandTarget?.connId !== browser.connId ||
            person.gatewayUiCommandTarget.profileId !== profileId))
      ) {
        throw new Error("Personal MCP requires the current authenticated requester.");
      }
    },
  });
}

export function profileMcpRequesterScope(requester: WebchatMcpRequester) {
  return {
    sessionId: requester.sessionId,
    requesterSenderId: requester.requesterSenderId,
    agentAccountId: undefined,
    messageChannel: INTERNAL_MESSAGE_CHANNEL,
  };
}
