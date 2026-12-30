import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { Value } from "typebox/value";
import {
  QuestionWaitAnswerResultSchema,
  type QuestionWaitAnswerResult,
} from "../../../packages/gateway-protocol/src/index.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { createAbortError } from "../../infra/abort-signal.js";
import { QUESTION_COMPOSER_REPLACEMENT } from "../../shared/question-composer-replacement.js";
import { addSafeTimeoutDelayGraceMs } from "../../utils/timer-delay.js";
import type { callGatewayTool } from "./gateway.js";

const questionRpcGraceMs = () => resolveTimeoutMs("agents.question-rpc-grace", 10_000);

export type GatewayQuestionCall = (...args: Parameters<typeof callGatewayTool>) => Promise<unknown>;

export function createQuestionPromptLifetime(signal?: AbortSignal) {
  const controller = new AbortController();
  const close = () => controller.abort(createAbortError("Question publication ended"));
  return {
    signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    close,
    [Symbol.dispose]: close,
  };
}

const TERMINAL_QUESTION_ERROR_REASONS = new Set([
  "QUESTION_ALREADY_TERMINAL",
  "QUESTION_NOT_FOUND",
]);

export function readQuestionRejection(
  error: unknown,
): { code: unknown; reason?: string } | undefined {
  const requestError = asNullableRecord(error);
  if (requestError?.name !== "GatewayClientRequestError") {
    return undefined;
  }
  const reason = asNullableRecord(requestError.details)?.reason;
  return {
    code: requestError.gatewayCode,
    reason: typeof reason === "string" ? reason : undefined,
  };
}

export function isTerminalQuestionResolveError(error: unknown): boolean {
  const reason = readQuestionRejection(error)?.reason;
  return reason !== undefined && TERMINAL_QUESTION_ERROR_REASONS.has(reason);
}

export async function awaitGatewayQuestionAnswer(params: {
  gatewayCall: GatewayQuestionCall;
  questionId: string;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<QuestionWaitAnswerResult> {
  const result = await params.gatewayCall(
    "question.waitAnswer",
    { timeoutMs: addSafeTimeoutDelayGraceMs(params.timeoutMs, questionRpcGraceMs()) },
    { id: params.questionId, timeoutMs: params.timeoutMs },
    params.signal ? { signal: params.signal } : undefined,
  );
  if (!Value.Check(QuestionWaitAnswerResultSchema, result)) {
    throw new Error("question.waitAnswer returned an invalid status");
  }
  return result;
}

export function createGatewayQuestionCanceller(params: {
  gatewayCall: GatewayQuestionCall;
  questionId: string;
  beforeCancel?: () => void;
}): (
  resolvedBy: string,
) => Promise<Extract<QuestionWaitAnswerResult, { status: "answered" }> | undefined> {
  let cancellation:
    | Promise<Extract<QuestionWaitAnswerResult, { status: "answered" }> | undefined>
    | undefined;
  return (resolvedBy: string) => {
    params.beforeCancel?.();
    return (cancellation ??= (async () => {
      try {
        await params.gatewayCall(
          "question.resolve",
          { timeoutMs: questionRpcGraceMs() },
          { id: params.questionId, cancel: true, resolvedBy },
        );
        return undefined;
      } catch (error) {
        if (!isTerminalQuestionResolveError(error)) {
          return undefined;
        }
        try {
          const result = await awaitGatewayQuestionAnswer({
            gatewayCall: params.gatewayCall,
            questionId: params.questionId,
            timeoutMs: resolveTimeoutMs("agents.question-reconcile", 1_000),
          });
          return result.status === "answered" ? result : undefined;
        } catch {
          return undefined;
        }
      }
    })());
  };
}

export async function wasQuestionReplacedByComposer(
  gatewayCall: GatewayQuestionCall,
  questionId: string,
): Promise<boolean> {
  try {
    const result = await gatewayCall(
      "question.get",
      { timeoutMs: resolveTimeoutMs("agents.question-reconcile", 1_000) },
      { id: questionId },
    );
    const question = asNullableRecord(asNullableRecord(result)?.question);
    return (
      question?.status === "cancelled" && question.resolvedBy === QUESTION_COMPOSER_REPLACEMENT
    );
  } catch {
    return false;
  }
}
