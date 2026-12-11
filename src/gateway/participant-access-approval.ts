import { randomUUID } from "node:crypto";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { ErrorCodes, errorShape } from "../../packages/gateway-protocol/src/index.js";
import { captureActiveEmbeddedRunParticipation } from "../agents/embedded-agent-runner/run-state.js";
import { resolveParticipationToolRefusal } from "../agents/participation-ceiling.js";
import {
  sanitizeExecApprovalDisplayText,
  sanitizeExecApprovalWarningText,
} from "../infra/exec-approval-text-sanitize.js";
import {
  PLUGIN_APPROVAL_DESCRIPTION_MAX_LENGTH,
  PLUGIN_APPROVAL_TITLE_MAX_LENGTH,
  truncatePluginApprovalDetail,
  type PluginApprovalRequestPayload,
} from "../infra/plugin-approvals.js";
import type { AgentRuntimeIdentity } from "./agent-runtime-identity-token.js";
import type { ExecApprovalManager } from "./exec-approval-manager.js";
import { prepareExecApprovalParticipation } from "./exec-approval-participation.js";
import {
  captureApprovalWorkerOwner,
  registerPendingApprovalRecord,
} from "./server-methods/approval-registration.js";
import { captureApprovalAuditBinding } from "./server-methods/approval-request-authority.js";
import { handlePendingApprovalRequestWithDelivery } from "./server-methods/approval-request-delivery.js";
import { bindApprovalRequesterMetadata } from "./server-methods/approval-shared.js";
import type { GatewayClient, GatewayRequestContext, RespondFn } from "./server-methods/types.js";

/** Live access requests by session incarnation, participant and tool; one is pending at a time. */
const pendingAccessRequestsByManager = new WeakMap<object, Map<string, string>>();

/**
 * A participant's held tool call asks the session creator for access. The host derives the
 * participant, tool status and reviewer from the live run; wire text never selects them.
 * Returns false when the requester is not a participating run.
 */
export async function requestParticipantToolAccess(params: {
  manager: ExecApprovalManager<PluginApprovalRequestPayload>;
  runtime: AgentRuntimeIdentity;
  toolName: unknown;
  toolCallId?: string | null;
  detail?: string | null;
  timeoutMs: number;
  client: GatewayClient | null;
  context: GatewayRequestContext;
  respond: RespondFn;
}): Promise<boolean> {
  const { manager, runtime, context, respond } = params;
  const captured = captureActiveEmbeddedRunParticipation(runtime);
  if (!captured) {
    return false;
  }
  const reject = (message: string, details?: Record<string, unknown>) =>
    respond(
      false,
      undefined,
      errorShape(ErrorCodes.INVALID_REQUEST, message, details ? { details } : undefined),
    );
  const tool = normalizeOptionalString(params.toolName);
  if (!tool || resolveParticipationToolRefusal(captured.ceiling, tool).status !== "requestable") {
    reject("The session creator cannot grant this tool to a participant.");
    return true;
  }
  const workerOwner = captureApprovalWorkerOwner(runtime);
  const bindAudit = captureApprovalAuditBinding(runtime);
  let participation: Awaited<ReturnType<typeof prepareExecApprovalParticipation>>;
  try {
    participation = await prepareExecApprovalParticipation(runtime, context.getRuntimeConfig(), {
      creatorOnly: true,
    });
  } catch {
    participation = undefined;
  }
  if (!participation?.creatorProfileId) {
    reject("This session's creator is unavailable to review participant access.");
    return true;
  }
  const key = JSON.stringify([
    participation.sessionKey,
    captured.ceiling.source?.sessionId ?? captured.sessionId,
    participation.participantProfileId,
    tool,
  ]);
  const pendingAccessRequests = pendingAccessRequestsByManager.get(manager) ?? new Map();
  pendingAccessRequestsByManager.set(manager, pendingAccessRequests);
  const pendingId = pendingAccessRequests.get(key);
  if (pendingId) {
    reject(`Access to ${tool} is already waiting for the session creator.`, {
      reason: "PARTICIPANT_ACCESS_PENDING",
      approvalId: pendingId,
    });
    return true;
  }
  const participant = participation.participantLabel || participation.participantProfileId;
  const request: PluginApprovalRequestPayload = {
    pluginId: null,
    title: truncateUtf16Safe(
      sanitizeExecApprovalDisplayText(`Allow ${participant} to use ${tool}?`),
      PLUGIN_APPROVAL_TITLE_MAX_LENGTH,
    ),
    description: truncateUtf16Safe(
      sanitizeExecApprovalWarningText(
        `${participant} is a participant in this session. Their turn called ${tool}, which is outside their access. Allow this one call with these arguments, or deny it.`,
      ),
      PLUGIN_APPROVAL_DESCRIPTION_MAX_LENGTH,
    ),
    detail: params.detail
      ? truncatePluginApprovalDetail(sanitizeExecApprovalWarningText(params.detail))
      : null,
    severity: "warning",
    scope: null,
    toolName: sanitizeExecApprovalDisplayText(tool),
    toolCallId: params.toolCallId ?? null,
    allowedDecisions: ["allow-once", "deny"],
    agentId: runtime.agentId,
    sessionKey: participation.sessionKey,
    runId: runtime.operationalRunInstance.runId,
    turnSourceChannel: null,
    turnSourceTo: null,
    turnSourceAccountId: null,
    turnSourceThreadId: null,
  };
  const record = manager.create(request, params.timeoutMs, `plugin:${randomUUID()}`);
  record.participation = participation;
  record.agentRuntimeDelegatedAuthority = runtime.delegatedAuthority;
  bindAudit?.(record, {
    kind: "plugin",
    pluginId: null,
    toolName: request.toolName,
    toolCallId: request.toolCallId,
  });
  bindApprovalRequesterMetadata({ record, client: params.client });
  pendingAccessRequests.set(key, record.id);
  const release = () => {
    if (pendingAccessRequests.get(key) === record.id) {
      pendingAccessRequests.delete(key);
    }
  };
  const registration = await registerPendingApprovalRecord({
    manager,
    record,
    timeoutMs: params.timeoutMs,
    respond,
    context,
    workerOwner,
  });
  if (!registration) {
    release();
    return true;
  }
  void registration.decision.then(release, release);
  if (context.chatRunState.hasAbortMarker(runtime.operationalRunInstance.runId)) {
    await manager.forceDenyDetailed(
      record.id,
      "run-aborted",
      { kind: "system", id: null },
      "cancelled",
    );
    reject("The run was stopped before the session creator answered.");
    return true;
  }
  await handlePendingApprovalRequestWithDelivery({
    approvalKind: "plugin",
    manager,
    record,
    respond,
    context,
    clientConnId: params.client?.connId,
    twoPhase: false,
    deliverToApprovalClientsOnly: true,
    getIosPushDelivery: () => undefined,
    source: "rpc",
  });
  return true;
}
