// Slack-private ask_user button envelope and resolution feedback.
import { questionGatewayRuntime } from "openclaw/plugin-sdk/question-gateway-runtime";
import { SLACK_BUTTON_VALUE_MAX } from "./presentation.js";

const SLACK_QUESTION_VALUE_PREFIX = "slq1:";
const QUESTION_RECORD_ID_PATTERN = /^ask_[a-f0-9]{32}$/u;

type SlackQuestionAction = {
  questionId: string;
  optionIndex: number;
};

export function encodeSlackQuestionAction(action: SlackQuestionAction): string | undefined {
  if (
    !QUESTION_RECORD_ID_PATTERN.test(action.questionId) ||
    !Number.isInteger(action.optionIndex) ||
    action.optionIndex < 0 ||
    action.optionIndex > 3
  ) {
    return undefined;
  }
  return `${SLACK_QUESTION_VALUE_PREFIX}${action.questionId}:${action.optionIndex}`;
}

export function decodeSlackQuestionAction(value: unknown): SlackQuestionAction | null {
  if (typeof value !== "string" || value.length > SLACK_BUTTON_VALUE_MAX) {
    return null;
  }
  const match = /^slq1:(ask_[a-f0-9]{32}):([0-3])$/u.exec(value);
  return match?.[1] && match[2] ? { questionId: match[1], optionIndex: Number(match[2]) } : null;
}

type ResolveQuestionParams = Parameters<typeof questionGatewayRuntime.resolveOption>[0];

export async function resolveSlackQuestionAction(params: {
  action: SlackQuestionAction;
  cfg: ResolveQuestionParams["cfg"];
  accountId: string;
  userId: string;
  respond: (text: string) => Promise<void>;
}): Promise<void> {
  let result:
    | Awaited<ReturnType<typeof questionGatewayRuntime.resolveOption>>
    | { status: "denied" };
  try {
    result = await questionGatewayRuntime.resolveOption({
      cfg: params.cfg,
      questionId: params.action.questionId,
      optionIndex: params.action.optionIndex,
      version: 2,
      caller: { channelId: "slack", accountId: params.accountId, senderId: params.userId },
      clientDisplayName: `Slack question (${params.accountId})`,
    });
  } catch {
    await params.respond("Could not submit this answer.").catch(() => {});
    return;
  }
  await params
    .respond(
      result.status === "answered"
        ? "Answer submitted."
        : result.status === "denied"
          ? "Only the person who started this turn can answer this question."
          : "This question was already answered.",
    )
    .catch(() => {});
}
