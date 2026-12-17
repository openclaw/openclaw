import { isDeepStrictEqual } from "node:util";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveAgentConfig } from "../agents/agent-scope-config.js";
import type { DecisionEntry, DecisionQuestion } from "./input-types.js";
import type { DecisionProviderContextV2 } from "./provider-context.js";
import type { DecisionBatchV2, DecisionQuestionV2 } from "./types-v2.js";

/** Format a Decision entry as wire text, normalizing nullish entries to an empty string. */
export function formatDecisionEntryText(value: DecisionEntry | undefined): string {
  return typeof value === "string" ? value : value == null ? "" : JSON.stringify(value);
}

/** Verify each score answer echoes its zero-based rubric legend in order. */
export function matchesSystemOneScoreLegends(
  questions: Readonly<Record<string, DecisionQuestion | DecisionQuestionV2>>,
  answers: Readonly<Record<string, unknown>>,
  options?: { readonly match?: "text" | "deep-equal" },
): boolean {
  const mode = options?.match ?? "text";
  for (const [id, question] of Object.entries(questions)) {
    if (question.type !== "score") {
      continue;
    }
    const answer = asOptionalRecord(answers[id]);
    const legend = asOptionalRecord(answer?.legend);
    if (
      !legend ||
      Object.keys(legend).length !== question.criteria.length ||
      question.criteria.some((level, index) => {
        const key = String(index);
        return mode === "deep-equal"
          ? !isDeepStrictEqual(legend[key], level)
          : legend[key] !== formatDecisionEntryText(level);
      })
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Native endpoints without generation controls refuse authored limits or privacy
 * parameters inherited from any config layer rather than silently dropping them.
 */
export function hasUnsupportedDecisionParams(
  context: DecisionProviderContextV2,
  providerId: string,
): boolean {
  const { config, agentId, model } = context;
  const agent = agentId ? resolveAgentConfig(config, agentId) : undefined;
  const modelRef = `${providerId}/${model.id}`;
  return [
    config.models?.providers?.[providerId]?.params,
    model.params,
    config.agents?.defaults?.params,
    config.agents?.defaults?.models?.[modelRef]?.params,
    agent?.models?.[modelRef]?.params,
    agent?.params,
  ].some((params) => Object.values(params ?? {}).some((value) => value !== undefined));
}

/** Callers admit their supported question kinds before encoding the wire names. */
export function encodeSystemOneQuestions(batch: {
  readonly questions: Readonly<Record<string, DecisionQuestion | DecisionQuestionV2>>;
}) {
  return Object.fromEntries(
    Object.entries(batch.questions).map(([id, question]) => [
      id,
      { ...question, type: question.type === "boolean" ? "noul" : question.type },
    ]),
  );
}

export function decodeSystemOneResponse(
  batch: DecisionBatchV2,
  response: unknown,
  options?: { readonly confidence: "optional" },
): unknown {
  const root = asOptionalRecord(response);
  const answers = asOptionalRecord(root?.answers);
  const usage = asOptionalRecord(root?.usage);
  if (
    !root ||
    !answers ||
    !usage ||
    !Number.isSafeInteger(usage.input_tokens) ||
    !Number.isSafeInteger(usage.output_tokens) ||
    (root.provider !== undefined && typeof root.provider !== "string")
  ) {
    return undefined;
  }
  const converted = Object.fromEntries(
    Object.entries(answers).map(([id, value]) => {
      const answer = asOptionalRecord(value);
      const question = batch.questions[id];
      if (!answer) {
        return [id, undefined];
      }
      if (answer.type === "refusal") {
        return [id, { type: "error", code: "provider-error", providerCode: "refusal" }];
      }
      if (answer.type === "noul") {
        return [id, { type: "boolean", probabilityTrue: answer.noul }];
      }
      if (answer.type !== "choice" && answer.type !== "score" && answer.type !== "box") {
        return [id, undefined];
      }
      if (
        (answer.type === "box" ||
          options?.confidence !== "optional" ||
          answer.confidence != null) &&
        (typeof answer.confidence !== "number" ||
          !Number.isFinite(answer.confidence) ||
          answer.confidence < 0 ||
          answer.confidence > 1)
      ) {
        return [id, undefined];
      }
      const confidence = answer.confidence === undefined ? {} : { confidence: answer.confidence };
      if (answer.type === "box") {
        return [id, { type: "box", box: answer.box, confidence: answer.confidence }];
      }
      if (answer.type === "choice") {
        return [
          id,
          {
            type: "choice",
            choice: answer.choice,
            probabilities: answer.probabilities,
            ...confidence,
          },
        ];
      }
      const probabilities = asOptionalRecord(answer.probabilities);
      if (
        question?.type !== "score" ||
        !probabilities ||
        Object.keys(probabilities).length !== question.criteria.length ||
        !question.criteria.every((_, index) => Object.hasOwn(probabilities, String(index)))
      ) {
        return [id, undefined];
      }
      return [
        id,
        {
          type: "score",
          score: answer.score,
          probabilities: question.criteria.map((_, index) => probabilities[String(index)]),
          ...confidence,
        },
      ];
    }),
  );
  return {
    model: root.model,
    answers: converted,
    usage: {
      inputTokens: usage.input_tokens,
      outputTokens: usage.output_tokens,
      ...(usage.cost !== undefined ? { costUsd: usage.cost } : {}),
      ...(Object.keys(usage).some((key) => !["input_tokens", "output_tokens", "cost"].includes(key))
        ? { raw: usage }
        : {}),
    },
    ...(root.provider !== undefined ? { metadata: { provider: root.provider } } : {}),
  };
}
