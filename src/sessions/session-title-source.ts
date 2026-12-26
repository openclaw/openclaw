import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { INTERNAL_WAKE_TRANSCRIPT_PROMPTS } from "../auto-reply/heartbeat.js";
import { stripInboundMetadata } from "../auto-reply/reply/strip-inbound-meta.js";
import { resolveSkillCommandInvocation } from "../skills/discovery/chat-command-invocation.js";
import type { SkillCommandSpec } from "../skills/types.js";

export const SESSION_TITLE_SOURCE_MAX_CHARS = 1_000;
export const SESSION_TITLE_OPENING_MAX_CHARS = SESSION_TITLE_SOURCE_MAX_CHARS / 2;

export function resolveSessionTitleSource(
  message: string,
  skillCommands: SkillCommandSpec[] = [],
): string | null {
  const text = stripInboundMetadata(message).trim();
  const source = /^\/[\w-]+(?:@[\w]+)?(?:\s|$)/u.test(text)
    ? resolveSkillCommandInvocation({ commandBodyNormalized: text, skillCommands })?.args?.trim()
    : text;
  return boundedTitleSource(source);
}

export function resolveTaskTitleSource(task: string): string | null {
  return boundedTitleSource(stripInboundMetadata(task).trim());
}

function boundedTitleSource(source: string | undefined): string | null {
  if (
    !source ||
    Object.values(INTERNAL_WAKE_TRANSCRIPT_PROMPTS).some((prompt) => source === prompt)
  ) {
    return null;
  }
  return truncateUtf16Safe(source, SESSION_TITLE_SOURCE_MAX_CHARS);
}
