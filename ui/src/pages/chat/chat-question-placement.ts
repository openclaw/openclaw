import { safeParseJsonRecord } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { QUESTION_COMPOSER_REPLACEMENT } from "../../../../src/shared/question-composer-replacement.js";
import { parseQuestion } from "../../app/question-prompt-parse.ts";
import type { QuestionPrompt } from "../../app/question-prompt.ts";
import { t } from "../../i18n/index.ts";
import { registerChatQuestionPanelEnglish } from "../../i18n/locales/en-chat-question-panel.ts";
import type { ChatItem, RecordedQuestion, ToolCard } from "../../lib/chat/chat-types.ts";
import { extractTextCached } from "../../lib/chat/message-extract.ts";
import { extractToolCardsCached } from "../../lib/chat/tool-cards.ts";
import {
  rawMessageTimestamp,
  type ChatProjection,
  type TurnInsertionBounds,
} from "./chat-thread-items.ts";
import { safeNormalizeMessage } from "./chat-turn-boundary.ts";
import { questionOutcomeText } from "./components/chat-question-outcome.ts";
import { createTranscriptMemo } from "./components/chat-transcript-memo.ts";

const indexes = createTranscriptMemo<ReadonlyMap<string, QuestionPrompt>>();
const emptyIndex: ReadonlyMap<string, QuestionPrompt> = new Map();

export function indexQuestionPrompts(prompts: readonly QuestionPrompt[] | undefined) {
  return prompts
    ? indexes(prompts, [], () => new Map(prompts.map((prompt) => [prompt.id, prompt])))
    : emptyIndex;
}

export function projectResolvedQuestionPrompts(
  prompts: readonly QuestionPrompt[] | undefined,
  resolveBounds: (runId: string) => TurnInsertionBounds | undefined,
): ChatProjection[] {
  return (prompts ?? []).flatMap((prompt) =>
    prompt.status === "pending" ||
    prompt.resolvedBy === "plain-text" ||
    prompt.resolvedBy === QUESTION_COMPOSER_REPLACEMENT
      ? []
      : [
          {
            item: {
              kind: "question",
              key: `question:${prompt.id}`,
              questionId: prompt.id,
              startedAt: prompt.createdAtMs,
            },
            bounds: prompt.runId ? resolveBounds(prompt.runId) : undefined,
          },
        ],
  );
}

const isAskUserCard = (card: ToolCard) =>
  card.name === "ask_user" || card.name === "mcp__openclaw__ask_user";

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
    const options = (Array.isArray(value.options) ? value.options : []).flatMap((option) =>
      isRecord(option) && typeof option.label === "string" ? [{ label: option.label }] : [],
    );
    return parseQuestion({ questionId, header, question, options }) ?? [];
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

function findAskUserCall(history: readonly unknown[], resultIndex: number, callId: string) {
  const replies: string[] = [];
  for (let index = resultIndex; index >= 0; index--) {
    const message = history[index];
    const cards = extractToolCardsCached(message);
    const call = cards.find((card) => card.callId === callId && card.args !== undefined);
    if (call) {
      return { call, replies };
    }
    if (cards.length === 0 && safeNormalizeMessage(message)?.role === "user") {
      replies.push(extractTextCached(message) ?? "");
    }
  }
  return undefined;
}

function replyShowsAnswers(
  reply: string,
  { questions, answers }: Pick<RecordedQuestion, "questions" | "answers">,
): boolean {
  const lines = reply.split("\n");
  const values = lines.map((line) => line.replace(/^[^:=-]+[:=-]/u, ""));
  const typed = new Set(
    [
      reply,
      ...lines,
      ...values,
      ...[...lines, ...values].flatMap((line) => line.split(/[,;]/u)),
    ].map((part) => part.trim().toLowerCase()),
  );
  return questions.every(({ questionId, options }) => {
    const answered = answers?.answers[questionId] ?? [];
    return (
      answered.length > 0 &&
      answered.every((answer) => {
        const value = answer.trim().toLowerCase();
        const option = options.findIndex(({ label }) => label === answer);
        return (
          typed.has(value) ||
          (option >= 0 &&
            (typed.has(String(option + 1)) || typed.has(value.replace(/\s+\(recommended\)$/u, ""))))
        );
      })
    );
  });
}

export function createRecordedQuestionProjector(
  history: readonly unknown[],
  prompts: readonly QuestionPrompt[] = [],
  matchesSearch?: (message: unknown) => boolean,
) {
  const shownLive = new Set<string>();
  return (index: number): Extract<ChatItem, { kind: "question" }>[] =>
    extractToolCardsCached(history[index]).flatMap((result) => {
      const { callId, runId } = result;
      const outcome = isAskUserCard(result) ? readQuestionOutcome(result.outputText) : undefined;
      const asked = outcome && callId ? findAskUserCall(history, index, callId) : undefined;
      const questions = readAskedQuestions(asked?.call.args);
      if (!outcome || !asked || questions.length === 0) {
        return [];
      }
      const finishedAt = rawMessageTimestamp(history[index]);
      const live = prompts.find(
        (prompt) =>
          !shownLive.has(prompt.id) &&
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
        shownLive.add(live.id);
        return [];
      }
      const recorded: RecordedQuestion = { ...outcome, questions, answeredElsewhere: false };
      if (
        outcome.status === "answered" &&
        asked.replies.some((reply) => replyShowsAnswers(reply, recorded))
      ) {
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
}
