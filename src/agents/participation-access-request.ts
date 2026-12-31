import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS,
  PLUGIN_APPROVAL_RESPONSE_GRACE_MS,
  truncatePluginApprovalDetail,
} from "../infra/plugin-approvals.js";
import { monotonicNow } from "../shared/monotonic-time.js";
import { registerActiveEmbeddedRunHumanInputWaitForRun } from "./embedded-agent-runner/run-state.js";
import type { ParticipationToolRefusal } from "./participation-ceiling.js";
import { getGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";
import { callGatewayTool } from "./tools/gateway.js";

type ParticipationAccessOutcome =
  | { status: "allowed"; forSession: boolean }
  | {
      status:
        | "denied"
        | "no_response"
        | "no_reviewer"
        | "pending"
        | "granted"
        | "cancelled"
        | "unavailable";
      approvalId?: string;
      message: string;
    };

function formatArguments(args: unknown): string | undefined {
  try {
    return JSON.stringify(args, null, 2);
  } catch {
    return undefined;
  }
}

export async function requestParticipationToolAccess(params: {
  refusal: ParticipationToolRefusal;
  toolCallId: string;
  args: unknown;
  signal?: AbortSignal;
}): Promise<ParticipationAccessOutcome | undefined> {
  const { refusal } = params;
  const caller = getGatewayToolCallerIdentity();
  const runId = caller?.operationalRunInstance?.runId;
  if (
    refusal.status !== "requestable" ||
    !runId ||
    caller.operatorAuthority?.participationCeiling?.sessionKey !== refusal.sessionKey
  ) {
    return undefined;
  }
  const tool = refusal.tool;
  const timeoutMs = DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS;
  const deadline = monotonicNow() + timeoutMs + PLUGIN_APPROVAL_RESPONSE_GRACE_MS;
  let pending = true;
  let answered = false;
  const releaseHumanWait = registerActiveEmbeddedRunHumanInputWaitForRun(
    runId,
    () => pending && params.signal?.aborted !== true && monotonicNow() < deadline,
  );
  const watchdogWait = caller.watchdogAttempt?.beginWait({
    kind: "approval",
    deadlineAtMs: Date.now() + timeoutMs + PLUGIN_APPROVAL_RESPONSE_GRACE_MS,
    isCurrent: () => {
      params.signal?.throwIfAborted();
      return true;
    },
  });
  try {
    const fullArguments = formatArguments(params.args);
    const result = await callGatewayTool<{
      id?: string;
      decision?: unknown;
      expiresAtMs?: number;
    }>(
      "plugin.approval.request",
      { timeoutMs: timeoutMs + PLUGIN_APPROVAL_RESPONSE_GRACE_MS },
      {
        title: `Allow participant access to ${tool}?`.slice(0, 80),
        description: `A session participant asked to run ${tool}.`,
        ...(fullArguments
          ? { detail: truncatePluginApprovalDetail(fullArguments), reviewEvidence: fullArguments }
          : {}),
        toolName: tool,
        toolCallId: params.toolCallId,
        timeoutMs,
        twoPhase: false,
      },
      { expectFinal: true, signal: params.signal },
    );
    const approvalId = result?.id;
    if (params.signal?.aborted) {
      return {
        status: "cancelled",
        message: `The run stopped while ${tool} was waiting for the session creator; it did not run.`,
      };
    }
    if (result?.decision === "allow-once" || result?.decision === "allow-always") {
      answered = true;
      return { status: "allowed", forSession: result.decision === "allow-always" };
    }
    if (result?.decision === "deny") {
      answered = true;
      return {
        status: "denied",
        ...(approvalId ? { approvalId } : {}),
        message: `The session creator denied this call to ${tool}; it did not run. Do not retry ${tool} for this request. Tell the participant it was denied.`,
      };
    }
    const expired = typeof result?.expiresAtMs !== "number" || Date.now() >= result.expiresAtMs;
    return expired
      ? {
          status: "no_response",
          ...(approvalId ? { approvalId } : {}),
          message: `Access to ${tool} was requested from the session creator, but there was no response, so the call did not run. Do not retry ${tool} now; tell the participant the request expired.`,
        }
      : {
          status: "no_reviewer",
          ...(approvalId ? { approvalId } : {}),
          message: `Access to ${tool} needs the session creator's approval, but they have no approval surface open, so the call did not run. Do not retry ${tool} now; tell the participant the session creator must be online to allow it.`,
        };
  } catch (error) {
    if (params.signal?.aborted) {
      return {
        status: "cancelled",
        message: `The run stopped while ${tool} was waiting for the session creator; it did not run.`,
      };
    }
    const details = isRecord(error) && isRecord(error.details) ? error.details : undefined;
    if (details?.reason === "PARTICIPANT_ACCESS_GRANTED") {
      return {
        status: "granted",
        message: `The session creator allowed ${tool} for this session. It applies from the participant's next message, so this call did not run. Do not retry ${tool} in this turn; tell the participant to send their request again.`,
      };
    }
    if (details?.reason === "PARTICIPANT_ACCESS_PENDING") {
      const approvalId = typeof details.approvalId === "string" ? details.approvalId : undefined;
      return {
        status: "pending",
        ...(approvalId ? { approvalId } : {}),
        message: `An earlier call already asked the session creator for access to ${tool}, and that request is still waiting. This call did not run and was not added to that request. The creator's answer releases only that earlier call; it grants no access and never runs this one. Do not retry ${tool} now.`,
      };
    }
    return {
      status: "unavailable",
      message: `${tool} is outside this participant's access to the session, and the access request to the session creator failed, so the call did not run. Do not retry ${tool}.`,
    };
  } finally {
    pending = false;
    watchdogWait?.close();
    releaseHumanWait?.(answered);
  }
}
