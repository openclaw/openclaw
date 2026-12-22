import type { DecisionProviderContextV2 } from "openclaw/plugin-sdk/decisions";

type DecisionCapabilities = NonNullable<
  NonNullable<DecisionProviderContextV2["model"]["inference"]>["decision"]
>;

export const OMLX_DECISION_MAX_QUESTIONS = 200;
export const OMLX_DECISION_MAX_CHOICE_OPTIONS = 255;
export const OMLX_DECISION_MAX_SCORE_LEVELS = 10;

export const OMLX_DECISION_IMAGE_LIMITS = {
  maxBytes: 4_194_304,
  mimeTypes: ["image/png", "image/jpeg", "image/webp"] as (
    | "image/png"
    | "image/jpeg"
    | "image/webp"
  )[],
  remoteUrls: false,
};

export function buildOmlxDecisionCapabilities(params: {
  supportsImage: boolean;
}): DecisionCapabilities {
  return {
    protocol: "openai-decisions",
    input: params.supportsImage ? ["text", "image"] : ["text"],
    reasoning: { modes: ["auto"] },
    questions: {
      boolean: { probabilities: "boolean", abstention: false },
      choice: {
        probabilities: "categorical",
        abstention: false,
        minOptions: 2,
        maxOptions: OMLX_DECISION_MAX_CHOICE_OPTIONS,
      },
      score: {
        probabilities: "categorical",
        abstention: false,
        minOptions: 2,
        maxOptions: OMLX_DECISION_MAX_SCORE_LEVELS,
      },
    },
    confidence: "provider-specific",
    limits: {
      maxQuestions: OMLX_DECISION_MAX_QUESTIONS,
      ...(params.supportsImage ? { image: OMLX_DECISION_IMAGE_LIMITS } : {}),
    },
  };
}
