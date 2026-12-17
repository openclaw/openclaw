import { historyLengthBeforeUser } from "./internal-runtime-context.js";

export const TOOL_FAILURE_INSTRUCTION =
  "Report unresolved tool failures and avoid claiming success for the work they block. If a retry confirms success, report that result.";

type UserTurnRecorder = {
  hasPersisted: () => boolean;
  getPersistedMessage?: () => { idempotencyKey?: string } | undefined;
  readonly message: { idempotencyKey?: string } | undefined;
};

export function persistedUserTurnKey(recorder: UserTurnRecorder | undefined): string | undefined {
  return recorder?.hasPersisted() === true
    ? (recorder.getPersistedMessage?.() ?? recorder.message)?.idempotencyKey
    : undefined;
}

export function turnHoldsToolFailureInstruction(
  messages: readonly unknown[],
  userIdempotencyKey: string | undefined,
): boolean {
  return messages
    .slice(historyLengthBeforeUser(messages, userIdempotencyKey))
    .some(
      (message) =>
        typeof message === "object" &&
        message !== null &&
        Reflect.get(message, "role") === "custom" &&
        Reflect.get(message, "content") === TOOL_FAILURE_INSTRUCTION,
    );
}
