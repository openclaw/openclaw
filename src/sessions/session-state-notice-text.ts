import { parseAgentSessionKey } from "./session-key-utils.js";

export const AMBIENT_SESSION_STATE_CONTEXT_KEY = "session-state:ambient";
export const AMBIENT_SESSION_STATE_BATCH_LIMIT = 20;

// Terse on purpose: this line lands in model prompts, possibly repeatedly across
// turns. Text must stay byte-stable per frozen watermark so queue dedupe holds,
// and the reconciliation call must be self-contained (explicit target sessionKey).
export function sessionStateNoticeText(targetSessionKey: string, lastSeenSequence: number): string {
  return `Session "${targetSessionKey}" changed (other actor). Reconcile before acting: session_status sessionKey "${targetSessionKey}" changesSince ${lastSeenSequence}. Reconcile silently and continue any authorized work. If there is no useful user-facing outcome or blocker, reply exactly NO_REPLY. Do not repeat this notice.`;
}

/** Decode only a complete line from the current producer, preserving status output readability. */
export function decodeSessionStateNoticeText(text: string) {
  const match =
    /^Session "(.+)" changed \(other actor\)\. Reconcile before acting: session_status sessionKey "\1" changesSince (\d+)\./u.exec(
      text,
    );
  const targetSessionKey = match?.[1];
  const lastSeenSequence = Number(match?.[2]);
  if (
    !targetSessionKey ||
    !Number.isSafeInteger(lastSeenSequence) ||
    sessionStateNoticeText(targetSessionKey, lastSeenSequence) !== text
  ) {
    return undefined;
  }
  return { targetSessionKey, lastSeenSequence };
}

/** Released notices have no dedicated source or display marker; recognize only complete producer lines. */
export function isLegacySessionStateNoticeText(text: string): boolean {
  return text
    .trim()
    .split("\n")
    .every((line) => {
      const match =
        /^Session "(agent:[^"\r\n]+)" changed \(other actor\)\. Reconcile before acting: session_status sessionKey "\1" changesSince \d+\.$/u.exec(
          line,
        );
      return match !== null && parseAgentSessionKey(match[1]) !== null;
    });
}
