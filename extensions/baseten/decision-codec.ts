import {
  decodeSystemOneResponse,
  validateDecisionResultV2,
  type DecisionBatchV2,
  type ProviderDecisionOutcomeV2,
} from "openclaw/plugin-sdk/decisions";
import {
  formatDecisionEntryText,
  matchesSystemOneScoreLegends,
} from "openclaw/plugin-sdk/provider-http";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

function questions(batch: DecisionBatchV2) {
  return Object.fromEntries(
    Object.entries(batch.questions).map(([id, q]) => {
      const instructions = formatDecisionEntryText(q.instructions);
      if (q.type === "boolean") {
        return [
          id,
          {
            type: "noul",
            instructions: q.criteria
              ? `${instructions}\nTrue criterion: ${formatDecisionEntryText(q.criteria.true)}\nFalse criterion: ${formatDecisionEntryText(q.criteria.false)}`
              : instructions,
          },
        ];
      }
      if (q.type === "choice") {
        return [
          id,
          {
            type: "choice",
            instructions,
            criteria: Object.fromEntries(
              Object.entries(q.criteria).map(([key, value]) => [
                key,
                formatDecisionEntryText(value),
              ]),
            ),
          },
        ];
      }
      if (q.type === "score") {
        return [
          id,
          { type: "score", instructions, criteria: q.criteria.map(formatDecisionEntryText) },
        ];
      }
      throw new Error("Unsupported Baseten decision question");
    }),
  );
}

export function decodeBasetenDecisionResult(
  batch: DecisionBatchV2,
  payload: unknown,
): ProviderDecisionOutcomeV2 {
  const invalid = { status: "unavailable", reason: "invalid-response" } as const;
  if (!isRecord(payload) || !isRecord(payload.answers) || !isRecord(payload.usage)) {
    return invalid;
  }
  const usage = payload.usage;
  if (
    usage.output_tokens !== Object.keys(batch.questions).length ||
    !matchesSystemOneScoreLegends(batch.questions, payload.answers)
  ) {
    return invalid;
  }
  const result = decodeSystemOneResponse(batch, {
    model: payload.model,
    answers: payload.answers,
    usage: { input_tokens: usage.input_tokens, output_tokens: usage.output_tokens },
  });
  return validateDecisionResultV2(batch, result) ? { status: "ok", result } : invalid;
}

export function encodeBasetenDecisionRequest(batch: DecisionBatchV2, modelId: string): string {
  return JSON.stringify({
    model: modelId,
    state:
      batch.state.type === "text"
        ? batch.state.text
        : batch.state.type === "json"
          ? JSON.stringify(batch.state.value)
          : "",
    questions: questions(batch),
  });
}
