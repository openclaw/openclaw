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
      // A handoff sizes and delivers long tool bodies stubbed, so one output cannot evict the goal.
      message = request.stubToolResults
        ? stubHandoffToolResult(projected, item.selection.entry.id)
        : projected;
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
  const cut = selectBoundedContextStart(
    history.map(({ message }) => message),
    request.maxBytes,
    undefined,
    measure,
  );
  // Rows before the cut that selectHandoff pins also hydrate when each fits alone: a fresh
  // thread's first user turn (the goal), the newest user turn and the newest reply with its
  // tool results. The suffix keeps its full allowance; the caller's selectHandoff packs them.
  const roleAt = (index: number) => history[index]?.message.role;
  const pins = [
    after === undefined ? history.findIndex(({ message }) => message.role === "user") : -1,
    history.findLastIndex(({ message }) => message.role === "user"),
    history.findLastIndex(({ message }) => message.role === "assistant"),
  ];
  const pinned = new Set<number>();
  for (const start of pins) {
    if (start < 0 || start >= cut || pinned.has(start)) {
      continue;
    }
    const unit = [start];
    while (roleAt(unit.at(-1)! + 1) === "toolResult" && unit.at(-1)! + 1 < cut) {
      unit.push(unit.at(-1)! + 1);
    }
    let bytes = 1;
    for (const index of unit) {
      bytes += measure(index).bytes + 1;
      if (bytes >= request.maxBytes) {
        break;
      }
    }
    if (bytes < request.maxBytes) {
      unit.forEach((index) => pinned.add(index));
    }
  }
  const summary = history.findLast(({ message }) => message.role === "compactionSummary");
  const omitted = history.slice(0, cut).filter((_, index) => !pinned.has(index));
  const kept = [
    ...[...pinned].toSorted((left, right) => left - right).map((index) => history[index]!),
    ...history.slice(cut),
  ];
  return {
    messages: kept.map(read),
    seed: {
      messageIds: kept.map(({ selection }) => selection.entry.id),
      // The newest summary is returned separately, so a fresh handoff counts it there.
      omittedCount: omitted.filter((item) => after !== undefined || item !== summary).length,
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
