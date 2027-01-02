import { safeParseJsonRecord } from "@openclaw/normalization-core";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { parseQuestion } from "../../app/question-prompt-parse.ts";
import { parseQuestionAnswers } from "../../app/question-prompt-submission.ts";
import type { QuestionPrompt } from "../../app/question-prompt.ts";
import type { ChatItem, RecordedQuestion } from "../../lib/chat/chat-types.ts";
import { extractTextCached } from "../../lib/chat/message-extract.ts";
import { extractToolCardsCached } from "../../lib/chat/tool-cards.ts";
import { isQuestionCard } from "./chat-recorded-questions-loader.ts";
import { isPendingSendMessage } from "./chat-thread-item-identity.ts";
import { rawMessageTimestamp } from "./chat-thread-items.ts";
import { transcriptRunId } from "./chat-thread-run-identity.ts";
import { terminalAnswer } from "./components/chat-question-summary.tsx";
import { steerTargetRunId } from "./stream-causal-boundary.ts";
import { buildToolStreamIdentity } from "./tool-stream-identity.ts";

export { ChatQuestionSummary } from "./components/chat-question-summary.tsx";

function readRecordedQuestion(args: unknown, text: string): RecordedQuestion | undefined {
  const asked = asOptionalRecord(args)?.questions;
  if (!Array.isArray(asked) || !asked.length || asked.length > 3) {
    return undefined;
  }
  const questions: RecordedQuestion["questions"] = [];
  for (const value of asked) {
    if (
      !isRecord(value) ||
      typeof value.id !== "string" ||
      typeof value.header !== "string" ||
      typeof value.question !== "string" ||
      value.isSecret
    ) {
      return undefined;
    }
    const header = truncateUtf16Safe(value.header.trim(), 12);
    const { id: questionId, question } = value;
    const parsed = parseQuestion({ questionId, header, question, options: [] });
    if (!parsed) {
      return undefined;
    }
    questions.push(parsed);
  }
  const payload = safeParseJsonRecord(text.slice(text.lastIndexOf("\n\n") + 2));
  const prompt = { questions, answeredElsewhere: false };
  if (payload?.status === "no_answer") {
    if (text.startsWith("No answer arrived")) {
      return { ...prompt, status: "expired" };
    }
    if (text.startsWith("The question was cancelled")) {
      return { ...prompt, status: "cancelled" };
    }
  }
  const answers = payload?.status === "answered" && parseQuestionAnswers(payload.answers);
  if (
    answers &&
    questions.length === Object.keys(answers.answers).length &&
    questions.every((q) => Object.hasOwn(answers.answers, q.questionId))
  ) {
    return { ...prompt, status: "answered", answers };
  }
  return undefined;
}

function identity({ runId, questions }: Pick<QuestionPrompt, "runId" | "questions">) {
  return JSON.stringify([runId, questions.map((q) => [q.questionId, q.header, q.question])]);
}

export function createRecordedQuestionProjector(
  prompts: readonly QuestionPrompt[] = [],
  matchesSearch?: (message: unknown) => boolean,
  firsts?: Map<string, unknown>,
) {
  type Call = { args: unknown; index: number; time: number | null };
  const calls = new Map<string, Call | null>();
  const replies = new Map<string, number>();
  const live = Map.groupBy(prompts.toReversed(), identity);
  const replaced = new Set<string>();

  function append(items: ChatItem[], message: unknown, index: number, role: string) {
    const cards = extractToolCardsCached(message);
    if (calls.size && role === "user" && !cards.length && !isPendingSendMessage(message)) {
      const kind = asOptionalRecord(asOptionalRecord(message)?.provenance)?.kind;
      const text = extractTextCached(message)?.trim();
      if (text && (!kind || kind === "external_user")) {
        replies.set(
          JSON.stringify([steerTargetRunId(message) ?? transcriptRunId(message), text]),
          index,
        );
      }
    }
    for (const card of cards) {
      const { callId, runId, args, outputText } = card;
      if (!callId || !isQuestionCard(card)) {
        continue;
      }
      const key = "question:recorded:" + buildToolStreamIdentity(runId ?? "", callId);
      if (firsts && !firsts.has(key)) {
        firsts.set(key, message);
      }
      const time = rawMessageTimestamp(message);
      if (args !== undefined) {
        calls.set(key, calls.has(key) ? null : { args, index, time });
      }
      if (!outputText || card.isError || card.outputTruncated) {
        continue;
      }
      const call = calls.get(key);
      if (!call) {
        continue;
      }
      const recorded = readRecordedQuestion(call.args, outputText);
      if (!recorded) {
        continue;
      }
      calls.set(key, null);
      const { questions } = recorded;
      const candidates = live.size ? live.get(identity({ runId, questions })) : undefined;
      let prompt = candidates?.at(-1);
      while (prompt && prompt.createdAtMs < (call.time ?? 0)) {
        candidates?.pop();
        prompt = candidates?.at(-1);
      }
      if (prompt && time !== null && prompt.createdAtMs <= time) {
        candidates?.pop();
        if (
          prompt.status !== "unavailable" &&
          !prompt.locallyExpired &&
          prompt.status !== "pending"
        ) {
          continue;
        }
        replaced.add(prompt.id);
      }
      const answer = questions.length === 1 && recorded.answers?.answers[questions[0]!.questionId];
      if (
        answer &&
        answer.length === 1 &&
        [runId, undefined].some(
          (owner) => (replies.get(JSON.stringify([owner, answer[0]])) ?? -1) > call.index,
        )
      ) {
        continue;
      }
      if (matchesSearch) {
        const content = questions
          .map((q) => `${q.question}\n${q.header}: ${terminalAnswer(recorded, q)}`)
          .join("\n");
        if (!matchesSearch({ role: "assistant", content })) {
          continue;
        }
      }
      items.push({
        kind: "question",
        key,
        questionId: `${runId ?? ""}:${callId}`,
        startedAt: time ?? 0,
        recorded,
      });
    }
  }
  return { append, replaced };
}
