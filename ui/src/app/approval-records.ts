import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { ApprovalSnapshot } from "../../../packages/gateway-protocol/src/schema/approvals.js";
import { GatewayRequestError } from "../api/gateway-connect-errors.ts";
import { t } from "../i18n/index.ts";
import { formatUiError } from "../lib/format-error.ts";
import type {
  ExecApprovalDecision,
  ExecApprovalPromptState,
  ExecApprovalRequest,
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

export async function resolveApprovalRequest(
  client: NonNullable<ExecApprovalPromptState["client"]>,
  approval: ExecApprovalRequest,
  decision: ExecApprovalDecision,
): Promise<ApprovalOutcome | null> {
  const approvalTiming = beginControlUiInteraction("approval_resolve");
  try {
    const result = await client.request("approval.resolve", {
      id: approval.id,
      kind: approval.kind,
      decision,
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
