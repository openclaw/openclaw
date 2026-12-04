import type { GatewaySessionRow } from "../../api/types.ts";
import type { SessionLinkTarget } from "../../components/markdown-session-links.ts";
import { readVisibleTime } from "../../lib/reactive/visible-clock.ts";
import { sessionRowAttention } from "../../lib/session-attention.ts";
import { resolveSessionDisplayName } from "../../lib/session-display.ts";
import type { SessionProgressCardRuntime } from "../../lib/session-progress-runtime.ts";
import { isSessionRunStateActive } from "../../lib/session-run-state.ts";
import {
  isSessionKeyAddressable,
  resolveSessionPreferredFace,
  sessionNavigationTarget,
} from "../../lib/sessions/route-navigation.ts";
import {
  areUiSessionKeysEquivalent,
  isDashboardSessionKey,
  parseAgentSessionKey,
  resolveUiSessionNavigationParentKey,
} from "../../lib/sessions/session-key.ts";
import { pendingSessionsYield, readHandoffDisplay } from "./chat-sessions-yield.ts";
import {
  endedWithoutFinishing,
  isSubagentsPanelSession,
  isUnfinishedSubagent,
  spawnedSubagentsRenderKey,
  type SubagentRoster,
} from "./chat-spawned-subagent.ts";

export type ChatSubagentWait = {
  /** The persisted end of the parent’s latest turn, independent of loaded history. */
  startedAt: number;
  /** The handed-off run, so the wait stays that run's live status. */
  runId?: string;
  /** Unfinished direct subagents; 0 until the pane's own child query has answered. */
  runningCount: number;
  /** Unfinished child sessions that are not subagents. */
  sessionCount?: number;
  /** Every child session the handoff waits on, named on the waiting line. */
  sessions: readonly ChatHandoffSession[];
  /** Every child left is paused: nothing runs, so the line keeps no clock. */
  pausedOnly?: true;
  /** The parent resumed with only paused children left: a quiet note naming them. */
  pausedNote?: true;
};

/** A child session of a handoff, as its waiting line and resume rule list it. */
export type ChatHandoffSession = {
  key: string;
  label: string;
  status: "attention" | "paused" | "background" | "running" | "failed" | "stopped" | "done";
  /** The child's own attention note, when it asked for the user. */
  note?: string;
};

const HANDOFF_STATUS_ORDER: readonly ChatHandoffSession["status"][] = [
  "attention",
  "paused",
  "failed",
  "running",
  "background",
  "stopped",
  "done",
];

/** Yielded on sessions_yield with no live work of its own or under it. */
function isYieldedChild(row: GatewaySessionRow) {
  return (
    row.subagentRunState === "paused" && !isSessionRunStateActive(row) && !row.hasActiveSubagentRun
  );
}

/** A yielded child whose own background exec still runs is working, not paused. */
function isPausedChild(row: GatewaySessionRow) {
  return isYieldedChild(row) && !row.backgroundProcessCount;
}

/**
 * The direct children (subagents and sessions alike) whose current run overlapped
 * a handoff from `from` until `to` (still open without one). Attention first.
 * Rows carry only a child's latest run, so a child that started again after a
 * resumed handoff is left out rather than credited with that later run.
 * "Needs your input" is the child's own declared attention. A paused child
 * still owes its task, so it stays listed however long ago it yielded.
 */
function listHandoffSessions(
  children: readonly GatewaySessionRow[],
  window: { from: number; to?: number },
  now = Date.now(),
): ChatHandoffSession[] {
  return children
    .filter((row) => {
      const started = row.startedAt ?? row.createdAt ?? 0;
      return (
        (window.to === undefined || started <= window.to) &&
        (row.status === "queued" || isUnfinishedSubagent(row) || (row.endedAt ?? 0) >= window.from)
      );
    })
    .toSorted(byLaunch)
    .map((row): ChatHandoffSession => {
      const attention = sessionRowAttention(row, now);
      const session: ChatHandoffSession = {
        key: row.key,
        label: resolveSessionDisplayName(row.key, row),
        status: isYieldedChild(row)
          ? isPausedChild(row)
            ? "paused"
            : "background"
          : row.status === "queued" || isUnfinishedSubagent(row)
            ? "running"
            : (endedWithoutFinishing(row) ?? "done"),
      };
      if (attention.kind === "agent") {
        session.status = "attention";
        session.note = attention.note;
      }
      return session;
    })
    .toSorted(
      (a, b) => HANDOFF_STATUS_ORDER.indexOf(a.status) - HANDOFF_STATUS_ORDER.indexOf(b.status),
    );
}

/** Where a handoff's child name leads: its session route, opened in this app. */
type HandoffSessionLink = { href: string; open: () => void };
export type HandoffSessionLinks = (sessionKey: string) => HandoffSessionLink | undefined;

/**
 * Child names link only to sessions the pane's own access-scoped child query
 * returned, and only in panes that can open a session; anything else stays text.
 */
type HandoffLinkInput = {
  subagentSessions?: readonly GatewaySessionRow[];
  basePath?: string;
  mainKey?: string;
  currentAgentId?: string;
  onOpenSessionLink?: (target: SessionLinkTarget) => void;
};

export function handoffSessionLinks(input: HandoffLinkInput): HandoffSessionLinks | undefined {
  const open = input.onOpenSessionLink;
  if (!open) {
    return undefined;
  }
  return (sessionKey) => {
    const row = input.subagentSessions?.find((candidate) =>
      areUiSessionKeysEquivalent(candidate.key, sessionKey),
    );
    const agentId = parseAgentSessionKey(row?.key ?? "")?.agentId ?? input.currentAgentId;
    if (!row || !agentId || !isSessionKeyAddressable(row.key, false)) {
      return undefined;
    }
    const face = resolveSessionPreferredFace(row);
    const target = sessionNavigationTarget({
      face,
      sessionKey: row.key,
      fallbackAgentId: agentId,
      basePath: input.basePath,
      row,
      mainKey: input.mainKey,
      exactKey: true,
    });
    return { href: target.href, open: () => open({ namespace: face, ...target.options }) };
  };
}

// Resume rules also show each child's name, attention and pause, which launch rows don't.
function handoffFactsKey(rows: readonly GatewaySessionRow[] | undefined): string {
  return (rows ?? [])
    .map((row) => {
      const attention = sessionRowAttention(row);
      return JSON.stringify([
        row.key,
        resolveSessionDisplayName(row.key, row),
        attention.kind === "agent" ? attention.note : null,
        isYieldedChild(row),
        isPausedChild(row),
      ]);
    })
    .toSorted()
    .join("\n");
}

/** A resumed handoff's rule lists its children, so its row follows the roster. */
export function groupReadsHandoffRoster(group: { messages: readonly { message: unknown }[] }) {
  return group.messages.some(({ message }) => readHandoffDisplay(message)?.resumedAt !== undefined);
}

/**
 * The children a resumed handoff waited on, from the pane's own child query.
 * Like the waiting line, it names none until that query has answered with no
 * newer child outstanding: seeded rows can be a partial set.
 */
export function listResumedHandoffSessions(
  parentKey: string,
  roster: Pick<
    SubagentRoster,
    "subagentSessions" | "subagentSessionsHydrated" | "subagentSessionsPending"
  >,
  handoff: { yieldedAt: number; resumedAt: number },
): ChatHandoffSession[] {
  if (roster.subagentSessionsPending) {
    return [];
  }
  return listHandoffSessions(directChildren({ key: parentKey }, roster), {
    from: handoff.yieldedAt,
    to: handoff.resumedAt,
  });
}

export type ChatSubagentActivity = {
  session: GatewaySessionRow;
  key: string;
  label: string;
  /** Details lists both active and settled children. */
  status: "queued" | "running" | "waiting" | "done" | "failed" | "stopped";
  activity?: string;
  /** The current run's plan steps; only the live observer stream reports them. */
  progress?: { completed: number; total: number };
  listed: boolean;
};

// A count or a name says which children are left, so it waits for the pane's
// own child query. Rows seeded from another list can hold only some of them.
function directChildren(
  session: Pick<GatewaySessionRow, "key" | "childSessions">,
  roster: Pick<SubagentRoster, "subagentSessions" | "subagentSessionsHydrated">,
) {
  if (!roster.subagentSessionsHydrated) {
    return [];
  }
  return (roster.subagentSessions ?? []).filter((row) => {
    const parent = resolveUiSessionNavigationParentKey(row);
    return (
      !row.archived &&
      !areUiSessionKeysEquivalent(row.key, session.key) &&
      (parent
        ? areUiSessionKeysEquivalent(parent, session.key)
        : session.childSessions?.some((key) => areUiSessionKeysEquivalent(key, row.key)))
    );
  });
}

type SubagentSession = SubagentRoster & { selectedSession: GatewaySessionRow | undefined };

// Yielded children keep the wait without counting as running.
function unfinishedChildren(input: SubagentSession) {
  const session = input.selectedSession;
  if (!session || session.archived || session.hasActiveSubagentRun !== true) {
    return [];
  }
  return directChildren(session, input).filter(
    (row) => (row.status === "queued" || isUnfinishedSubagent(row)) && !isYieldedChild(row),
  );
}

/**
 * Running counts match Details' Working count: a queued child is still waiting
 * for a concurrency slot, and dashboard children are sessions in their own right.
 */
function isWorkingSubagent(row: GatewaySessionRow) {
  return row.status !== "queued" && !isDashboardSessionKey(row.key);
}

/** Header counts need child membership, not transcript handoffs or activity presentation. */
export function countRunningSubagents(input: SubagentSession): number {
  return unfinishedChildren(input).filter(isWorkingSubagent).length;
}

// Launch order stays stable as activity updates reorder the source roster.
function byLaunch(a: GatewaySessionRow, b: GatewaySessionRow) {
  return (
    (a.createdAt ?? a.startedAt ?? 0) - (b.createdAt ?? b.startedAt ?? 0) ||
    a.key.localeCompare(b.key)
  );
}

function unfinishedStatus(row: GatewaySessionRow): ChatSubagentActivity["status"] {
  return row.status === "queued" ? "queued" : isSessionRunStateActive(row) ? "running" : "waiting";
}

export function hasListedDetailsSubagents(
  input: SubagentRoster & { selectedSession?: GatewaySessionRow },
) {
  const session = input.selectedSession;
  return Boolean(
    session &&
    !session.archived &&
    directChildren(session, input).some(
      (row) => !isDashboardSessionKey(row.key) && isSubagentsPanelSession(row),
    ),
  );
}

/**
 * Every direct subagent the pane's own child query returned, finished ones
 * included. Dashboard children are sessions in their own right and are left out.
 */
export function listSubagents(input: SubagentSession): ChatSubagentActivity[] {
  const session = input.selectedSession;
  if (!session || session.archived) {
    return [];
  }
  return directChildren(session, input)
    .filter((row) => !isDashboardSessionKey(row.key))
    .toSorted(byLaunch)
    .map((row): ChatSubagentActivity => {
      const status =
        row.status === "queued" || isUnfinishedSubagent(row)
          ? unfinishedStatus(row)
          : (endedWithoutFinishing(row) ?? "done");
      const digest = row.observerDigest;
      return {
        session: row,
        key: row.key,
        label: resolveSessionDisplayName(row.key, row),
        status,
        // A retained headline from the previous run is not current activity.
        activity:
          status === "running" && digest?.runId && row.activeRunIds?.includes(digest.runId)
            ? digest.headline.trim() || undefined
            : undefined,
        listed: isSubagentsPanelSession(row),
      };
    });
}

/** Project the existing child query without another status owner or history read. */
export function projectProgressCardRuntime(
  session: GatewaySessionRow | undefined,
  roster: SubagentRoster,
  updatedAt: number,
  connected?: boolean,
): SessionProgressCardRuntime {
  let childError: string | undefined;
  const waitingNames: string[] = [];
  const children =
    session && roster.subagentSessionsHydrated && !roster.subagentSessionsPending
      ? { running: 0, queued: 0, waiting: 0, failed: 0, stopped: 0 }
      : undefined;
  if (session && children) {
    const outcomeStart = Math.max(updatedAt, session.startedAt ?? 0);
    const dayAgo = Date.now() - 24 * 60 * 60_000;
    for (const row of directChildren(session, roster)) {
      if (row.status === "queued") {
        children.queued++;
      } else if (isSessionRunStateActive(row)) {
        children.running++;
      } else if (row.hasActiveSubagentRun) {
        children.waiting++;
        waitingNames.push(resolveSessionDisplayName(row.key, row));
      } else if (row.endedAt !== undefined && row.endedAt >= outcomeStart && row.endedAt > dayAgo) {
        const outcome = endedWithoutFinishing(row);
        if (outcome === "failed") {
          children.failed++;
          childError ??= row.lastRunError
            ? `${resolveSessionDisplayName(row.key, row)}: ${row.lastRunError}`
            : resolveSessionDisplayName(row.key, row);
        } else if (outcome === "stopped") {
          children.stopped++;
        }
      }
    }
    // Stop observing the clock once the last visible outcome ages out.
    if (children.failed || children.stopped) {
      readVisibleTime(60_000);
    }
  }
  return {
    known: Boolean(session),
    connected,
    hasActiveSubagentRun:
      session?.hasActiveSubagentRun === true ||
      Boolean(children && children.running + children.queued + children.waiting > 0),
    lastRunError: session?.lastRunError,
    childError,
    waitingOn: waitingNames.join(", ") || undefined,
    children,
  };
}

/**
 * Everything the transcript reads from the session's subagent roster: the
 * wait and where it is placed, the running count, and the keys that tell
 * memoized rows when any of it changed.
 */
export function projectSubagentStatus(
  input: SubagentSession &
    Omit<HandoffLinkInput, "subagentSessions"> & {
      runActive?: boolean;
      runWorking?: boolean;
      messages: readonly unknown[];
    },
  searchFiltering: boolean,
) {
  const session = input.selectedSession;
  const hydrated = input.subagentSessionsHydrated && !input.subagentSessionsPending;
  // A child yielded on sessions_yield keeps the wait open without counting as
  // running. Only the pane's complete child query can say one remains.
  const yielded =
    hydrated && session && !session.archived
      ? directChildren(session, input).filter(isYieldedChild)
      : [];
  const eligible =
    session && !session.archived && (session.hasActiveSubagentRun === true || yielded.length > 0);
  // Descendant activity alone is not a parent wait: plugin-owned children can
  // belong to a session that has never executed. Every settled parent turn has
  // a lifecycle end; a partial row must not invent that boundary from transcript text.
  const parentIdle =
    eligible && !input.runActive && !input.runWorking && !isSessionRunStateActive(session);
  const endedAt = session?.endedAt;
  const waitStartedAt =
    parentIdle &&
    typeof endedAt === "number" &&
    Number.isFinite(endedAt) &&
    endedAt > 0 &&
    endedAt >= (session?.startedAt ?? 0)
      ? endedAt
      : null;
  const pending = waitStartedAt !== null ? pendingSessionsYield(input.messages) : null;
  const yieldedAt = pending?.timestamp ?? null;
  const handoffRunId =
    yieldedAt !== null &&
    typeof session?.startedAt === "number" &&
    yieldedAt > session.startedAt &&
    waitStartedAt !== null &&
    yieldedAt <= waitStartedAt
      ? pending?.runId
      : undefined;
  const unfinished = unfinishedChildren(input);
  // Dashboard children count as sessions in the Subagents count; the waiting
  // line names every child the handoff waits on.
  const children = unfinished.filter((row) => !isDashboardSessionKey(row.key));
  const running = children.length;
  const working = children.filter(isWorkingSubagent).length;
  // Paused children alone keep the wait. Once the parent has resumed (its latest
  // turn is not the loaded handoff), nothing is running: they read as a note.
  // A yielded child's running background job is work, so the clock keeps going.
  const pausedOnly =
    hydrated && unfinished.length === 0 && yielded.length > 0 && yielded.every(isPausedChild);
  const pausedNote = pausedOnly && !handoffRunId;
  // A hydrated roster with no unfinished or paused children ends the wait.
  const wait: ChatSubagentWait | null =
    handoffRunId && waitStartedAt !== null && (!hydrated || unfinished.length + yielded.length > 0)
      ? {
          startedAt: waitStartedAt,
          ...(handoffRunId ? { runId: handoffRunId } : {}),
          runningCount: hydrated ? running : 0,
          ...(hydrated && unfinished.length > running
            ? { sessionCount: unfinished.length - running }
            : {}),
          ...(pausedOnly ? { pausedOnly } : {}),
          ...(pausedNote ? { pausedNote } : {}),
          sessions:
            hydrated && session
              ? pausedNote
                ? listHandoffSessions(yielded, { from: 0 })
                : listHandoffSessions(directChildren(session, input), {
                    from: yieldedAt ?? waitStartedAt,
                  })
              : [],
        }
      : null;
  // The line can lead to the Subagents panel only when that panel lists every
  // subagent it mentions.
  const listed =
    (wait !== null || working > 0) &&
    unfinished.every((row) => isDashboardSessionKey(row.key) || isSubagentsPanelSession(row));
  return {
    wait,
    // Only a loaded handoff places the wait inside its run; search omits it.
    placedWait:
      !searchFiltering && wait?.runId
        ? { startedAt: wait.startedAt, runId: wait.runId }
        : undefined,
    running: working,
    listed,
    links: handoffSessionLinks(input),
    // Key only the working line's facts so unrelated roster patches stay memoized.
    statusKey: JSON.stringify(
      wait
        ? [
            wait.startedAt,
            wait.runId,
            wait.runningCount,
            wait.sessionCount,
            wait.sessions,
            listed,
            wait.pausedOnly,
            wait.pausedNote,
          ]
        : [working, listed],
    ),
    // Seeded rows can already match; rows that list children wait for the pane's own query.
    rowsKey: `${input.subagentSessionsHydrated && !input.subagentSessionsPending ? "complete" : "partial"}\n${spawnedSubagentsRenderKey(input.subagentSessions)}\n${handoffFactsKey(input.subagentSessions)}`,
  };
}
