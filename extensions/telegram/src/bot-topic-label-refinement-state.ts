import {
  resolveSessionTitleSource,
  SESSION_TITLE_SOURCE_MAX_CHARS,
} from "openclaw/plugin-sdk/reply-dispatch-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";

type SessionTitleSkillCommands = NonNullable<Parameters<typeof resolveSessionTitleSource>[1]>;

export type ConversationLabelRefinementState = {
  sessionId: string;
  lifecycleRevision?: string;
  generatedName: string;
  generatedNameRevision: number;
  /** Original Telegram-implicit title mirrored into displayName at initial naming. */
  implicitDisplayName?: string;
  remainingMessages: number;
  seenMessageIds?: string[];
  /** Bounded, approved task excerpts retained only until the refinement attempt. */
  approvedTasks?: string[];
};

export function resolveConversationLabelTaskSource(
  message: string,
  skillCommands: SessionTitleSkillCommands,
): string | null {
  const trimmed = message.trim();
  if (/^\/[^\s/]+\/\S*/u.test(trimmed)) {
    return truncateUtf16Safe(trimmed, SESSION_TITLE_SOURCE_MAX_CHARS);
  }
  return resolveSessionTitleSource(message, skillCommands);
}

/** Transport owners persist this result before inference, including a failed attempt. */
export function advanceConversationLabelRefinement(params: {
  state: ConversationLabelRefinementState | undefined;
  sessionId: string;
  lifecycleRevision?: string;
  currentName: string | undefined;
  currentNameRevision: number;
  messageId?: string;
  userMessage: string;
  skillCommands: SessionTitleSkillCommands;
}): ConversationLabelRefinementState | undefined {
  const { state } = params;
  if (
    !state ||
    state.sessionId !== params.sessionId ||
    state.lifecycleRevision !== params.lifecycleRevision ||
    state.generatedName !== params.currentName ||
    state.generatedNameRevision !== params.currentNameRevision ||
    state.remainingMessages <= 0 ||
    (params.messageId !== undefined && state.seenMessageIds?.includes(params.messageId)) ||
    !resolveConversationLabelTaskSource(params.userMessage, params.skillCommands)
  ) {
    return undefined;
  }
  const source = resolveConversationLabelTaskSource(params.userMessage, params.skillCommands)!;
  const remainingMessages = state.remainingMessages - 1;
  return {
    ...state,
    remainingMessages,
    approvedTasks:
      remainingMessages > 0
        ? [...(state.approvedTasks ?? []), truncateUtf16Safe(source, 150)].slice(-5)
        : [],
    ...(params.messageId
      ? { seenMessageIds: [...(state.seenMessageIds ?? []), params.messageId].slice(-8) }
      : {}),
  };
}

export function buildConversationLabelRefinementSource(
  state: ConversationLabelRefinementState,
  currentMessage: string,
): string {
  return truncateUtf16Safe(
    [...(state.approvedTasks ?? []), truncateUtf16Safe(currentMessage, 150)].join("\n"),
    SESSION_TITLE_SOURCE_MAX_CHARS,
  );
}
