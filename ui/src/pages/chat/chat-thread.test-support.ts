import { projectAutomationCreationCards } from "./chat-automation-creation-projection.ts";
import { createRecordedQuestionProjector } from "./chat-recorded-questions.ts";
import { buildCachedChatItems } from "./chat-thread.ts";
import { compileTranscriptSearch } from "./chat-transcript-query.ts";
import { loadNoticeContent } from "./system-notice-kinds.ts";

await loadNoticeContent.preload();

type ChatItemsProps = Parameters<typeof buildCachedChatItems>[0];
export type CachedChatItemsProps = Omit<ChatItemsProps, "searchQuery"> & {
  searchQuery?: string | ChatItemsProps["searchQuery"];
};

export function createProps(overrides: Partial<CachedChatItemsProps> = {}): ChatItemsProps {
  return {
    paneId: "pane-a",
    sessionKey: "main",
    runId: null,
    messages: [],
    toolMessages: [],
    projectAutomations: projectAutomationCreationCards,
    projectQuestions: createRecordedQuestionProjector,
    streamSegments: [],
    stream: null,
    streamStartedAt: null,
    showToolCalls: true,
    canResend: true,
    ...overrides,
    searchQuery:
      typeof overrides.searchQuery === "string"
        ? compileTranscriptSearch(overrides.searchQuery)
        : overrides.searchQuery,
  };
}

export function buildItems(overrides: Partial<CachedChatItemsProps> = {}) {
  return buildCachedChatItems(createProps(overrides));
}

export function makeMessage(
  id: string,
  seq: number,
  fields: { role?: string; timestamp?: number; runId?: string; [key: string]: unknown } = {},
) {
  const { role = "assistant", timestamp = seq * 10, runId = "run-1", ...extra } = fields;
  return { role, content: id, timestamp, __openclaw: { id, seq, runId }, ...extra };
}
