import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { ApprovalSnapshot } from "../../../packages/gateway-protocol/src/schema/approvals.js";
import { hasCompleteLoginApprovalWarning } from "../../../src/infra/exec-approvals-core.ts";
import { GatewayRequestError } from "../api/gateway-connect-errors.ts";
import { t } from "../i18n/index.ts";
import { formatUiError } from "../lib/format-error.ts";
import {
  ApprovalChangedError,
  parseApprovalRequested,
  requiresLoginReview,
  type ExecApprovalDecision,
  type ExecApprovalPromptState,
  type ExecApprovalRequest,
  type ExecApprovalRequestPayload,
} from "./exec-approval.ts";
import { beginControlUiInteraction, classifyControlUiErrorOutcome } from "./interaction-timing.ts";

const APPROVAL_ALREADY_RESOLVED = "APPROVAL_ALREADY_RESOLVED";
const APPROVAL_NOT_FOUND = "APPROVAL_NOT_FOUND";

function isStaleApprovalResolutionError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  const record = isRecord(err) ? err : null;
  const reason = isRecord(record?.details)
    ? normalizeOptionalString(record.details.reason)
    : undefined;
  return (
    reason === APPROVAL_ALREADY_RESOLVED ||
    reason === APPROVAL_NOT_FOUND ||
    normalizeOptionalString(record?.gatewayCode) === APPROVAL_NOT_FOUND ||
    /unknown or expired approval id/i.test(err.message)
  );
}

export const APPROVAL_OUTCOME_LABELS = {
  allowed: "approvalHistory.statuses.allowed",
  denied: "approvalHistory.statuses.denied",
  expired: "approvalHistory.statuses.expired",
  cancelled: "approvalHistory.statuses.cancelled",
  gone: "execApproval.gone",
} satisfies Record<Exclude<ApprovalSnapshot["status"], "pending"> | "gone", string>;

export type ApprovalOutcome = {
  status: keyof typeof APPROVAL_OUTCOME_LABELS | "pending";
  decision?: unknown;
};

function isApprovalStatus(status: unknown): status is ApprovalSnapshot["status"] {
  return (
    status === "pending" ||
    (typeof status === "string" &&
      status !== "gone" &&
      Object.hasOwn(APPROVAL_OUTCOME_LABELS, status))
  );
}

function readRecordedApproval(result: unknown, id: string) {
  const approval = isRecord(result) && isRecord(result.approval) ? result.approval : undefined;
  const status = approval?.status;
  if (approval?.id !== id || !isApprovalStatus(status)) {
    throw new Error("The Gateway returned an invalid approval record");
  }
  return { status, decision: approval.decision };
}

export function describeUnsavedDecision(error?: unknown): string {
  return error instanceof GatewayRequestError && error.gatewayCode !== "UNAVAILABLE"
    ? formatUiError(error)
    : t("execApproval.decisionNotSaved");
}

export async function readApprovalOutcome(
  client: NonNullable<ExecApprovalPromptState["client"]>,
  id: string,
  timeoutMs: number,
): Promise<ApprovalOutcome> {
  try {
    const result = await client.request("approval.get", { id }, { timeoutMs });
    return readRecordedApproval(result, id);
  } catch (error) {
    if (isStaleApprovalResolutionError(error)) {
      return { status: "gone" };
    }
    throw error;
  }
}

export function missingLoginTarget(
  kind: string,
  request: Pick<ExecApprovalRequestPayload, "host" | "nodeId" | "warningText" | "cwd">,
) {
  return (
    requiresLoginReview(kind, request.warningText) &&
    (!hasCompleteLoginApprovalWarning(request.warningText) ||
      !request.cwd?.trim() ||
      request.cwd.includes("…[truncated]") ||
      request.cwd === "[exec approval command exceeds display size limit; full text suppressed]" ||
      (request.host !== "gateway" && !(request.host === "node" && request.nodeId?.trim())))
  );
}

export function reviewedLoginOperation(
  kind: string,
  decision: string,
  warningText: string | null | undefined,
) {
  return decision !== "deny" && kind === "exec" && hasCompleteLoginApprovalWarning(warningText)
    ? { reviewedOperation: "dynamic-login" as const }
    : {};
}

export async function loadSystemAgentApprovalEvidence(
  client: NonNullable<ExecApprovalPromptState["client"]>,
  id: string,
  proposalHash: string,
): Promise<string | null> {
  const pending = await client.request("openclaw.approval.list", {});
  if (!Array.isArray(pending)) {
    return null;
  }
  for (const value of pending) {
    if (
      !isRecord(value) ||
      (value.approvalKind !== undefined && value.approvalKind !== "system-agent")
    ) {
      continue;
    }
    const approval = parseApprovalRequested("system-agent", value);
    if (approval?.id === id && approval.proposalHash === proposalHash) {
      return approval.pluginDescription ?? null;
    }
  }
  return null;
}

function loginOffer(approval: ExecApprovalRequest) {
  const { request } = approval;
  return JSON.stringify([
    approval.kind,
    approval.id,
    approval.createdAtMs,
    approval.expiresAtMs,
    request.warningText,
    request.command,
    request.host,
    request.nodeId,
    request.agentId,
    request.cwd,
    request.envKeys ?? [],
    request.scope && stableStringify(request.scope),
  ]);
}

export async function resolveApprovalRequest(
  client: NonNullable<ExecApprovalPromptState["client"]>,
  approval: ExecApprovalRequest,
  decision: ExecApprovalDecision,
  presented?: ExecApprovalRequest,
): Promise<ApprovalOutcome | null> {
  const review = reviewedLoginOperation(approval.kind, decision, approval.request.warningText);
  if (
    (review.reviewedOperation ||
      (presented &&
        reviewedLoginOperation(presented.kind, decision, presented.request.warningText)
          .reviewedOperation)) &&
    (!presented ||
      missingLoginTarget(approval.kind, approval.request) ||
      approval.expiresAtMs <= Date.now() ||
      loginOffer(presented) !== loginOffer(approval))
  ) {
    throw new ApprovalChangedError("The approval changed. Review the current request.");
  }
  const approvalTiming = beginControlUiInteraction("approval_resolve");
  try {
    const result = await client.request("approval.resolve", {
      id: approval.id,
      kind: approval.kind,
      decision,
      ...review,
    });
    const recorded = readRecordedApproval(result, approval.id);
    if (recorded.status === "pending") {
      throw new Error("The Gateway returned an invalid approval record");
    }
    approvalTiming?.finish("ok");
    return recorded.decision === decision ? null : recorded;
  } catch (err) {
    const outcome = classifyControlUiErrorOutcome(err);
    if (outcome) {
      approvalTiming?.finish(outcome);
    } else {
      approvalTiming?.cancel();
    }
    throw err;
  }
}
