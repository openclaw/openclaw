import { INTERNAL_WAKE_TRANSCRIPT_PROMPTS } from "../auto-reply/heartbeat.js";
import { stripInboundMetadata } from "../auto-reply/reply/strip-inbound-meta.js";
import { truncateSessionTitleInput } from "../shared/session-title-input.js";
import { resolveSkillCommandInvocation } from "../skills/discovery/chat-command-invocation.js";
import type { SkillCommandSpec } from "../skills/types.js";

export { SESSION_TITLE_SOURCE_MAX_CHARS } from "../shared/session-title-input.js";

export function resolveSessionTitleSource(
  message: string,
  skillCommands: SkillCommandSpec[] = [],
): string | null {
  const text = stripInboundMetadata(message).trim();
  const source = text.startsWith("/")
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
  return truncateSessionTitleInput(source) || null;
}
