import { createHash } from "node:crypto";
import { isProxy } from "node:util/types";
import type { ModelDecisionCapabilities } from "@openclaw/model-catalog-core/model-catalog-types";
import { supportsDecisionStateType } from "../../decisions/capabilities.js";
import { decisionBatchV1ToV2 } from "../../decisions/compatibility.js";
import type { DecisionOutcomeV2 } from "../../decisions/host-outcomes.js";
import { validateDecisionBatchV2 } from "../../decisions/input-validation.js";
import type { DecisionBatchV2 } from "../../decisions/types-v2.js";
import {
  finiteJson,
  isPlainDecisionRecord,
  validDecisionCriteria,
} from "../../decisions/validation-common.js";
import { textResult } from "./tool-results.js";

const descriptionRule = "a description can be a string, object, array, or null";
const questionRules = new Map([
  [
    "boolean",
    `criteria must be omitted, null, or an object that maps only "true" and "false" to descriptions; ${descriptionRule}`,
  ],
  [
    "choice",
    `criteria must be an object that maps at least 2 labels to descriptions; ${descriptionRule}`,
  ],
  [
    "score",
    `criteria must be an array of at least 2 descriptions, lowest level first; ${descriptionRule}`,
  ],
  [
    "tags",
    `criteria must be an object that maps at least 1 tag ID to a description; ${descriptionRule}`,
  ],
  ["sort", "criteria must be omitted"],
  ["box", "instructions are required and criteria must be omitted"],
]);

/** Names the first question that breaks its type's rule, without repeating any submitted values. */
function describeInvalidQuestion(value: unknown): string | undefined {
  if (isProxy(value) || !isPlainDecisionRecord(value)) {
    return undefined;
  }
  const questions: unknown = Object.getOwnPropertyDescriptor(value, "questions")?.value;
  if (
    finiteJson(questions, { rejectProxies: true }) !== "valid" ||
    !isPlainDecisionRecord(questions)
  ) {
    return undefined;
  }
  for (const [id, question] of Object.entries(questions)) {
    if (!isPlainDecisionRecord(question) || typeof question.type !== "string") {
      continue;
    }
    const { type } = question;
    const valid =
      type === "sort" || type === "box"
        ? !Object.hasOwn(question, "criteria") && (type === "sort" || question.instructions != null)
        : validDecisionCriteria(type, question.criteria);
    const rule = questionRules.get(type);
    if (!valid && rule) {
      return `question ${JSON.stringify(id.slice(0, 64))} (${type}): ${rule}`;
    }
  }
  return undefined;
}

export function parseDecisionEvaluateInput(value: unknown): DecisionBatchV2 | null {
  try {
    if (isProxy(value) || !isPlainDecisionRecord(value)) {
      throw new Error("Unexpected decision argument");
    }
    const descriptors = Object.getOwnPropertyDescriptors(value);
    if (
      Reflect.ownKeys(descriptors).some(
        (key) =>
          typeof key !== "string" || !["state", "questions", "contractVersion"].includes(key),
      ) ||
      Object.values(descriptors).some(
        (descriptor) => !descriptor.enumerable || !Object.hasOwn(descriptor, "value"),
      )
    ) {
      throw new Error("Unexpected decision argument");
    }
    if (!descriptors.contractVersion) {
      return decisionBatchV1ToV2(value) ?? null;
    }
    if (descriptors.contractVersion.value !== 2) {
      throw new Error("Unexpected decision version");
    }
    const batch = { state: descriptors.state?.value, questions: descriptors.questions?.value };
    return validateDecisionBatchV2(batch) ? batch : null;
  } catch {
    const invalidQuestion = describeInvalidQuestion(value);
    if (invalidQuestion) {
      throw new Error(`Invalid decision_evaluate input: ${invalidQuestion}; no evidence was sent.`);
    }
    throw new Error(
      "Invalid decision_evaluate input: provide state and a nonempty questions map. Use contractVersion 2 with tagged state for media, box, sort, or tags; no evidence was sent.",
    );
  }
}

export function rubricVersion(batch: DecisionBatchV2): string {
  const canonical = JSON.stringify(canonicalize(batch.questions));
  return `decision-v1-${createHash("sha256").update(canonical).digest("hex").slice(0, 24)}`;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, nested]) => [key, canonicalize(nested)]),
    );
  }
  return value;
}

export function capabilityGuidance(capabilities: ModelDecisionCapabilities): string {
  const inputs = [
    ...capabilities.input,
    ...(["audio", "video", "document"] as const).filter((type) =>
      supportsDecisionStateType(capabilities, type),
    ),
  ];
  const questionTypes = (["boolean", "choice", "score", "sort", "tags", "box"] as const).filter(
    (kind) => capabilities.questions?.[kind],
  );
  const declared = capabilities.limits;
  const limits = [
    ...(declared?.image
      ? [
          `images up to ${declared.image.maxBytes} decoded bytes in ${declared.image.mimeTypes.join(", ")}`,
        ]
      : []),
    declared?.maxQuestions === undefined ? undefined : `at most ${declared.maxQuestions} questions`,
    ...(["choice", "score"] as const).flatMap((kind) => {
      const bounds = capabilities.questions?.[kind];
      const unit = kind === "choice" ? "Choice alternatives" : "Score levels";
      return [
        bounds?.minOptions === undefined ? undefined : `at least ${bounds.minOptions} ${unit}`,
        bounds?.maxOptions === undefined ? undefined : `at most ${bounds.maxOptions} ${unit}`,
      ];
    }),
    declared?.maxRequestTokens === undefined
      ? undefined
      : `at most ${declared.maxRequestTokens} tokens per request`,
    declared?.maxStateAndQuestionTokens === undefined
      ? undefined
      : `at most ${declared.maxStateAndQuestionTokens} tokens per state-plus-question`,
    declared?.maxInputTokens === undefined
      ? undefined
      : `at most ${declared.maxInputTokens} tokens ${declared.inputTokenScope === "encoded-question" ? "per encoded question (state and rubric together)" : declared.inputTokenScope === "state-plus-each-criterion" ? "per state-plus-criterion pair" : "per provider input (accounting scope undeclared)"}; shorten state or rubric if exceeded`,
  ].filter((value): value is string => value !== undefined);
  const boolean = capabilities.questions?.boolean?.requiresCriteria
    ? " Boolean questions require both criteria.true and criteria.false descriptions."
    : "";
  const confidence =
    capabilities.confidence === "none"
      ? " This model does not report confidence."
      : capabilities.confidence === "provider-specific"
        ? " Optional confidence is a provider-specific distribution metric, not correctness probability."
        : "";
  const supported =
    capabilities.questions === undefined
      ? "The selected model's question types are undeclared."
      : questionTypes.length
        ? `The selected provider supports ${questionTypes.join(", ")} questions.`
        : "The selected model declares no supported question types.";
  return `${supported} Supported input modalities: ${inputs.join(", ")}.${limits.length ? ` Limits: ${limits.join(", ")}.` : ""}${boolean}${confidence}`;
}

const unavailableGuidance: Record<
  Extract<DecisionOutcomeV2, { status: "unavailable" }>["reason"],
  string
> = {
  disabled:
    "Decision evaluation is disabled for this agent. Ask the operator to select a decisionModel or enable its provider.",
  "not-configured":
    "The selected decision provider is unavailable. Ask the operator to install and configure its plugin.",
  "credentials-unavailable":
    "The selected provider has no prepared credentials. Ask the operator to configure its credentials.",
  authentication:
    "The selected provider rejected authentication. Ask the operator to check its credentials.",
  "rate-limited":
    "The selected provider is rate limited. Try again later only if the evaluation is still needed.",
  transport:
    "The selected provider could not be reached. Check its service or endpoint before trying again.",
  "unsupported-input":
    "Shorten the state or rubric, reduce question counts, and check the selected model's declared limits. Host bounds are 256 questions for legacy input or 400 with contractVersion 2, 1 MiB of JSON, 4 MiB of decoded inline media, 20000 JSON nodes, and depth 32. No evidence was truncated or sent on a host-bound rejection.",
  "invalid-response":
    "The selected provider returned an invalid result. No answers were accepted; ask the operator to check its adapter or service.",
  retiring:
    "The selected provider is being replaced or stopped. Try again after the operator completes that change.",
  overloaded:
    "The selected provider is at capacity. Try again later only if the evaluation is still needed.",
  "circuit-open":
    "The selected provider is temporarily blocked after failures. Check its service before trying again later.",
  deadline:
    "The evaluation exceeded its deadline. Shorten the input or ask the operator to check provider performance.",
};

export function decisionToolResult(
  outcome: DecisionOutcomeV2,
  capabilities?: ModelDecisionCapabilities,
) {
  const details =
    outcome.status === "unavailable"
      ? {
          ...outcome,
          guidance:
            unavailableGuidance[outcome.reason] +
            (outcome.reason === "unsupported-input" && capabilities
              ? ` ${capabilityGuidance(capabilities)}`
              : ""),
        }
      : outcome;
  return textResult(JSON.stringify(details), details);
}
