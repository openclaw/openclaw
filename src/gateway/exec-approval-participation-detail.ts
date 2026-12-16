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

export function withParticipantSessionGrant(
  request: unknown,
  record: Pick<ExecApprovalRecord<unknown>, "participantSessionGrant">,
): unknown {
  const grant = record.participantSessionGrant;
  return grant && isRecord(request)
    ? { ...request, scope: { kind: "participant-session-grant", ...grant } }
    : request;
}

export function supportsApprovalReviewEvidence(caps: string[] | undefined): boolean {
  return hasGatewayClientCap(caps, GATEWAY_CLIENT_CAPS.APPROVAL_REVIEW_EVIDENCE);
}

export function withoutParticipationExtensions<T>(value: T, pending: boolean): T {
  if (!isRecord(value)) {
    return value;
  }
  const sessionGrant = isRecord(value.scope) && value.scope.kind === "participant-session-grant";
  if (!sessionGrant && !("hasReviewEvidence" in value)) {
    return value;
  }
  const released = { ...value };
  Reflect.deleteProperty(released, "hasReviewEvidence");
  if (sessionGrant) {
    Reflect.deleteProperty(released, "scope");
    if (pending && Array.isArray(value.allowedDecisions)) {
      Reflect.set(
        released,
        "allowedDecisions",
        value.allowedDecisions.filter((decision) => decision !== "allow-always"),
      );
    }
  }
  return released;
}

export function approvalSnapshotForReleasedClient<T extends ApprovalSnapshot>(approval: T): T {
  const presentation = withoutParticipationExtensions(
    approval.presentation,
    approval.status === "pending",
  );
  return presentation === approval.presentation ? approval : { ...approval, presentation };
}

export function approvalEventForReleasedClient(event: string, payload: unknown): unknown {
  if (
    (event === "plugin.approval.requested" || event === "plugin.approval.resolved") &&
    isRecord(payload)
  ) {
    const request = withoutParticipationExtensions(
      payload.request,
      event === "plugin.approval.requested",
    );
    return request === payload.request ? undefined : { ...payload, request };
  }
  if (event === "session.approval" && isRecord(payload) && isRecord(payload.approval)) {
    const presentation = withoutParticipationExtensions(
      payload.approval.presentation,
      payload.approval.status === "pending",
    );
    return presentation === payload.approval.presentation
      ? undefined
      : { ...payload, approval: { ...payload.approval, presentation } };
  }
  return undefined;
}
