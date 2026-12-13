import type {
  ReplyOperation,
  SessionControllerEntry,
  SessionControllerInput,
} from "../sessions/session-controller.contracts.js";
import { inputMatchesSessionId } from "../sessions/session-controller.lifecycle-projections.js";
import {
  findSessionControllerEntries,
  getSessionControllerEntryForOperation,
  resolveReplyRunForCurrentSessionId,
} from "../sessions/session-controller.state.js";
import type { SessionWatchdogSnapshot } from "../sessions/session-controller.watchdog-state.js";
import type { DiagnosticSessionActivitySnapshot } from "./diagnostic-run-activity-snapshot.js";

/** Logical aliases may span physical stores; diagnostic IDs never select an ambiguous owner. */
export function captureDiagnosticSessionOperation(params: {
  sessionId?: string;
  sessionKey?: string;
}) {
  const session = params.sessionId
    ? resolveReplyRunForCurrentSessionId(params.sessionId)
    : undefined;
  const keyed = params.sessionKey
    ? findSessionControllerEntries(params.sessionKey).flatMap((entry) =>
        entry.active ? [entry.active] : [],
      )
    : undefined;
  return params.sessionId
    ? session?.kind === "one" &&
      (!keyed || keyed.some((operation) => operation === session.operation))
      ? session.operation
      : undefined
    : keyed?.length === 1
      ? keyed[0]
      : undefined;
}

/** The warned session's own controller: its operation's owner, else the key's only owner.
 * Physical stores can share a key, so an ambiguous key names no controller. */
export function resolveDiagnosticControllerEntry(
  operation: ReplyOperation | undefined,
  sessionKey: string | undefined,
): SessionControllerEntry | undefined {
  if (operation) {
    return getSessionControllerEntryForOperation(operation);
  }
  const entries = sessionKey ? findSessionControllerEntries(sessionKey) : [];
  return entries.length === 1 ? entries[0] : undefined;
}

/** Names how long the warned session's oldest unselected input has waited and the selector's
 * last refusal. One controller can hold inputs and turns of several session incarnations, so
 * every printed value must belong to the warned session id; other values are left out. */
export function describeMailboxWait(
  entry: SessionControllerEntry | undefined,
  sessionId: string | undefined,
  minWaitMs: number,
  now: number,
): string | undefined {
  const owned = (input: SessionControllerInput) =>
    !sessionId || (input.source !== undefined && inputMatchesSessionId(input, sessionId));
  let oldest: { input: SessionControllerInput; enqueuedAt: number } | undefined;
  for (const input of entry?.mailbox?.entries ?? []) {
    const enqueuedAt = input.source?.enqueuedAt;
    if (
      input.phase === "waiting" &&
      !input.claim &&
      enqueuedAt !== undefined &&
      owned(input) &&
      (!oldest || enqueuedAt < oldest.enqueuedAt)
    ) {
      oldest = { input, enqueuedAt };
    }
  }
  const waitMs = oldest ? now - oldest.enqueuedAt : 0;
  if (!entry || !oldest || waitMs < minWaitMs) {
    return undefined;
  }
  const refusal = entry.mailbox?.selectionRefusal;
  const active =
    entry.active && (!sessionId || entry.active.hasOwnedSessionId(sessionId))
      ? entry.active
      : undefined;
  const seconds = (ms: number) => `${Math.round(Math.max(0, ms) / 1000)}s`;
  return [
    `mailboxWait=${seconds(waitMs)}`,
    // A refusal of another session's input still holds this one back; its reason is not this session's.
    `mailboxBlocker=${!refusal ? "none" : owned(refusal.input) ? refusal.reason : "other-input"}`,
    ...(active
      ? [
          `activeOperationPhase=${active.phase}`,
          `activeOperationAge=${seconds(now - active.startedAtMs)}`,
        ]
      : []),
  ].join(" ");
}

/** Diagnostic events may be disabled, delayed or dropped; progress comes from the owner. */
export function projectControllerDiagnosticActivity(
  state: SessionWatchdogSnapshot,
  now: number,
): DiagnosticSessionActivitySnapshot {
  if (!state.current) {
    return {};
  }
  let admission: DiagnosticSessionActivitySnapshot["admission"];
  for (const wait of state.waits) {
    admission ??= wait.admission;
  }
  const oldestTool = state.tools.reduce<SessionWatchdogSnapshot["tools"][number] | undefined>(
    (oldest, tool) => (!oldest || tool.startedAtMs < oldest.startedAtMs ? tool : oldest),
    undefined,
  );
  const deadline = (kind: "backend" | "retry") => {
    const values = state.waits
      .filter((wait) => wait.kind === kind && wait.deadlineAtMs !== undefined)
      .map((wait) => wait.deadlineAtMs!);
    return values.length ? Math.max(...values) : undefined;
  };
  const explicitToolDeadlines = state.tools
    .filter((tool) => tool.explicitDeadlineAtMs !== undefined)
    .map((tool) => tool.deadlineAtMs);
  const requestTimeouts = (state.requests ?? [])
    .map((request) => request.requestTimeoutMs)
    .filter((timeout): timeout is number => timeout !== undefined);
  return {
    hasActiveEmbeddedRun: state.hasActiveAttempt || undefined,
    activeWorkKind: oldestTool
      ? "tool_call"
      : state.requests?.length
        ? "model_call"
        : state.hasActiveAttempt
          ? "embedded_run"
          : undefined,
    activeModelCallRequestTimeoutMs: requestTimeouts.length
      ? Math.max(...requestTimeouts)
      : undefined,
    lastProgressAgeMs: Math.max(0, now - state.semanticProgressAtMs),
    lastProgressReason: state.lastProgressReason,
    admission,
    activeToolName: oldestTool?.toolName,
    activeToolCallId: oldestTool?.toolCallId,
    activeToolAgeMs: oldestTool ? Math.max(0, now - oldestTool.startedAtMs) : undefined,
    activeToolDeadlineAtMs: explicitToolDeadlines.length
      ? Math.max(...explicitToolDeadlines)
      : undefined,
    activeBackendLivenessDeadlineAtMs: deadline("backend"),
    activeRetryWaitDeadlineAtMs: deadline("retry"),
  };
}
