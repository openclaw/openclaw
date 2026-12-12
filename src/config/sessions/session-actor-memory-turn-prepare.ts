import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { createSessionActorMemoryEvents } from "./session-actor-memory-events.js";
import { createSessionActorMemoryMessages } from "./session-actor-memory-messages.js";
import type { SessionActorMemoryStorageContext } from "./session-actor-memory-storage-context.js";
import type { SessionActorMemoryTurnReads } from "./session-actor-memory-turn-contract.js";
import { prepareSessionTranscriptTurnEntry } from "./session-transcript-turn-state.js";
import type { SessionTurnPlan } from "./session-turn.types.js";
import { readMessageIdempotencyKey } from "./transcript-message-identity.js";

/** Canonical replay bytes stay with the selected actor when the hot replica cannot prepare. */
export function prepareSessionActorMemoryTurn(
  context: SessionActorMemoryStorageContext,
  input: SessionTurnPlan,
): SessionActorMemoryTurnReads["session.turn.prepare"]["output"] {
  const { state } = context;
  if (input.agentId !== context.agentId || input.sessionKey !== state.hot.target.sessionKey) {
    throw new Error("Turn preparation does not target this session actor");
  }
  const { resolveExpectedEntry } = prepareSessionTranscriptTurnEntry(input.options);
  const selected = state.hot.entry ? { entry: state.hot.entry } : undefined;
  const ownerSourceValidation = input.ownerSources?.length
    ? context.validateSources(input.ownerSources)
    : undefined;
  if (ownerSourceValidation?.refusedSource) {
    return { refusedOwnerSource: ownerSourceValidation.refusedSource };
  }
  const result = resolveExpectedEntry(selected)
    ? undefined
    : {
        appendedMessages: [],
        rejectedReason: "session-rebound" as const,
        sessionEntry: selected?.entry,
        sessionFile: input.options.sessionFile,
      };
  const events = createSessionActorMemoryEvents(context);
  const messages = createSessionActorMemoryMessages(context, events);
  return {
    ownerSourceValidation,
    result,
    messages: result
      ? []
      : input.options.messages.map((append) => {
          const key = readMessageIdempotencyKey(append.message);
          const existing = messages.findByKey(append);
          const messageId = existing?.id;
          // Preparation selects canonical bytes; the append owner checks live custody at commit.
          const pending = Boolean(
            isRecord(append.message) &&
            append.message.role === "user" &&
            key &&
            (state.pendingInputs.has(key) || input.custody?.idempotencyKey === key),
          );
          return {
            pending,
            existing:
              existing && typeof messageId === "string"
                ? { messageId, message: existing.message }
                : undefined,
          };
        }),
    coldArchive: undefined,
    version: events.version(),
  };
}
