import { normalizeOptionalString } from "../../packages/normalization-core/src/string-coerce.js";
import type { ChannelApprovalKind } from "../infra/approval-types.js";
import { resolveApprovalApprovers } from "./approval-approvers.js";
import type { OpenClawConfig } from "./config-contracts.js";

type ApproverInput = string | number;
type ApprovalApproverInputs = {
  explicit?: readonly ApproverInput[] | null;
  allowFrom?: readonly ApproverInput[] | null;
  extraAllowFrom?: readonly ApproverInput[] | null;
  defaultTo?: string | null;
};
type ApprovalContext = {
  cfg: OpenClawConfig;
  accountId?: string | null;
};
type ApprovalActorContext = ApprovalContext & {
  senderId?: string | null;
};
type ChannelApprovalAuth = {
  resolveApprovers: (context: ApprovalContext) => string[];
  isAuthorizedSender: (context: ApprovalActorContext) => boolean;
  approvalAuth: ReturnType<typeof createResolvedApproverActionAuthAdapter>;
};
type ApprovalAuthorizationResult = {
  authorized: boolean;
  reason?: string;
};
const IMPLICIT_SAME_CHAT_APPROVAL_AUTHORIZATION = Symbol(
  "openclaw.implicitSameChatApprovalAuthorization",
);

export function markImplicitSameChatApprovalAuthorization(
  result: ApprovalAuthorizationResult,
): ApprovalAuthorizationResult {
  Object.defineProperty(result, IMPLICIT_SAME_CHAT_APPROVAL_AUTHORIZATION, {
    value: true,
    enumerable: false,
  });
  return result;
}

export function isImplicitSameChatApprovalAuthorization(
  result: ApprovalAuthorizationResult | null | undefined,
): boolean {
  return Boolean(
    result &&
    (
      result as ApprovalAuthorizationResult & {
        [IMPLICIT_SAME_CHAT_APPROVAL_AUTHORIZATION]?: true;
      }
    )[IMPLICIT_SAME_CHAT_APPROVAL_AUTHORIZATION],
  );
}

function authorizeResolvedApprover(
  approvers: string[],
  senderId: string | undefined,
  approvalKind: ChannelApprovalKind,
  channelLabel: string,
) {
  if (approvers.length === 0) {
    return markImplicitSameChatApprovalAuthorization({ authorized: true });
  }
  if (senderId && approvers.includes(senderId)) {
    return { authorized: true } as const;
  }
  return {
    authorized: false,
    reason: `❌ You are not authorized to approve ${approvalKind} requests on ${channelLabel}.`,
  } as const;
}

export function createResolvedApproverActionAuthAdapter(params: {
  channelLabel: string;
  resolveApprovers: (params: { cfg: OpenClawConfig; accountId?: string | null }) => string[];
  normalizeSenderId?: (value: string) => string | undefined;
}) {
  const normalizeSenderId = params.normalizeSenderId ?? normalizeOptionalString;

  return {
    authorizeActorAction({
      cfg,
      accountId,
      senderId,
      approvalKind,
    }: {
      cfg: OpenClawConfig;
      accountId?: string | null;
      senderId?: string | null;
      action: "approve";
      approvalKind: ChannelApprovalKind;
    }) {
      const approvers = params.resolveApprovers({ cfg, accountId });
      const normalizedSenderId =
        approvers.length > 0 && senderId ? normalizeSenderId(senderId) : undefined;
      return authorizeResolvedApprover(
        approvers,
        normalizedSenderId,
        approvalKind,
        params.channelLabel,
      );
    },
  };
}

export function createChannelApprovalAuth(params: {
  channelLabel: string;
  resolveInputs: (params: ApprovalContext) => ApprovalApproverInputs;
  normalizeApprover: (value: ApproverInput) => string | undefined;
  normalizeDefaultTo?: (value: string) => string | undefined;
  normalizeSenderId?: (value: string) => string | undefined;
  isWildcardAuthorized?: (params: {
    purpose: "sender" | "action";
    senderId?: string;
    inputs: ApprovalApproverInputs;
    approvers: readonly string[];
  }) => boolean;
}): ChannelApprovalAuth {
  const normalizeSenderId =
    params.normalizeSenderId ?? ((value: string) => params.normalizeApprover(value));
  const resolveInputApprovers = (inputs: ApprovalApproverInputs) =>
    resolveApprovalApprovers({
      ...inputs,
      normalizeApprover: params.normalizeApprover,
      normalizeDefaultTo: params.normalizeDefaultTo,
    });
  const resolveApprovers = (context: ApprovalContext): string[] =>
    resolveInputApprovers(params.resolveInputs(context));
  const isAuthorizedSender = (context: ApprovalActorContext): boolean => {
    const inputs = params.resolveInputs(context);
    const approvers = resolveInputApprovers(inputs);
    const senderId = context.senderId ? normalizeSenderId(context.senderId) : undefined;
    if (
      params.isWildcardAuthorized?.({ purpose: "sender", senderId, inputs, approvers }) === true
    ) {
      return true;
    }
    return Boolean(senderId && approvers.includes(senderId));
  };
  return {
    resolveApprovers,
    isAuthorizedSender,
    approvalAuth: {
      authorizeActorAction(input: {
        cfg: OpenClawConfig;
        accountId?: string | null;
        senderId?: string | null;
        action: "approve";
        approvalKind: ChannelApprovalKind;
      }) {
        const inputs = params.resolveInputs(input);
        const approvers = resolveInputApprovers(inputs);
        const senderId = input.senderId ? normalizeSenderId(input.senderId) : undefined;
        if (
          params.isWildcardAuthorized?.({ purpose: "action", senderId, inputs, approvers }) === true
        ) {
          return { authorized: true } as const;
        }
        return authorizeResolvedApprover(
          approvers,
          senderId,
          input.approvalKind,
          params.channelLabel,
        );
      },
    },
  };
}
