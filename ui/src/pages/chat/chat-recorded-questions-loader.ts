import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { lazy, lazyModule } from "solid-js";
import { ignoreOptionalImportFailure, retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import type { ToolCard } from "../../lib/chat/chat-types.ts";
import { extractToolCardsCached } from "../../lib/chat/tool-cards.ts";

export type RecordedQuestionProjection =
  typeof import("./chat-recorded-questions.ts").createRecordedQuestionProjector;

export const ChatQuestionSummary = lazy(() => import("./components/chat-question-summary.tsx"), {
  export: "ChatQuestionSummary",
});

function keepPageOnFailure<T>(load: Promise<T>): Promise<T> {
  return load.catch((error: unknown) => {
    ignoreOptionalImportFailure(error);
    throw error;
  });
}

export const loadRecordedQuestions = lazyModule(async () => {
  const [{ createRecordedQuestionProjector }] = await Promise.all([
    keepPageOnFailure(import("./chat-recorded-questions.ts")),
    keepPageOnFailure(ChatQuestionSummary.preload()),
  ]);
  return createRecordedQuestionProjector;
});

export async function* recoverRecordedQuestions(): AsyncGenerator<
  RecordedQuestionProjection | undefined
> {
  try {
    yield await loadRecordedQuestions();
  } catch {
    yield undefined;
    const recovered = await retryControlUiImport(loadRecordedQuestions).catch(() => undefined);
    if (recovered) {
      yield recovered;
    }
  }
}

export const isFinishedQuestion = (card: ToolCard) =>
  card.outputText !== undefined &&
  (card.name === "ask_user" || card.name === "mcp__openclaw__ask_user");

export const hasFinishedQuestion = (message: unknown) =>
  isRecord(message) && extractToolCardsCached(message).some(isFinishedQuestion);
