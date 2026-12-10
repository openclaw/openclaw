import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import { hasRuntimeContextMarker } from "../../llm/types.js";
import { isOriginalVisibleUserInput } from "../../sessions/session-self-snooze.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";

export function captureUserMessageExcerptMatcher(messages: readonly AgentMessage[]) {
  const passages = messages.flatMap((message) => {
    if (
      message.role !== "user" ||
      message.synthetic ||
      hasRuntimeContextMarker(message) ||
      !isOriginalVisibleUserInput(message)
    ) {
      return [];
    }
    const user: PersistedUserTurnMessage = message;
    const metadata = user["__openclaw"];
    if (
      metadata?.widgetPrompt ||
      (metadata?.mirrorOrigin &&
        user.provenance?.kind !== "external_user" &&
        typeof metadata.upstreamUserText !== "string")
    ) {
      return [];
    }
    return typeof message.content === "string"
      ? [message.content]
      : message.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
  });
  return (excerpt: string) =>
    excerpt.trim().length > 0 && passages.some((text) => text.includes(excerpt));
}
