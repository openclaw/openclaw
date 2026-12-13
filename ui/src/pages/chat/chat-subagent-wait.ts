import type { GatewaySessionRow } from "../../api/types.ts";
import type { SessionLinkTarget } from "../../components/markdown-session-links.ts";
import { sessionRowAttention } from "../../lib/session-attention.ts";
import { resolveSessionDisplayName } from "../../lib/session-display.ts";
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
  startedAt: number;
  runId?: string;
  runningCount: number;
  sessionCount?: number;
  sessions: readonly ChatHandoffSession[];
  pausedOnly?: true;
  pausedNote?: true;
};

export type ChatHandoffSession = {
  key: string;
  label: string;
  status: "attention" | "paused" | "background" | "running" | "failed" | "stopped" | "done";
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

function isYieldedChild(row: GatewaySessionRow) {
  return (
    row.subagentRunState === "paused" && !isSessionRunStateActive(row) && !row.hasActiveSubagentRun
  );
}

function isPausedChild(row: GatewaySessionRow) {
  return isYieldedChild(row) && !row.backgroundProcessCount;
}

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

type HandoffSessionLink = { href: string; open: () => void };
export type HandoffSessionLinks = (sessionKey: string) => HandoffSessionLink | undefined;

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

export function groupReadsHandoffRoster(group: { messages: readonly { message: unknown }[] }) {
  return group.messages.some(({ message }) => readHandoffDisplay(message)?.resumedAt !== undefined);
}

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
  status: "queued" | "running" | "waiting" | "done" | "failed" | "stopped";
  activity?: string;
  progress?: { completed: number; total: number };
  listed: boolean;
};

export function directChildren(
  session: Pick<GatewaySessionRow, "key" | "childSessions" | "movedRunId" | "forkSource">,
  roster: Pick<SubagentRoster, "subagentSessions" | "subagentSessionsHydrated">,
) {
  if (!roster.subagentSessionsHydrated) {
    return [];
  }
  return (roster.subagentSessions ?? []).filter((row) => {
    if (row.archived || areUiSessionKeysEquivalent(row.key, session.key)) {
      return false;
    }
    const movedRunId = movedSkillRunId(session, row);
    if (movedRunId) {
      return (
        session.forkSource?.sessionId === row.sessionId &&
        areUiSessionKeysEquivalent(row.spawnedBy, session.key) &&
        (isSessionRunStateActive(row)
          ? row.activeRunIds?.includes(movedRunId)
          : !row.lastRunId || row.lastRunId === movedRunId)
      );
    }
    const parent = resolveUiSessionNavigationParentKey(row);
    return parent
      ? areUiSessionKeysEquivalent(parent, session.key)
      : session.childSessions?.some((key) => areUiSessionKeysEquivalent(key, row.key));
  });
}

type SubagentSession = SubagentRoster & { selectedSession: GatewaySessionRow | undefined };

function unfinishedChildren(input: SubagentSession) {
  const session = input.selectedSession;
  if (!session || session.archived || session.hasActiveSubagentRun !== true) {
    return [];
  }
  return directChildren(session, input).filter(
    (row) => (row.status === "queued" || isUnfinishedSubagent(row)) && !isYieldedChild(row),
  );
}

function isCountedChild(session: GatewaySessionRow | undefined, row: GatewaySessionRow) {
  return !isDashboardSessionKey(row.key) || Boolean(session && movedSkillRunId(session, row));
}

export function countRunningSubagents(input: SubagentSession): number {
  return unfinishedChildren(input).filter(
    (row) => row.status !== "queued" && isCountedChild(input.selectedSession, row),
  ).length;
}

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
      (row) =>
        (!isDashboardSessionKey(row.key) && isSubagentsPanelSession(row)) ||
        Boolean(movedSkillRunId(session, row)),
    ),
  );
}

export function listSubagents(input: SubagentSession): ChatSubagentActivity[] {
  const session = input.selectedSession;
  if (!session || session.archived) {
    return [];
  }
  return directChildren(session, input)
    .filter((row) => isCountedChild(session, row))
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
        activity:
          status === "running" && digest?.runId && row.activeRunIds?.includes(digest.runId)
            ? digest.headline.trim() || undefined
            : undefined,
        listed: isSubagentsPanelSession(row) || Boolean(movedSkillRunId(session, row)),
      };
    });
}

function movedSkillRunId(
  session: Pick<GatewaySessionRow, "movedRunId" | "forkSource">,
  row: GatewaySessionRow,
) {
  return session.movedRunId && areUiSessionKeysEquivalent(session.forkSource?.sessionKey, row.key)
    ? session.movedRunId
    : undefined;
}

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
  const yielded =
    hydrated && session && !session.archived
      ? directChildren(session, input).filter(isYieldedChild)
      : [];
  const parentIdle =
    session?.yieldWaitReasons?.includes("children") &&
    !session.archived &&
    !input.runActive &&
    !input.runWorking &&
    !isSessionRunStateActive(session);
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
  const children = unfinished.filter((row) => isCountedChild(session, row));
  const running = children.length;
  const working = children.filter((row) => row.status !== "queued").length;
  const pausedOnly =
    hydrated && unfinished.length === 0 && yielded.length > 0 && yielded.every(isPausedChild);
  const pausedNote = pausedOnly && !handoffRunId;
  const wait: ChatSubagentWait | null =
    waitStartedAt !== null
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
  const listed =
    (wait !== null || working > 0) &&
    unfinished.every((row) => isDashboardSessionKey(row.key) || isSubagentsPanelSession(row));
  return {
    wait,
    placedWait:
      !searchFiltering && wait?.runId
        ? { startedAt: wait.startedAt, runId: wait.runId }
        : undefined,
    running: working,
    listed,
    links: handoffSessionLinks(input),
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
    rowsKey: `${input.subagentSessionsHydrated && !input.subagentSessionsPending ? "complete" : "partial"}\n${spawnedSubagentsRenderKey(input.subagentSessions)}\n${handoffFactsKey(input.subagentSessions)}`,
  };
}
