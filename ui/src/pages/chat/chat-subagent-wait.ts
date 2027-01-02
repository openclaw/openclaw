import type { GatewaySessionRow } from "../../api/types.ts";
import type { SessionLinkTarget } from "../../components/markdown-session-links.ts";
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
  isUnfinishedSubagent,
  spawnedSubagentsRenderKey,
  type SubagentRoster,
} from "./chat-spawned-subagent.ts";

registerEnglishCatalog(registerChatToolLabelsEnglish);

export type ChatSubagentWait = {
  startedAt: number;
  runId?: string;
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

export type UnfinishedSubagent = {
  key: string;
  status: "running" | "waiting" | "queued" | "paused";
};

export function unfinishedSubagents(input: SubagentSession) {
  const session = input.selectedSession;
  const rows: UnfinishedSubagent[] = [];
  if (!session || session.archived) {
    return rows;
  }
  for (const row of directChildren(session, input)) {
    const { key } = row;
    if (isDashboardSessionKey(key) || !isSubagentsPanelSession(row)) {
      continue;
    }
    if (row.status === "queued") {
      rows.push({ key, status: "queued" });
    } else if (isYieldedChild(row) && !row.waitingForBackgroundProcess) {
      rows.push({ key, status: "paused" });
    } else if (
      session.hasActiveSubagentRun === true &&
      (isUnfinishedSubagent(row) || row.waitingForBackgroundProcess)
    ) {
      rows.push({ key, status: unfinishedStatus(row) });
    }
  }
  return rows;
}

export function subagentCountLabel(count: number) {
  return t(
    count === 1 ? "chat.toolCards.activity.subagentsOne" : "chat.toolCards.activity.subagentsMany",
    { count: String(count) },
  );
}

function subagentLine(rows: UnfinishedSubagent[]) {
  if (!rows.length) {
    return undefined;
  }
  const groups = Object.groupBy(rows, (row) => row.status);
  if (groups.running?.length === rows.length) {
    return t(rows.length === 1 ? "chat.subagentsRunningOne" : "chat.subagentsRunning", {
      count: String(rows.length),
    });
  }
  const states = (["running", "waiting", "queued", "paused"] as const)
    .filter((state) => groups[state])
    .map((state) =>
      t(`chat.toolCards.subagentStates.${state}`, { count: String(groups[state]!.length) }),
    );
  return t("chat.toolCards.subagentSummary", { states: states.join(" · ") });
}

function byLaunch(a: GatewaySessionRow, b: GatewaySessionRow) {
  return (
    (a.createdAt ?? a.startedAt ?? 0) - (b.createdAt ?? b.startedAt ?? 0) ||
    a.key.localeCompare(b.key)
  );
}

function unfinishedStatus(row: GatewaySessionRow) {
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
        activity:
          status === "running" && digest?.runId && row.activeRunIds?.includes(digest.runId)
            ? digest.headline.trim() || undefined
            : undefined,
        listed: isSubagentsPanelSession(row),
      };
    });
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
  const line = subagentLine(unfinishedSubagents(input));
  const wait = waitStartedAt === null ? null : { startedAt: waitStartedAt, runId: handoffRunId };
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
