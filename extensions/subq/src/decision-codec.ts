import {
  decisionBatchV1ToV2,
  decisionResultV2ToV1,
  decodeSystemOneResponse,
  encodeSystemOneQuestions,
  validateDecisionResultV2,
  type DecisionBatch,
  type DecisionBatchResult,
} from "openclaw/plugin-sdk/decisions";
import { matchesSystemOneScoreLegends } from "openclaw/plugin-sdk/provider-http";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import manifest from "../openclaw.plugin.json" with { type: "json" };

const RETIRED = new Set(manifest.modelCatalog.suppressions.map((rule) => rule.model));
const MAX_QUESTIONS = 128;
const MAX_CHOICE_OPTIONS = 255;
const MAX_SCORE_LEVELS = 10;

export function supportsSubQDecisionBatch(batch: DecisionBatch, model: string): boolean {
  const questions = Object.entries(batch.questions);
  return (
    model.length > 0 &&
    !RETIRED.has(model) &&
    batch.state !== null &&
    questions.length > 0 &&
    questions.length <= MAX_QUESTIONS &&
    questions.every(([id, question]) => {
      if (id.length > 100) {
        return false;
      }
      if (question.type === "choice") {
        const count = Object.keys(question.criteria).length;
        return count >= 2 && count <= MAX_CHOICE_OPTIONS;
      }
      if (question.type === "score") {
        return question.criteria.length >= 2 && question.criteria.length <= MAX_SCORE_LEVELS;
      }
      return true;
    })
  );
}

export function decodeSubQDecisionResult(
  payload: unknown,
  batch: DecisionBatch,
): DecisionBatchResult {
  const batchV2 = decisionBatchV1ToV2(batch);
  if (
    !batchV2 ||
    !isRecord(payload) ||
    !isRecord(payload.answers) ||
    !isRecord(payload.usage) ||
    payload.usage.output_tokens !== 0 ||
    !matchesSystemOneScoreLegends(batch.questions, payload.answers, { match: "deep-equal" })
  ) {
    throw new Error("Invalid SubQ result.");
  }
  const decoded = decodeSystemOneResponse(
    batchV2,
    {
      model: payload.model,
      answers: payload.answers,
      usage: { input_tokens: payload.usage.input_tokens, output_tokens: 0 },
    },
    { confidence: "optional" },
  );
  const result = validateDecisionResultV2(batchV2, decoded)
    ? decisionResultV2ToV1(batchV2, decoded)
    : undefined;
  if (!result) {
    throw new Error("Invalid SubQ result.");
  }
  return result;
}

export function encodeSubQDecisionRequest(batch: DecisionBatch, modelId: string): string {
  return JSON.stringify({
    model: modelId,
    state: batch.state,
    questions: encodeSystemOneQuestions(batch),
  });
}
