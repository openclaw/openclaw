import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { GATEWAY_CLIENT_CAPS } from "../../packages/gateway-protocol/src/client-info.js";
import type {
  ApprovalKind,
  ApprovalPresentation,
} from "../../packages/gateway-protocol/src/schema/approvals.js";
import { buildApprovalExplanation } from "../infra/approval-explanation.js";

export function supportsApprovalExplanations(caps?: readonly string[]): boolean {
  return caps?.includes(GATEWAY_CLIENT_CAPS.APPROVAL_EXPLANATIONS) === true;
}

export function approvalForClient<T extends { presentation: ApprovalPresentation }>(
  approval: T,
  caps?: readonly string[],
): T {
  if (supportsApprovalExplanations(caps) || !approval.presentation.explanation) {
    return approval;
  }
  const { explanation: _explanation, ...presentation } = approval.presentation;
  return { ...approval, presentation };
}

export function approvalRequestForClient<T extends object>(
  request: T & {
    agentPurpose?: unknown;
    approvalOrigin?: unknown;
    approvalActionClass?: unknown;
    explanation?: unknown;
  },
  kind: ApprovalKind,
  caps?: readonly string[],
) {
  const {
    agentPurpose: _purpose,
    approvalOrigin: _origin,
    approvalActionClass: _class,
    explanation: _explanation,
    ...legacy
  } = request;
  return supportsApprovalExplanations(caps)
    ? { ...legacy, explanation: buildApprovalExplanation(kind, request) }
    : legacy;
}

export function isApprovalPresentationEvent(event: string): boolean {
  return (
    event === "session.approval" ||
    /^(exec|plugin|openclaw)\.approval\.(requested|resolved)$/.test(event)
  );
}

export function approvalEventForClient(
  event: string,
  payload: unknown,
  caps?: readonly string[],
): unknown {
  if (!isRecord(payload)) {
    return payload;
  }
  if (event === "session.approval") {
    if (
      supportsApprovalExplanations(caps) ||
      !isRecord(payload.approval) ||
      !isRecord(payload.approval.presentation) ||
      !payload.approval.presentation.explanation
    ) {
      return payload;
    }
    const { explanation: _explanation, ...presentation } = payload.approval.presentation;
    return { ...payload, approval: { ...payload.approval, presentation } };
  }
  if (!isRecord(payload.request)) {
    return payload;
  }
  const kind = event.startsWith("exec.")
    ? "exec"
    : event.startsWith("plugin.")
      ? "plugin"
      : "system-agent";
  return { ...payload, request: approvalRequestForClient(payload.request, kind, caps) };
}
