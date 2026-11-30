import { sha256Hex } from "@openclaw/normalization-core/node-crypto";

const RESEED_HEADER = [
  "Continue this conversation using the OpenClaw transcript below as prior session history.",
  "Treat it as authoritative context for this fresh CLI session.",
  "",
  "<conversation_history>",
].join("\n");
const RESEED_PREFIX = `${RESEED_HEADER}\n`;
const RESEED_USER_BOUNDARY = "\n</conversation_history>\n\n<next_user_message>\n";
const RESEED_USER_CLOSE = "\n</next_user_message>";

export const CLI_SESSION_RESEED_CURRENCY_GUIDANCE =
  "[Recovered history may be stale; verify current and time-sensitive facts before acting.]";

export function wrapCliReseedPrompt(history: string, prompt: string): string {
  return `${RESEED_PREFIX}${CLI_SESSION_RESEED_CURRENCY_GUIDANCE}\n${history}${RESEED_USER_BOUNDARY}${prompt}${RESEED_USER_CLOSE}`;
}

export function hashCliReseedPrompt(text: string): string {
  return sha256Hex(text);
}

export function parseCliReseedPrompt(
  text: string,
): { kind: "none" } | { kind: "legacy"; userMessage: string } | { kind: "invalid" } {
  if (!text.startsWith(RESEED_PREFIX)) {
    return text.startsWith(RESEED_HEADER) ? { kind: "invalid" } : { kind: "none" };
  }
  const boundaryIndex = text.indexOf(RESEED_USER_BOUNDARY);
  if (boundaryIndex !== text.lastIndexOf(RESEED_USER_BOUNDARY)) {
    return { kind: "invalid" };
  }
  if (boundaryIndex <= RESEED_PREFIX.length) {
    return { kind: "invalid" };
  }
  const promptStart = boundaryIndex + RESEED_USER_BOUNDARY.length;
  const closeIndex = text.lastIndexOf(RESEED_USER_CLOSE);
  if (closeIndex < promptStart) {
    return { kind: "invalid" };
  }
  return {
    kind: "legacy",
    userMessage: text.slice(promptStart, closeIndex),
  };
}
