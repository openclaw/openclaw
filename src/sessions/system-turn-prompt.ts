const SYSTEM_TURN_PROMPT_PREFIX = "[System]";

export function formatSystemTurnPrompt(body: string): string {
  const trimmedBody = body.trim();
  return trimmedBody.startsWith(SYSTEM_TURN_PROMPT_PREFIX)
    ? trimmedBody
    : `${SYSTEM_TURN_PROMPT_PREFIX} ${trimmedBody}`;
}
