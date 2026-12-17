import type { ExecApprovalForwardingMode } from "../config/types.approvals.js";
import type { ApprovalRequestSessionDelivery } from "../infra/approval-request-account-binding.js";
import type { ChannelApprovalKind } from "../infra/approval-types.js";
import type { ExecApprovalSessionTarget } from "../infra/exec-approval-session-target.js";
import type { ExecApprovalRequest } from "../infra/exec-approvals.js";
import type { PluginApprovalRequest } from "../infra/plugin-approvals.js";
import type { SystemAgentApprovalRequest } from "../infra/system-agent-approvals.js";
import type { ChannelApprovalCapability } from "./channel-contract.js";
import type { OpenClawConfig } from "./config-contracts.js";

export type ApprovalRequest =
  | ExecApprovalRequest
  | PluginApprovalRequest
  | SystemAgentApprovalRequest;
export type DeliverySuppressionInput = Parameters<
  NonNullable<
    NonNullable<ChannelApprovalCapability["delivery"]>["shouldSuppressForwardingFallback"]
  >
>[0];
export type NativeApprovalForwardTarget = DeliverySuppressionInput["target"];
export type LocalNativeExecApprovalConfig = {
  enabled?: boolean | "auto";
  mode?: string | null;
  agentFilter?: string[];
  sessionFilter?: string[];
};
export type ChannelApprovalForwardTarget = DeliverySuppressionInput["target"];

export type ApprovalResolverParams = {
  sessionDelivery?: ApprovalRequestSessionDelivery | null;
  cfg: OpenClawConfig;
  accountId?: string | null;
  approvalKind?: ChannelApprovalKind;
  request: ApprovalRequest;
};

export type ChannelApprovalForwardingEligibilityParams = {
  sessionDelivery?: ApprovalRequestSessionDelivery | null;
  cfg: OpenClawConfig;
  accountId?: string | null;
  approvalKind: ChannelApprovalKind;
  request: ApprovalRequest;
};

export type ChannelApprovalPotentialRouteParams = {
  cfg: OpenClawConfig;
  accountId?: string | null;
  approvalKind: ChannelApprovalKind;
  nativeSessionOnly?: boolean;
};

export type ChannelApprovalExplicitTargetEligibilityParams =
  ChannelApprovalForwardingEligibilityParams & {
    target: ChannelApprovalForwardTarget;
  };

export type NativeApprovalTargetNormalizer<TTarget> = (
  target: TTarget,
  request: ApprovalRequest,
) => TTarget | null | undefined;

export type NativeApprovalForwardingFallbackSuppressorParams<TTarget extends NativeApprovalTarget> =
  {
    channel: string;
    normalizeForwardTarget: (target: NativeApprovalForwardTarget) => TTarget | null;
    resolveAccountId?: (params: {
      forwardingTarget: TTarget;
      target: NativeApprovalForwardTarget;
      request: ApprovalRequest;
    }) => string | null | undefined;
    resolveApprovalKind?: (params: {
      approvalKind?: ChannelApprovalKind;
      request: ApprovalRequest;
    }) => ChannelApprovalKind;
    isSessionRouteEligible: (params: ChannelApprovalForwardingEligibilityParams) => boolean;
    isExplicitTargetEligible?: (params: ChannelApprovalExplicitTargetEligibilityParams) => boolean;
    resolveForwardingTargetForMatch?: (params: {
      forwardingTarget: TTarget;
      accountId?: string | null;
      target: NativeApprovalForwardTarget;
      approvalKind: ChannelApprovalKind;
      request: ApprovalRequest;
    }) => TTarget | null;
    resolveOriginTarget: (params: ChannelApprovalForwardingEligibilityParams) => TTarget | null;
    resolveApproverDmTargets: (
      params: ChannelApprovalForwardingEligibilityParams,
    ) => readonly TTarget[];
    targetsMatch?: (left: TTarget, right: TTarget) => boolean;
  };

export type NativeApprovalForwardingFallbackSuppressorAsyncParams<
  TTarget extends NativeApprovalTarget,
> = Omit<
  NativeApprovalForwardingFallbackSuppressorParams<TTarget>,
  | "isSessionRouteEligible"
  | "isExplicitTargetEligible"
  | "resolveOriginTarget"
  | "resolveApproverDmTargets"
> & {
  isSessionRouteEligible: (
    params: ChannelApprovalForwardingEligibilityParams,
  ) => boolean | Promise<boolean>;
  isExplicitTargetEligible?: (
    params: ChannelApprovalExplicitTargetEligibilityParams,
  ) => boolean | Promise<boolean>;
  resolveOriginTarget: (
    params: ChannelApprovalForwardingEligibilityParams,
  ) => TTarget | null | Promise<TTarget | null>;
  resolveApproverDmTargets: (
    params: ChannelApprovalForwardingEligibilityParams,
  ) => readonly TTarget[] | Promise<readonly TTarget[]>;
};

export type NativeApprovalChannelRouteGateParams<TTarget extends NativeApprovalTarget> = {
  channel: string;
  defaultForwardingMode: ExecApprovalForwardingMode;
  isTransportEnabled: (params: { cfg: OpenClawConfig; accountId?: string | null }) => boolean;
  listAccountIds: (cfg: OpenClawConfig) => readonly string[];
  resolveDefaultAccountId: (cfg: OpenClawConfig) => string;
  normalizeForwardTarget: (target: NativeApprovalForwardTarget) => TTarget | null;
  resolveTurnSourceTarget: (request: ApprovalRequest) => TTarget | null;
  targetsMatch?: (left: TTarget, right: TTarget) => boolean;
};

export type NativeApprovalChannelRouteGates = {
  canApprovalPotentiallyRouteToChannel: (params: ChannelApprovalPotentialRouteParams) => boolean;
  canAnyApprovalPotentiallyRouteToChannel: (params: {
    cfg: OpenClawConfig;
    accountId?: string | null;
    nativeSessionOnly?: boolean;
  }) => boolean;
  isNativeApprovalHandlerConfigured: (params: {
    cfg: OpenClawConfig;
    accountId?: string | null;
  }) => boolean;
  isSessionApprovalEligible: (params: ChannelApprovalForwardingEligibilityParams) => boolean;
  isExplicitTargetEligible: (params: ChannelApprovalExplicitTargetEligibilityParams) => boolean;
  shouldHandleApprovalRequest: (params: ApprovalResolverParams) => boolean;
};

export type BaseOriginResolverParams<TTarget> = {
  channel: string;
  shouldHandleRequest?: (params: ApprovalResolverParams) => boolean;
  resolveTurnSourceTarget: (request: ApprovalRequest) => TTarget | null;
  resolveSessionTarget: (
    sessionTarget: ExecApprovalSessionTarget,
    request: ApprovalRequest,
  ) => TTarget | null;
  normalizeTarget?: NativeApprovalTargetNormalizer<TTarget>;
  normalizeTargetForMatch?: NativeApprovalTargetNormalizer<TTarget>;
  resolveFallbackTarget?: (request: ApprovalRequest) => TTarget | null;
};

export type NativeOriginResolverParams<TTarget extends NativeApprovalTarget> =
  BaseOriginResolverParams<TTarget> & {
    targetsMatch?: (a: TTarget, b: TTarget) => boolean;
  };

export type CustomOriginResolverParams<TTarget> = BaseOriginResolverParams<TTarget> & {
  targetsMatch: (a: TTarget, b: TTarget) => boolean;
};

export type NativeApprovalTarget = {
  to: string;
  accountId?: string | null;
  threadId?: string | number | null;
};
