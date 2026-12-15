import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  GATEWAY_CLIENT_CAPS,
  hasGatewayClientCap,
} from "../../packages/gateway-protocol/src/client-info.js";
import type { ApprovalSnapshot } from "../../packages/gateway-protocol/src/index.js";
import { prepareExecApprovalPresentation } from "../infra/approval-presentation.js";
import type { ExecApprovalRecord } from "./exec-approval-manager.types.js";

export const PARTICIPATION_APPROVAL_DETAIL_REDACTED =
  "Only the session creator can see the arguments of this call.";

export function revealParticipationApprovalDetail<T extends ApprovalSnapshot>(
  approval: T,
  record:
    | Pick<ExecApprovalRecord<unknown>, "participation" | "request" | "pluginReviewEvidence">
    | null
    | undefined,
  includeReviewEvidence: boolean,
): T {
  if (approval.presentation.kind !== "plugin" || !record?.participation?.creatorOnly) {
    return approval;
  }
  const live = prepareExecApprovalPresentation(
    "plugin",
    record.request,
    approval.presentation.allowedDecisions,
  );
  const detail = live.kind === "plugin" ? live.detail : undefined;
  const hasReviewEvidence = includeReviewEvidence && record.pluginReviewEvidence !== undefined;
  return detail || hasReviewEvidence
    ? {
        ...approval,
        presentation: {
          ...approval.presentation,
          ...(detail ? { detail } : {}),
          ...(hasReviewEvidence ? { hasReviewEvidence } : {}),
        },
      }
    : approval;
}

export function supportsApprovalReviewEvidence(caps: string[] | undefined): boolean {
  return hasGatewayClientCap(caps, GATEWAY_CLIENT_CAPS.APPROVAL_REVIEW_EVIDENCE);
}

export function requestWithoutReviewEvidence<T>(request: T): T {
  if (!isRecord(request) || !("hasReviewEvidence" in request)) {
    return request;
  }
  const released = { ...request };
  Reflect.deleteProperty(released, "hasReviewEvidence");
  return released;
}

export function approvalEventWithoutReviewEvidence(event: string, payload: unknown): unknown {
  if (event === "plugin.approval.requested" && isRecord(payload)) {
    const request = requestWithoutReviewEvidence(payload.request);
    return request === payload.request ? undefined : { ...payload, request };
  }
  if (
    event === "session.approval" &&
    isRecord(payload) &&
    isRecord(payload.approval) &&
    isRecord(payload.approval.presentation) &&
    "hasReviewEvidence" in payload.approval.presentation
  ) {
    const { hasReviewEvidence: _hasReviewEvidence, ...presentation } =
      payload.approval.presentation;
    return { ...payload, approval: { ...payload.approval, presentation } };
  }
  return undefined;
}
