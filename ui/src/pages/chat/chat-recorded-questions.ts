import { safeParseJsonRecord } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { parseQuestion } from "../../app/question-prompt-parse.ts";
import type { QuestionPrompt } from "../../app/question-prompt.ts";
import { t } from "../../i18n/index.ts";
import { registerChatQuestionPanelEnglish } from "../../i18n/locales/en-chat-question-panel.ts";
import type { ChatItem, RecordedQuestion, ToolCard } from "../../lib/chat/chat-types.ts";
import { extractTextCached } from "../../lib/chat/message-extract.ts";
import { extractToolCardsCached } from "../../lib/chat/tool-cards.ts";
import { isFinishedQuestion } from "./chat-recorded-questions-loader.ts";
import { rawMessageTimestamp } from "./chat-thread-items.ts";
import { safeNormalizeMessage } from "./chat-turn-boundary.ts";
import { questionOutcomeText } from "./components/chat-question-outcome.ts";

function readAskedQuestions(args: unknown): RecordedQuestion["questions"] {
  const asked = isRecord(args) && Array.isArray(args.questions) ? args.questions : [];
  return asked.flatMap((value) => {
    if (
      !isRecord(value) ||
      typeof value.id !== "string" ||
      typeof value.header !== "string" ||
      typeof value.question !== "string"
    ) {
      return [];
    }
    const { id: questionId, question } = value;
    const header = truncateUtf16Safe(value.header.trim(), 12);
    return parseQuestion({ questionId, header, question, options: [] }) ?? [];
  });
}

function readQuestionOutcome(
  text: string | undefined,
): Pick<RecordedQuestion, "status" | "answers"> | undefined {
  const payload = safeParseJsonRecord(text?.slice(text.lastIndexOf("\n\n") + 2) ?? "");
  if (payload?.status === "no_answer") {
    return text?.startsWith("No answer arrived")
      ? { status: "expired" }
      : text?.startsWith("The question was cancelled")
        ? { status: "cancelled" }
        : undefined;
  }
  const answers = isRecord(payload?.answers) ? payload.answers.answers : undefined;
  if (payload?.status !== "answered" || !isRecord(answers)) {
    return undefined;
  }
  const entries = Object.entries(answers).flatMap(([id, values]) =>
    Array.isArray(values) && values.every((value) => typeof value === "string")
      ? [[id, values] as const]
      : [],
  );
  return { status: "answered", answers: { answers: Object.fromEntries(entries) } };
}

function findAskUserCall(
  history: readonly unknown[],
  resultIndex: number,
  { callId, runId }: ToolCard,
) {
  if (!callId) {
    return undefined;
  }
  let found: { call: ToolCard; replies: unknown[] } | undefined;
  const replies: unknown[] = [];
  for (let index = resultIndex; index >= 0; index--) {
    const message = history[index];
    if (!isRecord(message)) {
      continue;
    }
    const cards = extractToolCardsCached(message);
    const call = cards.find(
      (card) => card.callId === callId && card.runId === runId && card.args !== undefined,
    );
    if (call) {
      if (found) {
        return undefined;
      }
      found = { call, replies: [...replies] };
      if (runId) {
        break;
      }
    }
    if (cards.length === 0 && safeNormalizeMessage(message)?.role === "user") {
      replies.push(extractTextCached(message)?.trim());
    }
  }
  return found;
}

export function createRecordedQuestionProjector(
  history: readonly unknown[],
  prompts: readonly QuestionPrompt[] = [],
  matchesSearch?: (message: unknown) => boolean,
) {
  const matched = new Set<string>();
  const replaced = new Set<string>();
  const project = (index: number): Extract<ChatItem, { kind: "question" }>[] =>
    extractToolCardsCached(history[index]).flatMap((result) => {
      const { callId, runId } = result;
      const outcome = isFinishedQuestion(result)
        ? readQuestionOutcome(result.outputText)
        : undefined;
      const asked = outcome && findAskUserCall(history, index, result);
      const questions = readAskedQuestions(asked?.call.args);
      if (!outcome || !asked || questions.length === 0) {
        return [];
      }
      const finishedAt = rawMessageTimestamp(history[index]);
      const live = prompts.find(
        (prompt) =>
          !matched.has(prompt.id) &&
          (!runId || !prompt.runId || prompt.runId === runId) &&
          (finishedAt === null || prompt.createdAtMs <= finishedAt) &&
          prompt.questions.length === questions.length &&
          prompt.questions.every(
            ({ questionId, question }, position) =>
              questionId === questions[position]?.questionId &&
              question === questions[position]?.question,
          ),
      );
      if (live) {
        matched.add(live.id);
        if (live.status !== "unavailable") {
          return [];
        }
        replaced.add(live.id);
      }
      const recorded: RecordedQuestion = { ...outcome, questions, answeredElsewhere: false };
      const answers = questions.flatMap(
        ({ questionId }) => outcome.answers?.answers[questionId] ?? [],
      );
      if (questions.length === 1 && answers.length === 1 && asked.replies.includes(answers[0])) {
        return [];
      }
      if (matchesSearch) {
        registerChatQuestionPanelEnglish();
        const content = questions
          .map(
            (question) =>
              `${question.question}\n${question.header}: ${questionOutcomeText(recorded, question, t)}`,
          )
          .join("\n");
        if (!matchesSearch({ role: "assistant", content })) {
          return [];
        }
      }
      const questionId = `${runId ?? ""}:${callId}`;
      return [
        {
          kind: "question",
          key: `question:recorded:${result.resultMessageId ?? questionId}`,
          questionId,
          startedAt: finishedAt ?? 0,
          recorded,
        },
      ];
    });
  return { project, replaced };
}
