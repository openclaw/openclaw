import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import { hasRuntimeContextMarker } from "../../llm/types.js";
import { isOriginalVisibleUserInput } from "../../sessions/session-self-snooze.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";

export type UserExcerptSource =
  | AgentMessage
  | { transcriptMessage: AgentMessage; timestampedExcerpt?: string };

export function captureUserMessageExcerptResolver(
  messages: readonly UserExcerptSource[],
  match: "excerpt" | "whole" = "excerpt",
) {
  const timestamped = new Map<string, string>();
  const passages = messages.flatMap((source) => {
    const message = "role" in source ? source : source.transcriptMessage;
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
    const texts =
      typeof message.content === "string"
        ? [message.content]
        : message.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
    if (match === "whole" && Array.isArray(message.content) && message.content.length !== 1) {
      return [];
    }
    if (!("role" in source) && source.timestampedExcerpt && texts[0]) {
      timestamped.set(source.timestampedExcerpt, texts[0]);
    }
    return texts;
  });
  return (excerpt: string) => {
    if (!excerpt.trim()) {
      return undefined;
    }
    if (match === "whole") {
      return messages.length === 1 && passages[0] === excerpt ? excerpt : undefined;
    }
    if (passages.some((text) => text.includes(excerpt))) {
      return excerpt;
    }
    const original = timestamped.get(excerpt);
    if (original !== undefined) {
      return original;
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
