import type {
  DecisionBatchV2,
  DecisionEntry,
  DecisionProviderContextV2,
} from "openclaw/plugin-sdk/decisions";
import { validateDecisionBatchV2 } from "openclaw/plugin-sdk/decisions";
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
