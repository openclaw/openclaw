import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import { hasRuntimeContextMarker } from "../../llm/types.js";
import { isOriginalVisibleUserInput } from "../../sessions/session-self-snooze.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";

export function captureUserMessageExcerptResolver(messages: readonly AgentMessage[]) {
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
  return (excerpt: string) => {
    if (!excerpt.trim()) {
      return undefined;
    }
    if (passages.some((text) => text.includes(excerpt))) {
      return excerpt;
    }
    const separators = /[\p{P}\s]+/gu;
    const needle = excerpt.replace(separators, "");
    if (!needle) {
      return undefined;
    }
    for (const passage of passages) {
      let start = passage.replace(separators, "").indexOf(needle);
      if (start < 0) {
        continue;
      }
      let end = start + needle.length;
      for (const gap of passage.matchAll(separators)) {
        if (gap.index >= end) {
          break;
        }
        if (gap.index <= start) {
          start += gap[0].length;
        }
        end += gap[0].length;
      }
      if (/^\p{P}/u.test(excerpt.trimStart())) {
        start -= passage.slice(0, start).match(/\p{P}+$/u)?.[0].length ?? 0;
      }
      if (/\p{P}$/u.test(excerpt.trimEnd())) {
        end += passage.slice(end).match(/^\p{P}+/u)?.[0].length ?? 0;
      }
      return passage.slice(start, end);
    }
    return undefined;
  };
}
