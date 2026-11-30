import type { AgentMessage, SessionTreeEntry } from "@openclaw/agent-core";
import {
  iterateSessionContextEntries,
  projectSessionContextMessage,
} from "../../../packages/agent-core/src/harness/session/session.js";
import {
  handoffMessageBytes,
  stubHandoffToolResult,
} from "../../agents/harness/context-handoff.js";
import { selectBoundedContextStart } from "./session-bounded-context-selection.js";
import type {
  SessionContextSeedRequest,
  SessionTranscriptContextSnapshot,
} from "./session-history-read.types.js";

/** Native seed selection shares the model-view cut without changing full-fidelity readers. */
export function readSessionContextSeed<T extends SessionTreeEntry>(
  entries: readonly T[],
  request: SessionContextSeedRequest,
  readEntry: (entry: T) => SessionTreeEntry = (entry) => entry,
): Pick<SessionTranscriptContextSnapshot, "messages" | "seed"> {
  const selected = Array.from(iterateSessionContextEntries(entries)).flatMap((selection) => {
    const message = projectSessionContextMessage(selection);
    return message ? [{ selection, message }] : [];
  });
  const hydrated = new Map<(typeof selected)[number], AgentMessage>();
  const read = (item: (typeof selected)[number]): AgentMessage => {
    let message = hydrated.get(item);
    if (!message) {
      const projected = projectSessionContextMessage(item.selection, readEntry);
      if (!projected) {
        throw new Error("Session seed navigation disagrees with its message payload");
      }
      // Sized and delivered with long tool bodies stubbed, so one output cannot evict the goal.
      message = stubHandoffToolResult(projected, item.selection.entry.id);
      hydrated.set(item, message);
    }
    return message;
  };
  const isAdmitted = (message: AgentMessage) =>
    message.role === "user" &&
    Boolean(request.admittedKey) &&
    Reflect.get(message, "idempotencyKey") === request.admittedKey;
  const current = selected.findIndex(({ message }) => isAdmitted(message));
  const after = request.after;
  const history = (
    request.beforeAdmittedUser && current >= 0
      ? selected.slice(0, current)
      : selected.filter(({ message }) => !isAdmitted(message))
  ).filter(
    ({ message }) =>
      after === undefined ||
      (typeof message.timestamp === "string" ? Date.parse(message.timestamp) : message.timestamp) >
        after,
  );
  const measure = (index: number) => ({
    bytes: handoffMessageBytes(read(history[index]!)),
    tokens: 0,
  });
  // At most the fitting suffix plus its first overflowing row is hydrated here.
  const cutFor = (maxBytes: number) =>
    selectBoundedContextStart(
      history.map(({ message }) => message),
      maxBytes,
      undefined,
      measure,
    );
  let cut = cutFor(request.maxBytes);
  // A fresh thread keeps the first user turn (the goal) ahead of the newest suffix.
  const goal =
    after === undefined ? history.findIndex(({ message }) => message.role === "user") : -1;
  const goalBytes = goal >= 0 && cut > goal ? measure(goal).bytes : undefined;
  // Reserved at its real size whenever it fits; the selector then ranks it first.
  const keepGoal = goalBytes !== undefined && goalBytes + 1 < request.maxBytes;
  if (keepGoal) {
    cut = Math.max(goal + 1, cutFor(request.maxBytes - goalBytes - 1));
  }
  const summary = history.findLast(({ message }) => message.role === "compactionSummary");
  const omitted = history.slice(0, cut).filter((_, index) => !keepGoal || index !== goal);
  const kept = [...(keepGoal ? [history[goal]!] : []), ...history.slice(cut)];
  return {
    messages: kept.map(read),
    seed: {
      messageIds: kept.map(({ selection }) => selection.entry.id),
      omittedCount: omitted.length,
      // Entry ids are the messageIds sessions_history accepts.
      omittedIds: omitted.flatMap(({ selection, message }) =>
        message.role === "compactionSummary" ? [] : [selection.entry.id],
      ),
      ...(current >= 0 && request.beforeAdmittedUser
        ? { admittedUser: read(selected[current]!) }
        : {}),
      ...(summary ? { summary: read(summary) } : {}),
    },
  };
}
