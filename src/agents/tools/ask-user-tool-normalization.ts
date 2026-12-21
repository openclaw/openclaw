import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
  QuestionOptionSchema,
  QuestionRequestQuestionSchema,
  type QuestionAnswers,
  type QuestionRecord,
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

export const REQUIRED_ACTION_READY_NOTE =
  "The user is ready for a fresh check of the required step. This is not proof of completion, authentication, or permission. Re-observe the original target through its owning tool. Continue the original task only if the prerequisite is actually satisfied; preserve completed progress and do not repeat completed or uncertain side effects. If still unresolved, report the remaining blocker without claiming success or repeating the handoff.";

export function formatAskUserAnswerLines(
  questions: readonly QuestionRequestQuestion[],
  answers: QuestionAnswers,
): string {
  return questions
    .map((question) => {
      const values = answers.answers[question.questionId] ?? [];
      return `${question.header}: ${values.length > 0 ? values.join(", ") : "(no answer)"}`;
    })
    .join("\n");
}

export function formatAskUserNoAnswerNote(status: "cancelled" | "expired" | "pending"): string {
  return status === "cancelled"
    ? "The question was cancelled; proceed with best judgment."
    : "No answer arrived; proceed with best judgment.";
}

export function formatRequiredActionNextAction(reason: "cancelled" | "expired" | "declined") {
  return reason === "declined"
    ? "Stop this task as requested. Preserve completed progress and report what remains undone. Do not retry the handoff."
    : "If this request is still active, continue independent authorized work. Keep dependent actions blocked. Report the missing prerequisite without bypassing it, repeating the handoff, or claiming it was satisfied.";
}

export function formatRestartedQuestionResult(record: QuestionRecord): string {
  const heading = "ask_user answer (question asked before the Gateway restarted):\n";
  const [question] = record.questions;
  if (
    record.questions.length === 1 &&
    question?.questionId === "required_action" &&
    question.isOther === false &&
    question.options.length === 2 &&
    question.options[0]?.label === REQUIRED_ACTION_READY &&
    question.options[1]?.label === REQUIRED_ACTION_STOP
  ) {
    if (
      record.status === "answered" &&
      record.answers?.answers.required_action?.[0] === REQUIRED_ACTION_READY
    ) {
      return heading + REQUIRED_ACTION_READY_NOTE;
    }
    const reason =
      record.status === "answered"
        ? "declined"
        : record.status === "cancelled"
          ? "cancelled"
          : "expired";
    return `${heading}The required manual step was ${reason}. ${formatRequiredActionNextAction(reason)}`;
  }
  return (
    heading +
    (record.status === "answered"
      ? formatAskUserAnswerLines(record.questions, record.answers ?? { answers: {} })
      : formatAskUserNoAnswerNote(record.status === "cancelled" ? "cancelled" : "expired"))
  );
}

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
      description: "Unique snake_case key.",
    },
    header: Type.String({
      minLength: 1,
      description: "Chip label, truncated to 12 chars.",
    }),
    question: {
      ...QuestionRequestQuestionSchema.properties.question,
      description: "Markdown question only; context first. Never request credentials in chat.",
    },
    options: Type.Array(QuestionOptionSchema, {
      minItems: 2,
      maxItems: 4,
      description: "Recommended first, suffix `(Recommended)`. Free-text answers included.",
    }),
    multiSelect: Type.Optional({
      ...QuestionRequestQuestionSchema.properties.multiSelect,
      description: "Select multiple options.",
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
        description: "Ask one question unless answers are needed together.",
      }),
    ),
    requiredAction: Type.Optional(
      Type.Object(
        {
          reason: Type.String({
            minLength: 1,
            maxLength: 500,
            description: "Blocker.",
          }),
          instructions: Type.String({
            minLength: 1,
            maxLength: 2000,
            description: "Action now; detailed steps first.",
          }),
          desktop: Type.Optional({
            ...QuestionRequestQuestionSchema.properties.desktop,
            description:
              "Exact selected desktop: host, observed nodeId/environmentId. Never guess. Opens view-only; human explicitly takes control.",
          }),
          url: Type.Optional({
            ...QuestionRequestQuestionSchema.properties.url,
            description: "Verified HTTP(S) step link.",
          }),
        },
        {
          additionalProperties: false,
          description:
            "Required human-only step; run waits. Verify the result before dependent work.",
        },
      ),
    ),
    timeoutSeconds: Type.Optional(
      Type.Integer({
        description: "Seconds; default 900, clamped 30–3600.",
      }),
    ),
  },
  { additionalProperties: false },
);
