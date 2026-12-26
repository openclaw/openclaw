import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import { hasRuntimeContextMarker } from "../../llm/types.js";
import { isOriginalVisibleUserInput } from "../../sessions/session-self-snooze.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import { resolveRequesterPrincipalKey } from "../requester-origin.js";

export type UserExcerptSource =
  | AgentMessage
  | { transcriptMessage: AgentMessage; timestampedExcerpt?: string };

function readMessage(source: UserExcerptSource): AgentMessage {
  return "role" in source ? source : source.transcriptMessage;
}

export function isQuotableUserMessage(
  message: AgentMessage,
  source: "current-turn" | "conversation-history" = "current-turn",
): message is PersistedUserTurnMessage {
  if (
    message.role !== "user" ||
    message.synthetic ||
    hasRuntimeContextMarker(message) ||
    !isOriginalVisibleUserInput(message)
  ) {
    return false;
  }
  const user: PersistedUserTurnMessage = message;
  const metadata = user["__openclaw"];
  return !(
    metadata?.widgetPrompt ||
    (metadata?.mirrorOrigin &&
      !(source === "conversation-history" && metadata.catalogSource === true) &&
      user.provenance?.kind !== "external_user" &&
      typeof metadata.upstreamUserText !== "string")
  );
}

function readAuthorKey(message: PersistedUserTurnMessage): unknown {
  const metadata = message["__openclaw"];
  return (
    resolveRequesterPrincipalKey({ requesterOrigin: metadata?.requesterOrigin }) ??
    metadata?.senderId
  );
}

export function selectLatestAuthorMessages(sources: readonly UserExcerptSource[]) {
  const authored = sources.flatMap((source) => {
    const message = readMessage(source);
    return isQuotableUserMessage(message) ? [{ source, author: readAuthorKey(message) }] : [];
  });
  const latest = authored.at(-1);
  return authored
    .flatMap(({ source, author }) => (author === latest?.author ? [source] : []))
    .toReversed();
}

// A quote that starts or ends inside a number would change the amount the person wrote.
function splitsNumber(text: string, start: number, end: number): boolean {
  return [start, end].some(
    (at) =>
      /\d\p{P}?$/u.test(text.slice(Math.max(0, at - 2), at)) &&
      /^\p{P}?\d/u.test(text.slice(at, at + 2)),
  );
}

export function hasExactUserMessageExcerpt(text: string, excerpt: string): boolean {
  if (!excerpt.trim()) {
    return false;
  }
  for (let at = text.indexOf(excerpt); at >= 0; at = text.indexOf(excerpt, at + 1)) {
    const prefix = text[at - 1] ?? "";
    const cutsNumberPrefix =
      (/^\d/u.test(excerpt) && /[-+−.]/u.test(prefix)) ||
      (/^\.\d/u.test(excerpt) && /[-+−]/u.test(prefix));
    if (!cutsNumberPrefix && !splitsNumber(text, at, at + excerpt.length)) {
      return true;
    }
  }
  return false;
}

export function captureUserMessageExcerptResolver(messages: readonly UserExcerptSource[]) {
  const timestamped = new Map<string, string>();
  const passages = messages.flatMap((source) => {
    const message = readMessage(source);
    if (!isQuotableUserMessage(message)) {
      return [];
    }
    const texts =
      typeof message.content === "string"
        ? [message.content]
        : message.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
    if (!("role" in source) && source.timestampedExcerpt && texts[0]) {
      timestamped.set(source.timestampedExcerpt, texts[0]);
    }
    return texts;
  });
  return (excerpt: string) => {
    if (!excerpt.trim()) {
      return undefined;
    }
    for (const passage of passages) {
      if (hasExactUserMessageExcerpt(passage, excerpt)) {
        return excerpt;
      }
    }
    const original = timestamped.get(excerpt);
    if (original !== undefined) {
      return original;
    }
    const separators = /(?:\s|(?<!\d)\p{P}|\p{P}(?!\d))+/gu;
    const needle = excerpt.replace(separators, "");
    if (!needle) {
      return undefined;
    }
    for (const passage of passages) {
      const plain = passage.replace(separators, "");
      if (!plain.includes(needle)) {
        continue;
      }
      const positions: number[] = [];
      let next = 0;
      for (const gap of passage.matchAll(separators)) {
        while (next < gap.index) {
          positions.push(next++);
        }
        next += gap[0].length;
      }
      while (next < passage.length) {
        positions.push(next++);
      }
      for (let at = plain.indexOf(needle); at >= 0; at = plain.indexOf(needle, at + 1)) {
        let start = positions[at]!;
        let end = positions[at + needle.length - 1]! + 1;
        if (splitsNumber(passage, start, end)) {
          continue;
        }
        if (/^\p{P}/u.test(excerpt.trimStart())) {
          start -= passage.slice(0, start).match(/\p{P}+$/u)?.[0].length ?? 0;
        }
        if (/\p{P}$/u.test(excerpt.trimEnd())) {
          end += passage.slice(end).match(/^\p{P}+/u)?.[0].length ?? 0;
        }
        return passage.slice(start, end);
      }
    }
    return undefined;
  };
}
