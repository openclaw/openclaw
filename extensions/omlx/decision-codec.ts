import type {
  DecisionAnswerV2,
  DecisionBatchV2,
  DecisionEntry,
  DecisionProviderContextV2,
  ProviderDecisionOutcomeV2,
} from "openclaw/plugin-sdk/decisions";
import { validateDecisionBatchV2, validateDecisionResultV2 } from "openclaw/plugin-sdk/decisions";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  OMLX_DECISION_MAX_CHOICE_OPTIONS,
  OMLX_DECISION_MAX_QUESTIONS,
  OMLX_DECISION_MAX_SCORE_LEVELS,
} from "./decision-metadata.js";

type DecisionCapabilities = NonNullable<
  NonNullable<DecisionProviderContextV2["model"]["inference"]>["decision"]
>;

type SupportedOmlxDecisionBatch = DecisionBatchV2 & {
  state: Exclude<DecisionBatchV2["state"], { type: "list" }>;
};

function renderEntryText(value: DecisionEntry | undefined): string {
  return typeof value === "string"
    ? value
    : value === undefined || value === null
      ? ""
      : JSON.stringify(value);
}

function resolveQuestionInstructions(name: string, value: DecisionEntry | undefined): string {
  const rendered = renderEntryText(value);
  return rendered.trim() ? rendered : name;
}

function encodeQuestions(batch: DecisionBatchV2) {
  return Object.entries(batch.questions).map(([name, question]) => {
    const baseInstructions = renderEntryText(question.instructions);
    if (question.type === "boolean") {
      const instructions = question.criteria
        ? `${baseInstructions.trim() ? baseInstructions : name}\nTrue criterion: ${renderEntryText(question.criteria.true)}\nFalse criterion: ${renderEntryText(question.criteria.false)}`
        : resolveQuestionInstructions(name, question.instructions);
      return {
        type: "predicate" as const,
        name,
        instructions,
      };
    }
    if (question.type === "choice") {
      return {
        type: "choice" as const,
        name,
        instructions: resolveQuestionInstructions(name, question.instructions),
        choices: Object.entries(question.criteria).map(([value, description]) => ({
          value,
          description: renderEntryText(description),
        })),
      };
    }
    if (question.type !== "score") {
      throw new Error("Unsupported oMLX decision question");
    }
    return {
      type: "score" as const,
      name,
      instructions: resolveQuestionInstructions(name, question.instructions),
      levels: question.criteria.map((description, index) => ({
        label: String(index),
        description: renderEntryText(description),
      })),
    };
  });
}

function isProbability(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

export function supportsOmlxDecisionBatch(
  batch: DecisionBatchV2,
  reasoning: DecisionProviderContextV2["reasoning"],
  capabilities?: DecisionCapabilities,
): batch is SupportedOmlxDecisionBatch {
  if (!validateDecisionBatchV2(batch)) {
    return false;
  }
  if (batch.state.type !== "text" && batch.state.type !== "json" && batch.state.type !== "image") {
    return false;
  }
  if (batch.state.type === "image" && capabilities && !capabilities.input.includes("image")) {
    return false;
  }
  if (reasoning !== undefined && reasoning !== "auto") {
    return false;
  }
  const entries = Object.values(batch.questions);
  if (entries.length === 0 || entries.length > OMLX_DECISION_MAX_QUESTIONS) {
    return false;
  }
  return entries.every((question) => {
    if (question.type === "boolean") {
      return true;
    }
    if (question.type === "choice") {
      const count = Object.keys(question.criteria).length;
      return count >= 2 && count <= OMLX_DECISION_MAX_CHOICE_OPTIONS;
    }
    if (question.type === "score") {
      const count = question.criteria.length;
      return count >= 2 && count <= OMLX_DECISION_MAX_SCORE_LEVELS;
    }
    return false;
  });
}

export function encodeOmlxDecisionRequest(batch: SupportedOmlxDecisionBatch, modelId: string) {
  return {
    model: modelId,
    input:
      batch.state.type === "image"
        ? [
            {
              role: "user" as const,
              content: [
                ...(batch.state.text
                  ? [{ type: "input_text" as const, text: batch.state.text }]
                  : []),
                { type: "input_image" as const, image_url: batch.state.dataUri },
              ],
            },
          ]
        : batch.state.type === "text"
          ? batch.state.text
          : JSON.stringify(batch.state.value),
    questions: encodeQuestions(batch),
  };
}

export function decodeOmlxDecisionResult(
  batch: DecisionBatchV2,
  payload: unknown,
  capabilities?: DecisionCapabilities,
): ProviderDecisionOutcomeV2 {
  const entries = Object.entries(batch.questions);
  if (
    !isRecord(payload) ||
    typeof payload.model !== "string" ||
    !payload.model ||
    payload.model.length > 256 ||
    !Array.isArray(payload.answers) ||
    payload.answers.length !== entries.length
  ) {
    return { status: "unavailable", reason: "invalid-response" };
  }
  const answers: [string, DecisionAnswerV2][] = [];
  for (const [index, [name, question]] of entries.entries()) {
    const answer: unknown = payload.answers[index];
    if (!isRecord(answer) || answer.name !== name) {
      return { status: "unavailable", reason: "invalid-response" };
    }
    if (answer.type === "refusal") {
      answers.push([name, { type: "error", code: "provider-error", providerCode: "refusal" }]);
      continue;
    }
    if (question.type === "boolean") {
      if (answer.type !== "predicate" || !isProbability(answer.probability)) {
        return { status: "unavailable", reason: "invalid-response" };
      }
      answers.push([name, { type: "boolean", probabilityTrue: answer.probability }]);
      continue;
    }
    if (question.type !== "choice" && question.type !== "score") {
      return { status: "unavailable", reason: "invalid-response" };
    }
    if (
      answer.type !== question.type ||
      !Array.isArray(answer.probabilities) ||
      typeof answer.confidence !== "number" ||
      !Number.isFinite(answer.confidence)
    ) {
      return { status: "unavailable", reason: "invalid-response" };
    }
    const labels =
      question.type === "choice"
        ? Object.keys(question.criteria)
        : question.criteria.map((_, i) => String(i));
    const distribution = new Map<string, number>();
    for (const item of answer.probabilities) {
      const label = isRecord(item)
        ? item[question.type === "choice" ? "value" : "label"]
        : undefined;
      if (
        !isRecord(item) ||
        typeof label !== "string" ||
        !labels.includes(label) ||
        distribution.has(label) ||
        !isProbability(item.probability) ||
        (question.type === "score" && item.value !== Number(label))
      ) {
        return { status: "unavailable", reason: "invalid-response" };
      }
      distribution.set(label, item.probability);
    }
    if (
      distribution.size !== labels.length ||
      ![...distribution.values()].some((value) => value > 0)
    ) {
      return { status: "unavailable", reason: "invalid-response" };
    }
    if (question.type === "choice") {
      if (typeof answer.choice !== "string" || !distribution.has(answer.choice)) {
        return { status: "unavailable", reason: "invalid-response" };
      }
      answers.push([
        name,
        {
          type: "choice",
          choice: answer.choice,
          confidence: answer.confidence,
          probabilities: Object.fromEntries(distribution),
        },
      ]);
    } else {
      if (
        typeof answer.score !== "number" ||
        !Number.isFinite(answer.score) ||
        answer.score < 0 ||
        answer.score > labels.length - 1
      ) {
        return { status: "unavailable", reason: "invalid-response" };
      }
      answers.push([
        name,
        {
          type: "score",
          score: answer.score,
          confidence: answer.confidence,
          probabilities: labels.map((label) => distribution.get(label)!),
        },
      ]);
    }
  }
  const usage = payload.usage;
  if (
    !isRecord(usage) ||
    typeof usage.input_tokens !== "number" ||
    !Number.isInteger(usage.input_tokens) ||
    usage.input_tokens < 0 ||
    typeof usage.output_tokens !== "number" ||
    !Number.isInteger(usage.output_tokens) ||
    usage.output_tokens < 0
  ) {
    return { status: "unavailable", reason: "invalid-response" };
  }
  const result = {
    model: payload.model,
    answers: Object.fromEntries(answers),
    usage: {
      inputTokens: usage.input_tokens,
      outputTokens: usage.output_tokens,
    },
  };
  return validateDecisionResultV2(batch, result, capabilities)
    ? { status: "ok", result }
    : { status: "unavailable", reason: "invalid-response" };
}
