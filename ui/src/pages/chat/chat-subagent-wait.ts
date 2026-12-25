import type { GatewaySessionRow } from "../../api/types.ts";
import type { SessionLinkTarget } from "../../components/markdown-session-links.ts";
import { registerChatDetailsEnglish } from "../../i18n/locales/en-chat-details.ts";
import { registerChatToolLabelsEnglish } from "../../i18n/locales/en-chat-tool-labels.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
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
  spawnedSubagentsRenderKey,
  type SubagentRoster,
} from "./chat-spawned-subagent.ts";

registerEnglishCatalog(registerChatDetailsEnglish);
registerEnglishCatalog(registerChatToolLabelsEnglish);

export type ChatSubagentWait = {
  startedAt: number;
  runId?: string;
  sessions: readonly ChatHandoffSession[];
  pausedOnly?: true;
  pausedNote?: true;
};

export type ChatHandoffSession = {
  key: string;
  label: string;
  status: ChatSubagentActivity["status"];
  note?: string;
};

const HANDOFF_STATUS_ORDER: readonly ChatHandoffSession["status"][] = [
  "paused",
  "failed",
  "running",
  "waiting",
  "queued",
  "stopped",
  "done",
];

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
        (unfinishedStatus(row) || (row.endedAt ?? 0) >= window.from)
      );
    })
    .toSorted(byLaunch)
    .map((row): ChatHandoffSession => {
      const attention = sessionRowAttention(row, now);
      const session: ChatHandoffSession = {
        key: row.key,
        label: resolveSessionDisplayName(row.key, row),
        status: subagentStatus(row),
      };
      if (attention.kind === "agent") {
        session.note = attention.note;
      }
      return session;
    })
    .toSorted(
      (a, b) =>
        Number(Boolean(b.note)) - Number(Boolean(a.note)) ||
        HANDOFF_STATUS_ORDER.indexOf(a.status) - HANDOFF_STATUS_ORDER.indexOf(b.status),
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
        subagentStatus(row),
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
  status: "queued" | "running" | "waiting" | "paused" | "done" | "failed" | "stopped";
  activity?: string;
  progress?: { completed: number; total: number };
};

export function directChildren(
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

function byLaunch(a: GatewaySessionRow, b: GatewaySessionRow) {
  return (
    (a.createdAt ?? a.startedAt ?? 0) - (b.createdAt ?? b.startedAt ?? 0) ||
    a.key.localeCompare(b.key)
  );
}

const activeStates = ["running", "waiting", "queued", "paused"] as const;
export const subagentStates = [...activeStates, "done", "failed", "stopped"] as const;
type Status = ChatSubagentActivity["status"];
function unfinishedStatus(row: GatewaySessionRow) {
  if (row.status === "queued") {
    return "queued";
  }
  if (isSessionRunStateActive(row)) {
    return "running";
  }
  const paused = row.subagentRunState === "paused";
  if (row.hasActiveSubagentRun || (paused && row.backgroundProcessCount)) {
    return "waiting";
  }
  return paused ? "paused" : undefined;
}

export function subagentStatus(row: GatewaySessionRow): Status {
  return unfinishedStatus(row) ?? endedWithoutFinishing(row) ?? "done";
}

export function isUnfinishedActivity(row: { status: Status }) {
  return activeStates.some((state) => state === row.status);
}

export function countSubagents(rows: readonly { status: Status }[]) {
  const groups = Object.groupBy(rows, (row) => row.status);
  return subagentStates.flatMap((status) =>
    groups[status]?.length ? [{ status, count: groups[status].length }] : [],
  );
}

export function subagentCountLabel(count: number) {
  return t(
    count === 1 ? "chat.toolCards.activity.subagentsOne" : "chat.toolCards.activity.subagentsMany",
    { count: String(count) },
  );
}

export function subagentTallyLabel(counts: readonly { status: Status; count: number }[]) {
  return counts
    .map(({ status, count }) => t(`chat.sessionDetails.tally.${status}`, { count: String(count) }))
    .join(" · ");
}

export function subagentStatusLabel(status: Status) {
  return status === "queued" ? t("common.queued") : t(`chat.handoffSessionStatus.${status}`);
}

export function listSubagents(input: SubagentSession): ChatSubagentActivity[] {
  const session = input.selectedSession;
  if (!session || session.archived) {
    return [];
  }
  return directChildren(session, input)
    .filter((row) => !isDashboardSessionKey(row.key) && isSubagentsPanelSession(row))
    .toSorted(byLaunch)
    .map((row): ChatSubagentActivity => {
      const status = subagentStatus(row);
      return {
        session: row,
        key: row.key,
        label: resolveSessionDisplayName(row.key, row),
        status,
        get activity() {
          const digest = row.observerDigest;
          return status === "running" && digest?.runId && row.activeRunIds?.includes(digest.runId)
            ? digest.headline.trim() || undefined
            : undefined;
        },
      };
    })
    .filter(
      (row) =>
        session.hasActiveSubagentRun === true ||
        (row.status !== "running" && row.status !== "waiting"),
    );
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
  const rows = listSubagents(input).filter(isUnfinishedActivity);
  const counts = countSubagents(rows);
  const onlyRunning = counts.length === 1 && counts[0]?.status === "running";
  const line = !rows.length
    ? undefined
    : onlyRunning
      ? t(rows.length === 1 ? "chat.subagentsRunningOne" : "chat.subagentsRunning", {
          count: String(rows.length),
        })
      : t("chat.subagentSummary", { states: subagentTallyLabel(counts) });
  const children =
    hydrated && session && !session.archived && waitStartedAt !== null
      ? directChildren(session, input)
      : [];
  const pendingChildren = children.filter(unfinishedStatus);
  const pausedOnly =
    pendingChildren.length > 0 &&
    pendingChildren.every((row) => unfinishedStatus(row) === "paused");
  const pausedNote = pausedOnly && !handoffRunId;
  const wait: ChatSubagentWait | null =
    waitStartedAt !== null
      ? {
          startedAt: waitStartedAt,
          ...(handoffRunId ? { runId: handoffRunId } : {}),
          ...(pausedOnly ? { pausedOnly } : {}),
          ...(pausedNote ? { pausedNote } : {}),
          sessions:
            hydrated && session
              ? pausedNote
                ? listHandoffSessions(pendingChildren, { from: 0 })
                : listHandoffSessions(children, {
                    from: yieldedAt ?? waitStartedAt,
                  })
              : [],
        }
      : null;
  return {
    wait,
    placedWait:
      !searchFiltering && wait?.runId
        ? { startedAt: wait.startedAt, runId: wait.runId }
        : undefined,
    line,
    links: handoffSessionLinks(input),
    statusKey: JSON.stringify([wait, line]),
    rowsKey: `${input.subagentSessionsHydrated && !input.subagentSessionsPending ? "complete" : "partial"}\n${spawnedSubagentsRenderKey(input.subagentSessions)}\n${handoffFactsKey(input.subagentSessions)}`,
  };
}
