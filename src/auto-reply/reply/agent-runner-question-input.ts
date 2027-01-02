import {
  QuestionAnswerUnconfirmedError,
  QuestionDispatchRefusedError,
  QuestionDispatchUnsupportedError,
} from "../../agents/harness/gateway-question-dispatch.js";
import { claimPendingAgentQuestionAnswerFromCaller } from "../../agents/harness/gateway-question.js";
import { readQuestionRejection } from "../../agents/tools/gateway-question-lifecycle.js";
import { logVerbose } from "../../globals.js";
import { beginSessionControllerSourceInjection } from "../../sessions/session-controller.mailbox.js";
import { isExplicitFollowupCommandTurn } from "../command-turn-context.js";
import { markReplyPayloadForSourceSuppressionDelivery } from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";
import type { RunReplyAgentParams } from "./agent-runner-core.js";
import { admitFollowupRunLifecycle, completeFollowupRunLifecycle } from "./queue/lifecycle.js";
import { resolveFollowupAbortSignal } from "./queue/types.js";
import { resolveReplyOperationRunState } from "./reply-operation-run-state.js";
import { resolveInboundReplyToolAuthorityOverlay } from "./reply-tool-authority.js";

type ReplyQuestionInputParams = Pick<
  RunReplyAgentParams,
  | "steeringIntent"
  | "commandBody"
  | "transcriptCommandBody"
  | "followupRun"
  | "opts"
  | "resetTriggered"
  | "sessionCtx"
  | "sessionEntry"
  | "sessionKey"
>;

export async function runReplyQuestionInput(
  params: ReplyQuestionInputParams,
): Promise<
  | { handled: false; requesterMismatch?: true }
  | { handled: true; payload: ReplyPayload | undefined }
> {
  const { followupRun, opts, sessionKey } = params;
  const external =
    followupRun.run.inputProvenance === undefined ||
    followupRun.run.inputProvenance.kind === "external_user";
  const text = (
    params.transcriptCommandBody ??
    followupRun.transcriptPrompt ??
    params.commandBody
  ).trim();
  if (
    !sessionKey ||
    params.steeringIntent?.kind === "new-execution" ||
    params.resetTriggered ||
    isExplicitFollowupCommandTurn(params.sessionCtx) ||
    followupRun.controllerInput?.steer?.allowPendingUserInputAnswer === false ||
    opts?.messageInjectionDisposition === "accepted" ||
    !external ||
    !text ||
    followupRun.images?.length ||
    followupRun.media?.length
  ) {
    return { handled: false };
  }

  const caller = resolveInboundReplyToolAuthorityOverlay({
    ctx: params.sessionCtx,
    sessionEntry: params.sessionEntry,
    senderIsOwner: followupRun.run.senderIsOwner === true,
    operatorAuthority: followupRun.operatorAuthority,
    toolsAllow: followupRun.toolsAllow,
    disableTools: followupRun.disableTools === true,
  });
  const sourceAbort = opts?.abortSignal;
  const queuedAbort = resolveFollowupAbortSignal(followupRun);
  const assertSourceCurrent = () => {
    followupRun.controllerInput?.abortSignal.throwIfAborted();
    sourceAbort?.throwIfAborted();
    queuedAbort?.throwIfAborted();
  };
  const state = resolveReplyOperationRunState(opts);
  // Publish custody before adoption can fail or cancel this incoming dispatch.
  // Abandonment would reopen ingress and replay input that already has an outcome.
  const settleConsumedInput = async () => {
    try {
      await admitFollowupRunLifecycle(followupRun);
    } catch (error) {
      logVerbose(`question input adoption failed after custody transferred: ${String(error)}`);
    } finally {
      completeFollowupRunLifecycle(followupRun, "consumed");
    }
  };
  const injection =
    followupRun.controllerInput && !followupRun.controllerInput.claim
      ? beginSessionControllerSourceInjection(followupRun.controllerInput, {
          keepOrderOnDecline: true,
        })
      : undefined;
  let consumed = false;
  try {
    if (injection && !(await injection.admit())) {
      const source = followupRun.controllerInput;
      return source?.retirementRequested || source?.abortSignal.aborted
        ? { handled: true, payload: undefined }
        : { handled: false };
    }
    let outcome: { status: "answered" } | { status: "indeterminate"; errorMessage: string };
    let fixedChoices: string | undefined;
    try {
      const claimed = await claimPendingAgentQuestionAnswerFromCaller({
        sessionKey,
        text,
        caller,
        assertSourceCurrent,
        sourceRecorder: followupRun.userTurnTranscriptRecorder,
        onFixedChoiceRejected: (choices) => {
          fixedChoices = choices;
        },
        onAnswerProcessed: () => {
          consumed = true;
          injection?.accepted(true);
          if (state) {
            state.questionInputHandled = true;
          }
        },
      });
      if (claimed === "requester-mismatch") {
        return { handled: false, requesterMismatch: true };
      }
      if (!claimed) {
        return { handled: false };
      }
      outcome = { status: "answered" };
    } catch (error) {
      if (error instanceof QuestionDispatchUnsupportedError) {
        assertSourceCurrent();
        return { handled: false };
      }
      if (error instanceof QuestionDispatchRefusedError) {
        if (state) {
          state.admission = { status: "skipped", reason: "question-response-refused" };
        }
        if (injection && !followupRun.userTurnTranscriptRecorder?.getPendingInputMessage?.()) {
          assertSourceCurrent();
          consumed = true;
          completeFollowupRunLifecycle(followupRun, "consumed");
        }
        return {
          handled: true,
          payload: markReplyPayloadForSourceSuppressionDelivery({
            text: `The answer was not sent: ${error.message}. Use the question controls in the OpenClaw app, or check the active run and your permissions before retrying.`,
            isError: true,
          }),
        };
      }
      const rejection = readQuestionRejection(error);
      if (rejection?.code === "INVALID_REQUEST" && rejection.reason === "QUESTION_INVALID_ANSWER") {
        const detail = error instanceof Error ? error.message.trim() : "";
        if (state) {
          state.admission = { status: "skipped", reason: "question-response-rejected" };
        }
        await settleConsumedInput();
        return {
          handled: true,
          payload: markReplyPayloadForSourceSuppressionDelivery({
            text: `${
              detail
                ? `The answer was not accepted: ${detail}.`
                : "The answer was not accepted because a question is still unanswered."
            } The question is still open${
              fixedChoices
                ? `. ${fixedChoices}`
                : ", so reply again and answer every question by number or question id."
            }`,
            isError: true,
          }),
        };
      }
      if (!(error instanceof QuestionAnswerUnconfirmedError)) {
        throw error;
      }
      outcome = { status: "indeterminate", errorMessage: error.message };
    }
    consumed = true;

    if (state) {
      state.admission =
        outcome.status === "indeterminate"
          ? { status: "skipped", reason: "question-response-indeterminate" }
          : { status: "accepted", mode: "steer" };
    }
    await settleConsumedInput();
    return {
      handled: true,
      payload:
        outcome.status === "indeterminate"
          ? markReplyPayloadForSourceSuppressionDelivery({
              text: outcome.errorMessage,
              isError: true,
            })
          : undefined,
    };
  } finally {
    injection?.finish(consumed);
  }
}
