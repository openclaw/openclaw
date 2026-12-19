import type { ApprovalRequestSessionDelivery } from "../infra/approval-request-account-binding.js";
import type {
  ChannelApprovalKind,
  ApprovalRequestInput as NativeApprovalRequest,
} from "../infra/approval-types.js";
import type { PluginApprovalRequest } from "../infra/plugin-approvals.js";
import type { NativeApprovalTarget } from "./approval-native-helpers.types.js";
import type { ChannelApprovalCapability } from "./channel-contract.js";
import type { OpenClawConfig } from "./config-contracts.js";

export type NativeApprovalDeliveryMode = "dm" | "channel" | "both";
export type NativeApprovalSurface = "origin" | "approver-dm";
export type ApprovalAdapterParams = {
  sessionDelivery?: ApprovalRequestSessionDelivery | null;
  cfg: OpenClawConfig;
  accountId?: string | null;
  senderId?: string | null;
};

export type DeliverySuppressionParams = {
  cfg: OpenClawConfig;
  approvalKind: ChannelApprovalKind;
  target: { channel: string; accountId?: string | null };
  request: { request: { turnSourceChannel?: string | null; turnSourceAccountId?: string | null } };
};

export type ApproverRestrictedNativeApprovalCommonParams = {
  channel: string;
  channelLabel: string;
  describeExecApprovalSetup?: ChannelApprovalCapability["describeExecApprovalSetup"];
  describePluginApprovalSetup?: ChannelApprovalCapability["describePluginApprovalSetup"];
  nativeRuntime?: ChannelApprovalCapability["nativeRuntime"];
  nativeRuntimeAsync?: ChannelApprovalCapability["nativeRuntimeAsync"];
};

export type ApproverRestrictedNativeApprovalFlatParams = {
  listAccountIds: (cfg: OpenClawConfig) => string[];
  hasApprovers: (params: ApprovalAdapterParams) => boolean;
  isExecAuthorizedSender: (params: ApprovalAdapterParams) => boolean;
  isPluginAuthorizedSender?: (
    params: ApprovalAdapterParams & { request?: PluginApprovalRequest },
  ) => boolean;
  isNativeDeliveryEnabled: (params: { cfg: OpenClawConfig; accountId?: string | null }) => boolean;
  resolveNativeDeliveryMode: (params: {
    cfg: OpenClawConfig;
    accountId?: string | null;
  }) => NativeApprovalDeliveryMode;
  requireMatchingTurnSourceChannel?: boolean;
  resolveSuppressionAccountId?: (params: DeliverySuppressionParams) => string | undefined;
  resolveOriginTarget?: (params: {
    cfg: OpenClawConfig;
    accountId?: string | null;
    approvalKind: ChannelApprovalKind;
    request: NativeApprovalRequest;
  }) => NativeApprovalTarget | null | Promise<NativeApprovalTarget | null>;
  resolveApproverDmTargets?: (params: {
    cfg: OpenClawConfig;
    accountId?: string | null;
    approvalKind: ChannelApprovalKind;
    request: NativeApprovalRequest;
  }) => NativeApprovalTarget[] | Promise<NativeApprovalTarget[]>;
  notifyOriginWhenDmOnly?: boolean;
};

export type ApproverRestrictedNativeApprovalAsyncParams = Omit<
  ApproverRestrictedNativeApprovalFlatParams,
  "isNativeDeliveryEnabled" | "isExecAuthorizedSender" | "isPluginAuthorizedSender"
> & {
  isExecAuthorizedSender: (params: ApprovalAdapterParams) => boolean | Promise<boolean>;
  isPluginAuthorizedSender?: (
    params: ApprovalAdapterParams & { request?: PluginApprovalRequest },
  ) => boolean | Promise<boolean>;
  isNativeDeliveryEnabled: (params: {
    cfg: OpenClawConfig;
    accountId?: string | null;
    approvalKind?: ChannelApprovalKind;
  }) => Promise<boolean>;
};
