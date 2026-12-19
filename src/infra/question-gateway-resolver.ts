import type {
  QuestionGetResult,
  QuestionResolveResult,
} from "../../packages/gateway-protocol/src/schema/questions.js";
import type { ChannelQuestionCaller } from "../agents/harness/gateway-question.js";
import {
  bindAgentToolGatewayRequest,
  getInProcessGatewayToolContext,
} from "../agents/tools/in-process-gateway.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { callGateway } from "../gateway/call.js";

const QUESTION_RECORD_ID_PATTERN = /^ask_[a-f0-9]{32}$/u;

export type ResolveQuestionOverGatewayResult =
  | { status: "answered"; questionId: string; optionValue: string }
  | { status: "custom-input"; questionId: string }
  | { status: "already-terminal"; reason: "already-terminal" | "not-found" };

export type QuestionResolutionAuthorizer = () => boolean | Promise<boolean>;

export type ResolveQuestionOverGatewayDenial = { status: "denied" };

type QuestionResolutionBase = {
  cfg: OpenClawConfig;
  questionId: string;
  clientDisplayName?: string;
};

type QuestionResolutionChoice =
  | {
      optionValue: string;
      optionIndex?: never;
      customInput?: never;
    }
  | {
      optionIndex: number;
      optionValue?: never;
      customInput?: never;
    }
  | {
      customInput: true;
      optionIndex?: never;
      optionValue?: never;
    };

export type ResolveQuestionOverGatewayParams = QuestionResolutionBase &
  QuestionResolutionChoice & {
    senderId?: string | null;
    gatewayUrl?: string;
    version?: never;
    caller?: never;
  };

export type ResolveQuestionOverGatewayParamsV2 = QuestionResolutionBase &
  QuestionResolutionChoice & {
    version: 2;
    caller: ChannelQuestionCaller;
    authorize?: QuestionResolutionAuthorizer;
    senderId?: never;
    gatewayUrl?: never;
  };

function terminalResolution(
  error: unknown,
): Extract<ResolveQuestionOverGatewayResult, { status: "already-terminal" }> {
  if (!(error instanceof Error) || error.name !== "GatewayClientRequestError") {
    throw error;
  }
  const details = (error as Error & { details?: unknown }).details;
  if (!details || typeof details !== "object" || Array.isArray(details)) {
    throw error;
  }
  const reason = (details as { reason?: unknown }).reason;
  if (reason === "QUESTION_ALREADY_TERMINAL") {
    return { status: "already-terminal", reason: "already-terminal" };
  }
  if (reason === "QUESTION_NOT_FOUND") {
    return { status: "already-terminal", reason: "not-found" };
  }
  throw error;
}

export type AuthorizedResolveQuestionOverGatewayParams = ResolveQuestionOverGatewayParams & {
  authorize: QuestionResolutionAuthorizer;
};

export type ResolveSecretQuestionOverGatewayParams = {
  cfg: OpenClawConfig;
  questionId: string;
  value: string;
  caller: ChannelQuestionCaller;
  clientDisplayName?: string;
};

/** Stores one secret answer without returning the value to the caller. */
export async function resolveSecretQuestionOverGateway(
  params: ResolveSecretQuestionOverGatewayParams,
): Promise<
  | ResolveQuestionOverGatewayDenial
  | { status: "stored"; questionId: string }
  | { status: "already-terminal"; reason: "already-terminal" | "not-found" }
> {
  if (!QUESTION_RECORD_ID_PATTERN.test(params.questionId)) {
    throw new Error("secret question resolution requires a valid question record id");
  }
  if (!params.value) {
    throw new Error("secret question resolution requires a non-empty value");
  }
  const gatewayOptions = {
    config: params.cfg,
    scopes: ["operator.questions" as const],
    clientDisplayName:
      params.clientDisplayName ??
      `Secret question (${params.caller.senderId?.trim() || "unknown"})`,
  };
  const context = getInProcessGatewayToolContext();
  if (!context || context.localEmbedded) {
    throw new Error("native question resolution requires the hosted Gateway");
  }
  const request = bindAgentToolGatewayRequest({ hostedOnly: true });
  let getResult: QuestionGetResult;
  try {
    getResult = await request<QuestionGetResult>({
      ...gatewayOptions,
      method: "question.get",
      params: { id: params.questionId },
    });
  } catch (error) {
    return terminalResolution(error);
  }
  if (getResult.question.status !== "pending") {
    return { status: "already-terminal", reason: "already-terminal" };
  }
  const question =
    getResult.question.questions.length === 1 ? getResult.question.questions[0] : undefined;
  if (!question?.isSecret || !question.secretStore) {
    throw new Error("question is not a store-bound secret question");
  }
  const { authorizePendingAgentQuestionChannelAnswer } =
    await import("../agents/harness/gateway-question.js");
  if (
    !params.caller.senderId?.trim() ||
    !(await authorizePendingAgentQuestionChannelAnswer({
      cfg: params.cfg,
      questionId: params.questionId,
      sessionKey: getResult.question.sessionKey,
      caller: params.caller,
    }))
  ) {
    return { status: "denied" };
  }
  try {
    await request<QuestionResolveResult>({
      ...gatewayOptions,
      method: "question.resolve",
      params: {
        id: params.questionId,
        answers: { answers: { [question.questionId]: [params.value] } },
        resolvedBy: params.caller.senderId?.trim() || undefined,
      },
    });
  } catch (error) {
    return terminalResolution(error);
  }
  return { status: "stored", questionId: params.questionId };
}

export async function resolveQuestionOverGateway(
  params: ResolveQuestionOverGatewayParamsV2,
): Promise<ResolveQuestionOverGatewayResult | ResolveQuestionOverGatewayDenial>;
export async function resolveQuestionOverGateway(
  params: AuthorizedResolveQuestionOverGatewayParams,
): Promise<ResolveQuestionOverGatewayResult | ResolveQuestionOverGatewayDenial>;
export async function resolveQuestionOverGateway(
  params: ResolveQuestionOverGatewayParams,
): Promise<ResolveQuestionOverGatewayResult>;
export async function resolveQuestionOverGateway(
  params:
    | (ResolveQuestionOverGatewayParams & { authorize?: QuestionResolutionAuthorizer })
    | ResolveQuestionOverGatewayParamsV2,
): Promise<ResolveQuestionOverGatewayResult | ResolveQuestionOverGatewayDenial> {
  if (!QUESTION_RECORD_ID_PATTERN.test(params.questionId)) {
    throw new Error("question resolution requires a valid question record id");
  }
  if (
    params.customInput !== true &&
    params.optionValue === undefined &&
    !Number.isInteger(params.optionIndex)
  ) {
    throw new Error("question resolution requires an option value or index");
  }
  if (params.optionValue !== undefined && !params.optionValue) {
    throw new Error("question resolution requires a non-empty option value");
  }
  if (params.version === 2) {
    const context = getInProcessGatewayToolContext();
    if (params.gatewayUrl || !context || context.localEmbedded) {
      throw new Error("native question resolution requires the hosted Gateway");
    }
  }
  const senderId = params.version === 2 ? params.caller.senderId : params.senderId;
  const gatewayOptions = {
    config: params.cfg,
    url: params.gatewayUrl,
    scopes: ["operator.questions" as const],
    clientDisplayName: params.clientDisplayName ?? `Question (${senderId?.trim() || "unknown"})`,
  };
  const request = params.gatewayUrl?.trim()
    ? callGateway
    : bindAgentToolGatewayRequest({ hostedOnly: true });
  let getResult: QuestionGetResult;
  try {
    getResult = await request<QuestionGetResult>({
      ...gatewayOptions,
      method: "question.get",
      params: { id: params.questionId },
    });
  } catch (error) {
    return terminalResolution(error);
  }

  const record = getResult.question;
  if (record.status !== "pending") {
    return { status: "already-terminal", reason: "already-terminal" };
  }
  const question = record.questions.length === 1 ? record.questions[0] : undefined;
  if (!question || question.multiSelect || question.isSecret) {
    throw new Error("question button resolution requires one tappable question");
  }
  if (params.version === 2) {
    const { authorizePendingAgentQuestionChannelAnswer } =
      await import("../agents/harness/gateway-question.js");
    if (
      !(await authorizePendingAgentQuestionChannelAnswer({
        cfg: params.cfg,
        questionId: params.questionId,
        sessionKey: record.sessionKey,
        caller: params.caller,
      }))
    ) {
      return { status: "denied" };
    }
  }
  if (params.customInput === true) {
    if (!question.isOther) {
      throw new Error("question does not allow a custom answer");
    }
    return { status: "custom-input", questionId: question.questionId };
  }
  const option = question.options[params.optionIndex as number];
  const optionValue = params.optionValue ?? option?.value ?? option?.label;
  if (!optionValue) {
    throw new Error("question resolution index does not match a declared option");
  }
  if (params.authorize && !(await params.authorize())) {
    return { status: "denied" };
  }
  try {
    await request<QuestionResolveResult>({
      ...gatewayOptions,
      method: "question.resolve",
      params: {
        id: params.questionId,
        answers: { answers: { [question.questionId]: [optionValue] } },
        resolvedBy: senderId?.trim() || undefined,
      },
    });
  } catch (error) {
    return terminalResolution(error);
  }
  return { status: "answered", questionId: question.questionId, optionValue };
}
