import { logWarn } from "../logger.js";
import type { BackgroundPayloadsCommit } from "./background-result-payloads.js";

type AwaitingMessage = { sessionKey: string; record: () => Promise<BackgroundPayloadsCommit> };

const MAX_AWAITING_MESSAGES = 200;
const awaiting = new Set<AwaitingMessage>();

export function recordOnceSessionExists(message: AwaitingMessage): void {
  awaiting.add(message);
  for (const oldest of awaiting) {
    if (awaiting.size <= MAX_AWAITING_MESSAGES) {
      break;
    }
    awaiting.delete(oldest);
  }
}

export async function recordMessagesAwaitingSession(sessionKey: string): Promise<void> {
  const ready = [...awaiting].filter((message) => message.sessionKey === sessionKey);
  for (const message of ready) {
    awaiting.delete(message);
    try {
      const result = await message.record();
      const diagnostic = result.ok ? result.diagnostics : result.reason;
      if (diagnostic) {
        logWarn(`Sent message not added to the new conversation: ${diagnostic}`);
      }
    } catch (error) {
      logWarn(`Sent message not added to the new conversation: ${String(error)}`);
    }
  }
}
