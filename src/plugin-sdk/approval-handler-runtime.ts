import { normalizeOptionalString } from "../../packages/normalization-core/src/string-coerce.js";
import { formatApprovalExplanationLines } from "../infra/approval-explanation-text.js";
import { normalizeApprovalRequest } from "../infra/approval-types.js";
import type { ApprovalRequestInput } from "../infra/approval-types.js";
import type {
  ExpiredApprovalView,
  ResolvedApprovalView,
} from "../infra/approval-view-model.types.js";
import type { ExecApprovalResolved } from "../infra/exec-approvals.js";
import {
  buildPluginApprovalExpiredMessage,
  buildPluginApprovalResolvedMessage,
  type PluginApprovalResolved,
} from "../infra/plugin-approvals.js";
import type { SystemAgentApprovalResolved } from "../infra/system-agent-approvals.js";
import {
  buildSystemAgentApprovalResolvedText,
  SYSTEM_AGENT_APPROVAL_EXPIRED_TEXT,
} from "./approval-terminal.js";
export {
  createChannelApprovalHandler,
  createChannelApprovalNativeRuntimeAdapter,
  createChannelApprovalNativeRuntimeAdapterAsync,
  createChannelApprovalHandlerFromCapability,
  createLazyChannelApprovalNativeRuntimeAdapter,
  CHANNEL_APPROVAL_NATIVE_RUNTIME_CONTEXT_CAPABILITY,
  type ApprovalActionView,
  type ApprovalMetadataView,
  type ApprovalViewModel,
  type ExecApprovalExpiredView,
  type ExecApprovalPendingView,
  type ExecApprovalResolvedView,
  type ChannelApprovalNativeFinalAction,
  type ChannelApprovalNativeAvailabilityAdapter,
  type ChannelApprovalNativeInteractionAdapter,
  type ChannelApprovalNativeObserveAdapter,
  type ChannelApprovalNativePresentationAdapter,
  type ChannelApprovalNativeRuntimeAdapter,
  type ChannelApprovalNativeRuntimeSpec,
  type ChannelApprovalNativeTransportAdapter,
  type ChannelApprovalHandler,
  type ChannelApprovalHandlerAdapter,
  type ChannelApprovalCapabilityHandlerContext,
  type ExpiredApprovalView,
  type PendingApprovalView,
  type PluginApprovalExpiredView,
  type PluginApprovalPendingView,
  type PluginApprovalResolvedView,
  type ResolvedApprovalView,
} from "../infra/approval-handler-runtime.js";
export type { ChannelApprovalKind } from "../infra/approval-handler-runtime-types.js";
export { resolveApprovalOverGateway } from "./approval-gateway-runtime.js";

type ApprovalRequest = ApprovalRequestInput;
type ApprovalResolved = ExecApprovalResolved | PluginApprovalResolved | SystemAgentApprovalResolved;

/** Builds channel-visible resolved approval text for every approval kind. */
export function buildChannelApprovalResolvedText(params: {
  request: ApprovalRequest;
  resolved: ApprovalResolved;
  view: ResolvedApprovalView;
}): string {
  const explanation = formatApprovalExplanationLines(params.view.explanation, false);
  if (params.view.approvalKind === "system-agent") {
    return [
      buildSystemAgentApprovalResolvedText({
        ...params.view,
        decision: params.resolved.decision,
      }),
      ...explanation,
    ].join("\n");
  }
  if (params.view.approvalKind === "plugin") {
    return [
      buildPluginApprovalResolvedMessage(params.resolved as PluginApprovalResolved),
      ...explanation,
    ].join("\n");
  }
  const resolvedByText = params.resolved.resolvedBy
    ? ` Resolved by ${params.resolved.resolvedBy}.`
    : "";
  return [
    `✅ Exec approval ${params.resolved.decision}.${resolvedByText} ID: ${params.request.id}`,
    ...explanation,
  ].join("\n");
}

/** Builds channel-visible expiration text for exec and plugin approvals. */
export function buildChannelApprovalExpiredText(params: {
  request: ApprovalRequest;
  view: ExpiredApprovalView;
}): string {
  const request = normalizeApprovalRequest(params.request);
  const explanation = formatApprovalExplanationLines(params.view.explanation, false);
  if (request.approvalKind === "system-agent") {
    return [SYSTEM_AGENT_APPROVAL_EXPIRED_TEXT, ...explanation].join("\n");
  }
  if (request.approvalKind === "plugin") {
    return [buildPluginApprovalExpiredMessage(request), ...explanation].join("\n");
  }
  return [`⏱️ Exec approval expired. ID: ${request.id}`, ...explanation].join("\n");
}

/** Resolves the account id prepared for approval routing with planned/context fallback order. */
export function resolvePreparedApprovalAccountId(params: {
  plannedAccountId?: string | null;
  contextAccountId?: string | null;
  fallbackAccountId: string;
}): string;
/** Resolve prepared approval account id when every source may be missing. */
export function resolvePreparedApprovalAccountId(params: {
  plannedAccountId?: string | null;
  contextAccountId?: string | null;
  fallbackAccountId?: string | null;
}): string | undefined;
export function resolvePreparedApprovalAccountId(params: {
  plannedAccountId?: string | null;
  contextAccountId?: string | null;
  fallbackAccountId?: string | null;
}): string | undefined {
  return (
    normalizeOptionalString(params.plannedAccountId) ??
    normalizeOptionalString(params.contextAccountId) ??
    normalizeOptionalString(params.fallbackAccountId)
  );
}
