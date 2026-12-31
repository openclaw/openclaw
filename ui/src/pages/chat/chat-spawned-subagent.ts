import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString as text } from "@openclaw/normalization-core/string-coerce";
import {
  unwrapToolCallForDisplay,
  unwrapToolResultTextForDisplay,
} from "../../../../src/agents/tool-display-call.js";
import type { SubagentCompletion } from "../../../../src/shared/subagent-completion.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { ToolCard, ToolCardOutcome } from "../../lib/chat/chat-types.ts";
import { resolveToolCardOutcome } from "../../lib/chat/tool-cards.ts";
import { getLocale, t } from "../../lib/reactive/i18n.ts";
import { resolveSessionDisplayName } from "../../lib/session-display.ts";
import { isUnfinishedSubagent } from "../../lib/session-run-state.ts";
import {
  areUiSessionKeysEquivalent,
  isDashboardSessionKey,
  isSubagentSessionKey,
} from "../../lib/sessions/session-key.ts";

export type SubagentRoster = {
  subagentParentKey?: string;
  subagentSessions?: readonly GatewaySessionRow[];
  subagentSessionsHydrated?: boolean;
  subagentSessionsUnavailable?: boolean;
  subagentSessionsPending?: boolean;
};

export function hasLoadedDetailsSubagents(
  details: SubagentRoster & { selectedSession?: GatewaySessionRow },
) {
  return (
    details.subagentSessionsHydrated &&
    !details.subagentSessionsPending &&
    details.subagentSessions?.some((row) =>
      areUiSessionKeysEquivalent(row.key, details.selectedSession?.key),
    )
  );
}

export type SubagentRowContext = Pick<
  SubagentRoster,
  "subagentSessions" | "subagentParentKey" | "subagentSessionsHydrated" | "subagentSessionsPending"
> & {
  onOpenSubagent?: (sessionKey: string) => void;
  onOpenSession?: (sessionKey: string) => void;
  recordedStopNames?: ReadonlyMap<string, string>;
};

export type SpawnedSubagent = NonNullable<ReturnType<typeof resolveSpawnedSubagent>>;

type LaunchCard = Pick<ToolCard, "name" | "args" | "details" | "outputText" | "runId" | "callId">;

function readReceipt(card: LaunchCard) {
  return {
    ...safeParseJsonRecord(unwrapToolResultTextForDisplay(card.outputText ?? "")),
    ...asRecord(card.details),
  };
}

function rosterName(row: GatewaySessionRow | undefined) {
  return row && (text(row.label) || text(row.displayName) || text(row.derivedTitle))
    ? resolveSessionDisplayName(row.key, row)
    : undefined;
}

function readLaunch(card: LaunchCard) {
  const call = unwrapToolCallForDisplay(card);
  if (call.name.trim().toLowerCase() !== "sessions_spawn") {
    return null;
  }
  const args = asRecord(call.args);
  const result = readReceipt(card);
  const childKey = text(result.childSessionKey);
  return {
    label: text(args?.label),
    childKey,
    result,
    ownSession:
      args?.visible === true || (childKey !== undefined && isDashboardSessionKey(childKey)),
  };
}

export function resolveSessionLaunchPresentation(
  card: ToolCard,
  outcome: ToolCardOutcome = resolveToolCardOutcome(card, undefined),
  rows?: readonly GatewaySessionRow[],
) {
  const launch = readLaunch(card);
  if (!launch) {
    return null;
  }
  const { result } = launch;
  const kind = (launch.childKey ? isDashboardSessionKey(launch.childKey) : launch.ownSession)
    ? "chat"
    : "subagent";
  const capacity =
    kind === "subagent" && result.status === "forbidden"
      ? /^sessions_spawn has reached max active children for this session \((\d+)\/(\d+); agents\.defaults\.subagents\.maxChildrenPerAgent\)\.$/u.exec(
          text(result.error) ?? "",
        )
      : null;
  const row = launch.childKey
    ? rows?.find((candidate) => areUiSessionKeysEquivalent(candidate.key, launch.childKey))
    : undefined;
  const phase = capacity
    ? "failed"
    : outcome === "running"
      ? "running"
      : outcome === "skipped" ||
          result.status === "skipped" ||
          result.status === "cancelled" ||
          result.status === "interrupted"
        ? "interrupted"
        : outcome === "failed" || result.status === "error" || result.status === "failed"
          ? "failed"
          : outcome === "succeeded" &&
              launch.childKey &&
              (result.status === "accepted" || result.status === "created")
            ? "succeeded"
            : "unknown";
  return {
    kind,
    label: launch.label ?? text(result.label) ?? text(row?.label) ?? text(row?.displayName),
    childKey: launch.childKey,
    runId: text(result.runId),
    phase,
    capacity: capacity ? { active: capacity[1]!, limit: capacity[2]! } : undefined,
  } as const;
}

export function readSubagentCancellation(card: LaunchCard & Pick<ToolCard, "isError">) {
  const call = unwrapToolCallForDisplay(card);
  const args = asRecord(call.args);
  const name = call.name.trim().toLowerCase();
  if (name === "sessions" && args?.action === "stop") {
    const sessionKey = text(args.sessionKey);
    if (!sessionKey || !isSubagentSessionKey(sessionKey)) {
      return null;
    }
    const result = readReceipt(card);
    const runId = text(args.runId);
    const abortedRunId = text(result.abortedRunId);
    const stopped =
      card.isError !== true &&
      result.ok === true &&
      result.status === "aborted" &&
      abortedRunId !== undefined &&
      (runId === undefined || abortedRunId === runId);
    return {
      runId: runId ?? (stopped ? abortedRunId : undefined),
      sessionKey,
      stopped,
    };
  }
  if (name !== "subagents" || args?.action !== "cancel") {
    return null;
  }
  const result = readReceipt(card);
  return {
    runId: text(args.runId),
    sessionKey: text(result.sessionKey),
    stopped:
      result.found === true &&
      result.killed === true &&
      asRecord(asRecord(result.targetState)?.task)?.status === "cancelled",
  };
}

export function ownSessionLaunchCalls(cards: readonly ToolCard[]): Set<string> {
  return new Set(
    cards.flatMap((card) => (card.callId && readLaunch(card)?.ownSession ? [card.callId] : [])),
  );
}

function readAddressedSessionKey(card: LaunchCard): string | undefined {
  const launch = readLaunch(card);
  if (launch) {
    return launch.ownSession ? undefined : launch.childKey;
  }
  const call = unwrapToolCallForDisplay(card);
  const args = asRecord(call.args);
  const tool = call.name.trim().toLowerCase();
  const key =
    tool === "sessions_send" || tool === "sessions_history"
      ? text(args?.sessionKey)
      : tool === "subagents" && (args?.action === "steer" || args?.action === "kill")
        ? text(args?.target)
        : undefined;
  return tool === "sessions_send" || tool === "sessions_history"
    ? key
    : key?.includes(":")
      ? key
      : undefined;
}

export function addressedSession(
  card: LaunchCard & Pick<ToolCard, "recordedStopName">,
  rows: readonly GatewaySessionRow[] | undefined,
  recordedStopNames?: ReadonlyMap<string, string>,
): { name?: string; names?: string[] } | undefined {
  const call = unwrapToolCallForDisplay(card);
  const cancellation = readSubagentCancellation(card);
  if (cancellation) {
    const row = rows?.find((candidate) =>
      cancellation.sessionKey
        ? areUiSessionKeysEquivalent(candidate.key, cancellation.sessionKey)
        : cancellation.runId && candidate.activeRunIds?.includes(cancellation.runId),
    );
    return {
      name:
        rosterName(row) ??
        recordedStopNames?.get(subagentStopIdentity(card) ?? "") ??
        card.recordedStopName,
    };
  }
  if (call.name.trim().toLowerCase() === "agents_wait") {
    const args = asRecord(call.args);
    const ids = Array.isArray(args?.ids)
      ? args.ids.filter((id): id is string => typeof id === "string")
      : [];
    const result = asRecord(card.details) ?? safeParseJsonRecord(card.outputText ?? "");
    const completed = Array.isArray(result?.completed) ? result.completed.map(asRecord) : [];
    const names = ids.map((id) => {
      const receipt = completed.find((item) => item?.runId === id);
      const row = rows?.find(
        (candidate) =>
          candidate.activeRunIds?.includes(id) ||
          (typeof receipt?.sessionKey === "string" &&
            areUiSessionKeysEquivalent(candidate.key, receipt.sessionKey)),
      );
      return text(receipt?.label) ?? rosterName(row);
    });
    return { names: names.length && names.every((name) => name !== undefined) ? names : undefined };
  }
  const key = readAddressedSessionKey(card);
  if (!key) {
    return undefined;
  }
  const row = rows?.find((candidate) => areUiSessionKeysEquivalent(candidate.key, key));
  if (
    (call.name.trim().toLowerCase() === "sessions_history" ||
      call.name.trim().toLowerCase() === "sessions_send") &&
    !(
      row &&
      [row.label, row.displayName, row.derivedTitle].some(
        (value) => text(value) && value !== row.key,
      )
    )
  ) {
    return { name: text(asRecord(call.args)?.label) };
  }
  return {
    name: row
      ? resolveSessionDisplayName(row.key, row)
      : text(asRecord(unwrapToolCallForDisplay(card).args)?.label),
  };
}

export function isSubagentsPanelSession(row: GatewaySessionRow): boolean {
  return row.classification === "subagent" || isSubagentSessionKey(row.key);
}

export { isUnfinishedSubagent } from "../../lib/session-run-state.ts";

function finishedRuntimeMs(row: GatewaySessionRow): number | null {
  const { runtimeMs, startedAt, endedAt } = row;
  if (typeof runtimeMs === "number" && Number.isFinite(runtimeMs) && runtimeMs >= 0) {
    return runtimeMs;
  }
  return typeof startedAt === "number" && typeof endedAt === "number" && endedAt >= startedAt
    ? endedAt - startedAt
    : null;
}

export function endedWithoutFinishing(row: GatewaySessionRow): "failed" | "stopped" | undefined {
  if (row.status === "failed" || row.status === "timeout") {
    return "failed";
  }
  return row.status === "killed" || row.status === "interrupted" ? "stopped" : undefined;
}

export function resolveSpawnedSubagent(
  card: LaunchCard,
  rows: readonly GatewaySessionRow[] | undefined,
) {
  const launch = readLaunch(card);
  if (!launch?.label || launch.ownSession) {
    return null;
  }
  const { label, childKey } = launch;
  const row = childKey
    ? rows?.find((candidate) => areUiSessionKeysEquivalent(candidate.key, childKey))
    : undefined;
  if (!row) {
    return { label };
  }
  const running = isUnfinishedSubagent(row);
  const ended = running ? undefined : endedWithoutFinishing(row);
  return {
    label,
    session: {
      key: row.key,
      listed: isSubagentsPanelSession(row),
      running,
      runtimeMs: running ? null : finishedRuntimeMs(row),
      ...(ended ? { ended } : {}),
    },
  };
}

const rosterKeys = new WeakMap<readonly GatewaySessionRow[], string>();

export function spawnedSubagentsRenderKey(rows: readonly GatewaySessionRow[] | undefined): string {
  if (!rows || rows.length === 0) {
    return "";
  }
  let key = rosterKeys.get(rows);
  if (key === undefined) {
    key = rows
      .map((row) => {
        const running = isUnfinishedSubagent(row);
        return JSON.stringify([
          row.key,
          isSubagentsPanelSession(row),
          running,
          running ? null : finishedRuntimeMs(row),
          running ? null : endedWithoutFinishing(row),
        ]);
      })
      .toSorted()
      .join("\n");
    rosterKeys.set(rows, key);
  }
  return key;
}

export function subagentCompletionNames(entries: readonly SubagentCompletion[]): string {
  if (entries.some((entry) => !entry.label)) {
    return t(
      entries.length === 1 ? "chat.toolCards.completionAgent" : "chat.toolCards.completionAgents",
      { count: String(entries.length) },
    );
  }
  return new Intl.ListFormat(getLocale(), { type: "conjunction" }).format([
    ...entries.slice(0, 2).map((entry) => entry.label!),
    ...(entries.length > 2
      ? [t("chat.toolCards.lifecycleMoreCount", { count: String(entries.length - 2) })]
      : []),
  ]);
}

const COMPLETION_SENTENCE_KEYS = {
  finished: "agentsFinished",
  timeout: "agentsTimedOut",
  failed: "agentsFailed",
  killed: "agentsStopped",
  interrupted: "agentsTrackingInterrupted",
  update: "agentsUpdated",
} as const satisfies Record<NonNullable<SubagentCompletion["outcome"]> | "finished", string>;

export function groupSubagentCompletions(source: readonly SubagentCompletion[]) {
  const name = (entry: SubagentCompletion) => entry.label ?? entry.sessionKey;
  return Object.entries(COMPLETION_SENTENCE_KEYS).flatMap(([outcome, sentence]) => {
    const same = source.filter((entry) => (entry.outcome ?? "finished") === outcome);
    const groups = new Map<string, SubagentCompletion[]>();
    for (const entry of same) {
      const repeated = same.some((other) => other !== entry && name(other) === name(entry));
      const key = repeated ? name(entry) : "";
      groups.set(key, [...(groups.get(key) ?? []), entry]);
    }
    return [...groups].map(([key, entries]) => ({
      key: sentence + key,
      sentence,
      failed: ["failed", "timeout", "killed"].includes(outcome),
      entries: key ? entries.slice(-1) : entries,
      times: key
        ? ` ${t("chat.toolCards.completionTimes", { count: String(entries.length) })}`
        : "",
    }));
  });
}

export function subagentCompletionText(entries: readonly SubagentCompletion[]): string {
  return groupSubagentCompletions(entries)
    .map(
      (group) =>
        t(`chat.toolCards.${group.sentence}`, { names: subagentCompletionNames(group.entries) }) +
        group.times,
    )
    .join("\n");
}

export function subagentStopIdentity(card: Pick<ToolCard, "runId" | "callId">) {
  return card.runId && card.callId ? JSON.stringify([card.runId, card.callId]) : undefined;
}
