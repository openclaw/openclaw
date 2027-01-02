import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { lazy, lazyModule } from "solid-js";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import type { ToolCard } from "../../lib/chat/chat-types.ts";
import { extractToolCardsCached } from "../../lib/chat/tool-cards.ts";
import { createContentReader } from "./system-notice-kinds.ts";

export const ChatQuestionSummary = lazy(
  () => retryControlUiImport(() => import("./components/chat-question-summary.tsx")),
  { export: "ChatQuestionSummary" },
);

export const loadRecordedQuestions = lazyModule(async () => {
  const [questions] = await Promise.all([
    retryControlUiImport(() => import("./chat-recorded-questions.ts")),
    ChatQuestionSummary.preload(),
  ]);
  return questions;
});

export const readRecordedQuestions = createContentReader(loadRecordedQuestions);

export const isFinishedQuestion = (card: ToolCard) =>
  card.outputText !== undefined &&
  (card.name === "ask_user" || card.name === "mcp__openclaw__ask_user");

export const hasFinishedQuestion = (message: unknown) =>
  isRecord(message) && extractToolCardsCached(message).some(isFinishedQuestion);
