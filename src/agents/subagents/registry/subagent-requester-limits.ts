import {
  captureSessionEventTargetForHost,
  readSessionEventTargetRequesterSteerEligible,
  readSessionEventTargetTurnSender,
} from "../../../auto-reply/reply/session-event-target.js";
import { captureSourcePolicy } from "../../../sessions/source-policy.js";
import type { AdmittedRunOperatorAuthority } from "../../admitted-run-context.js";
import { getGatewayToolCallerIdentity } from "../../tools/gateway-caller-context.js";

/** The tool limits of the run that gives a subagent its task. */
export async function captureRequesterLimits(
  agentId: string | undefined,
  sessionKey: string,
  operatorAuthority: AdmittedRunOperatorAuthority | undefined,
) {
  if (!agentId) {
    return undefined;
  }
  const caller = getGatewayToolCallerIdentity();
  const target = await captureSessionEventTargetForHost(agentId, sessionKey, {
    operatorAuthority,
    retainRequesterOwner: true,
  });
  return {
    ...captureSourcePolicy(target, readSessionEventTargetTurnSender(target)),
    requesterMayJoin: readSessionEventTargetRequesterSteerEligible(target),
    runtimePolicySessionKey:
      caller?.sessionKey === sessionKey ? caller.runtimePolicySessionKey : undefined,
  };
}
