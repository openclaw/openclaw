// Submission payloads are needed only after an explicit answer or skip.
import { isRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";
import type {
  Question,
  QuestionAnswers,
  QuestionResolveParams,
  QuestionResolveResult,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  publishQuestionClientResolution,
  requestQuestionGateway,
  type QuestionClient,
} from "./question-prompt-client.ts";
import type { QuestionPrompt, QuestionPromptState } from "./question-prompt.ts";

function parseQuestionAnswers(value: unknown): QuestionAnswers | null {
  if (!isRecord(value) || !isRecord(value.answers)) {
    return null;
  }
  const answers: QuestionAnswers["answers"] = {};
  for (const [questionId, answerValue] of Object.entries(value.answers)) {
    if (!/^[a-z][a-z0-9_]*$/.test(questionId) || !isStringArray(answerValue)) {
      return null;
    }
    answers[questionId] = [...answerValue];
  }
  return { answers };
}

function parseQuestionSubmissionResult(value: unknown): QuestionResolveResult | null {
  if (!isRecord(value)) {
    return null;
  }
  if (value.status === "cancelled") {
    return { status: "cancelled" };
  }
  const answers = parseQuestionAnswers(value.answers);
  return value.status === "answered" && answers ? { status: "answered", answers } : null;
}

function prepareQuestionSecretStoreSubmission(
  id: string,
  questions: readonly Question[],
  resolution: { answers: QuestionAnswers["answers"] } | { cancel: true },
  allowedHostsDraft?: string,
): { requestParams: QuestionResolveParams; submittedAnswers?: QuestionAnswers } {
  if (!("answers" in resolution)) {
    return { requestParams: { id, cancel: true } };
  }
  const requestAnswers: QuestionAnswers = {
    answers: Object.fromEntries(
      Object.entries(resolution.answers).map(([questionId, answers]) => [questionId, [...answers]]),
    ),
  };
  const secretQuestion = questions[0]?.secretStore ? questions[0] : undefined;
  const allowedHosts =
    secretQuestion?.secretStore?.kind === "secret"
      ? allowedHostsDraft !== undefined
        ? allowedHostsDraft.split(/[,\s]+/u).filter(Boolean)
        : secretQuestion.secretStore.allowedHosts
      : undefined;
  return {
    requestParams: {
      id,
      answers: requestAnswers,
      ...(allowedHosts !== undefined ? { secretStoreAllowedHosts: allowedHosts } : {}),
    },
    // The Gateway owns redaction: retained prompt state receives its synthetic
    // marker while plaintext remains only in the outbound request payload.
    submittedAnswers: secretQuestion
      ? { answers: { [secretQuestion.questionId]: ["stored"] } }
      : requestAnswers,
  };
}

/** Finish the admitted answer or skip after the submission module loads. */
export async function sendQuestionResolution(
  state: QuestionPromptState,
  client: QuestionClient,
  clientGeneration: number,
  id: string,
  prompt: QuestionPrompt,
  resolution: { answers: QuestionAnswers["answers"] } | { cancel: true },
): Promise<void> {
  if (state.client !== client || state.clientGeneration !== clientGeneration) {
    return;
  }
  const submission = prepareQuestionSecretStoreSubmission(
    id,
    prompt.questions,
    resolution,
    prompt.secretStoreAllowedHostsDraft,
  );
  prompt.submittedAnswers = submission.submittedAnswers;
  const result = await requestQuestionGateway(
    client,
    "question.resolve",
    submission.requestParams,
    prompt.expiresAtMs,
  );
  const resolved = parseQuestionSubmissionResult(result);
  if (!resolved || resolved.status !== (submission.submittedAnswers ? "answered" : "cancelled")) {
    throw new Error("invalid question.resolve response");
  }
  if (state.client === client && state.clientGeneration === clientGeneration) {
    const current = state.prompts.get(id);
    if (current) {
      current.localResolutionConfirmed = true;
    }
  }
  // The committed RPC result owns every same-client projection even when
  // fanout fails or its submitting pane unmounts before the response.
  publishQuestionClientResolution(client, { ...resolved, id });
}
