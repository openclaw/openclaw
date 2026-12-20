import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
  QuestionOptionSchema,
  QuestionRequestQuestionSchema,
  type QuestionRequestQuestion,
} from "../../../packages/gateway-protocol/src/index.js";
import { questionShapeError } from "../../gateway/question-validation.js";
import { ToolInputError } from "./common.js";

export const DEFAULT_ASK_USER_TIMEOUT_SECONDS = 900;
export const REQUIRED_ACTION_READY = "Ready to recheck";
const REQUIRED_ACTION_STOP = "Stop this task";
export const QUESTION_RPC_GRACE_MS = 10_000;
const MIN_ASK_USER_TIMEOUT_SECONDS = 30;
const MAX_ASK_USER_TIMEOUT_SECONDS = 3600;

export type NormalizedAskUserParams = ReturnType<typeof normalizeAskUserParams>;

export function normalizeAskUserParams(value: unknown) {
  if (!Value.Check(AskUserToolSchema, value)) {
    throw new ToolInputError("ask_user arguments do not match the model-facing question contract");
  }
  const questions: QuestionRequestQuestion[] = [];
  const action = value.requiredAction;
  if (action) {
    if (value.questions) {
      throw new ToolInputError("ask_user accepts questions or requiredAction, not both");
    }
    if (!action.reason.trim() || !action.instructions.trim()) {
      throw new ToolInputError("requiredAction needs a specific blocker and supported manual step");
    }
    const source = action.desktop?.source;
    if (
      (source?.kind === "environment" && !source.environmentId.trim()) ||
      (source?.kind === "node" && !source.nodeId.trim())
    ) {
      throw new ToolInputError("requiredAction desktop needs an exact nonblank source ID");
    }
    questions.push({
      questionId: "required_action",
      header: "Manual step",
      question: [
        action.reason.trim(),
        action.instructions.trim(),
        ...(action.url ? [action.url] : []),
      ].join("\n\n"),
      ...(action.url ? { url: action.url } : {}),
      ...(action.desktop ? { desktop: action.desktop } : {}),
      options: [{ label: REQUIRED_ACTION_READY }, { label: REQUIRED_ACTION_STOP }],
      isOther: false,
    });
  } else {
    if (!value.questions) {
      throw new ToolInputError("ask_user requires questions or requiredAction");
    }
    questions.push(
      ...value.questions.map((question) => ({
        questionId: question.id.trim(),
        header: truncateUtf16Safe(question.header.trim(), 12),
        question: question.question.trim(),
        options: question.options.map((option) => ({
          label: option.label.trim(),
          ...(option.description?.trim() ? { description: option.description.trim() } : {}),
        })),
        ...(question.multiSelect === true ? { multiSelect: true } : {}),
        isOther: true,
      })),
    );
  }

  if (!questions.every((question) => Value.Check(QuestionRequestQuestionSchema, question))) {
    throw new ToolInputError("ask_user questions do not match the required question format");
  }
  if (
    questions.some(
      ({ header, options }) => !header || options.some(({ label }) => label.length > 64),
    )
  ) {
    throw new ToolInputError("ask_user questions exceed the model-facing display contract");
  }
  const semanticError = questionShapeError(questions, {
    allowPlainSecretQuestions: false,
    validateUrls: true,
  });
  if (semanticError) {
    throw new ToolInputError(semanticError);
  }

  return {
    questions,
    timeoutSeconds: normalizeQuestionTimeoutSeconds(value.timeoutSeconds),
    ...(action ? { requiredAction: true as const } : {}),
  };
}

export function normalizeQuestionTimeoutSeconds(rawTimeoutSeconds: unknown): number {
  if (
    rawTimeoutSeconds !== undefined &&
    (typeof rawTimeoutSeconds !== "number" ||
      !Number.isFinite(rawTimeoutSeconds) ||
      !Number.isInteger(rawTimeoutSeconds))
  ) {
    throw new ToolInputError("timeoutSeconds must be an integer");
  }
  return Math.min(
    MAX_ASK_USER_TIMEOUT_SECONDS,
    Math.max(MIN_ASK_USER_TIMEOUT_SECONDS, rawTimeoutSeconds ?? DEFAULT_ASK_USER_TIMEOUT_SECONDS),
  );
}

export function resolveQuestionTimeoutMs(rawTimeoutSeconds: unknown): number {
  return normalizeQuestionTimeoutSeconds(rawTimeoutSeconds) * 1_000 + QUESTION_RPC_GRACE_MS;
}

const AskUserQuestionSchema = Type.Object(
  {
    id: {
      ...QuestionRequestQuestionSchema.properties.questionId,
      description: "Unique snake_case answer key.",
    },
    header: Type.String({
      minLength: 1,
      description: "Short chip label; longer input is truncated to 12 characters.",
    }),
    question: {
      ...QuestionRequestQuestionSchema.properties.question,
      description:
        "The question only. Markdown is supported. Send context separately before asking. Never request credentials in chat.",
    },
    options: Type.Array(QuestionOptionSchema, {
      minItems: 2,
      maxItems: 4,
      description:
        "Put the recommended option first and suffix its label with `(Recommended)`. Free-text answers are automatically available.",
    }),
    multiSelect: Type.Optional({
      ...QuestionRequestQuestionSchema.properties.multiSelect,
      description: "Allow the user to select multiple options.",
    }),
  },
  { additionalProperties: false },
);

export const AskUserToolSchema = Type.Object(
  {
    questions: Type.Optional(
      Type.Array(AskUserQuestionSchema, {
        minItems: 1,
        maxItems: 3,
        description: "Ask one question at a time unless the answers are needed together.",
      }),
    ),
    requiredAction: Type.Optional(
      Type.Object(
        {
          reason: Type.String({
            minLength: 1,
            maxLength: 500,
            description: "What is blocking progress.",
          }),
          instructions: Type.String({
            minLength: 1,
            maxLength: 2000,
            description: "The action the user can take now. Send detailed steps separately first.",
          }),
          desktop: Type.Optional({
            ...QuestionRequestQuestionSchema.properties.desktop,
            description:
              "The exact already selected desktop for this required step: host, observed nodeId, or observed environmentId. Opens view-only; the human explicitly takes control. Never guess a target.",
          }),
          url: Type.Optional({
            ...QuestionRequestQuestionSchema.properties.url,
            description: "Verified HTTP(S) link to the step.",
          }),
        },
        {
          additionalProperties: false,
          description:
            "A necessary external action only the user can complete while the run waits, such as signing in. Verify the result before resuming dependent work.",
        },
      ),
    ),
    timeoutSeconds: Type.Optional(
      Type.Integer({
        description:
          "Maximum time to wait for a response in seconds. Defaults to 900, clamped to 30–3600.",
      }),
    ),
  },
  { additionalProperties: false },
);
