import { realpathSync } from "node:fs";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { resolveSubagentLabel } from "../../../auto-reply/reply/subagents-utils.js";
import { readSessionEntriesFromStoreInWorker } from "../../../config/sessions/session-entry-read-runtime.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { formatDurationCompact } from "../../../infra/format-time/format-duration.js";
import { resolveUserPath } from "../../../infra/home-dir.js";
import { isIncognitoSessionKey } from "../../../routing/session-key.js";
import {
  formatTokenUsageDisplay,
  resolveTotalTokens,
  truncateLine,
} from "../../../shared/subagents-format.js";
import { resolveModelDisplayName, resolveModelDisplayRef } from "../../model-selection-display.js";
import { resolveSubagentChildAgentId } from "./subagent-child-owner-match.js";
import { resolveSubagentChildSessionOwner } from "./subagent-child-session-owner.js";
import { resolveSubagentDeliveryStatus } from "./subagent-delivery-state.js";
import {
  observeSubagentExecution,
  resolveYieldedLeafPausedForMs,
  type SubagentExecutionObservation,
} from "./subagent-execution-observation.js";
import type { SubagentRunReadIndex } from "./subagent-registry-queries.js";
import type { SubagentRunReadRecord } from "./subagent-registry-read.types.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { isSubagentPausedByYield } from "./subagent-requester-turn-custody.js";
import {
  isRetainedUnendedSubagentRun,
  shouldKeepSubagentRunChildLink,
} from "./subagent-run-liveness.js";
import { buildSubagentRunView } from "./subagent-run-view.js";
import {
  getSubagentSessionRuntimeMs,
  getSubagentSessionStartedAt,
  resolveSubagentDisplayStatus,
} from "./subagent-session-metrics.js";
import { loadSubagentSessionEntry } from "./subagent-session-reconciliation.js";

const SHARED_CWD_GROUP_MAX = 8;
const SHARED_CWD_RUN_SAMPLE_MAX = 3;
const SHARED_CWD_PATH_MAX_CHARS = 72;

type SubagentSharedCwdGroup = {
  id: number;
  path: string;
  runCount: number;
  runIds: string[];
};

export type SubagentListReadContext = {
  now: number;
  recentMinutes: number;
  view: ReturnType<typeof buildSubagentRunView>;
  childSessionsByController: ReadonlyMap<string, string[]>;
  pendingDescendants: ReadonlyMap<string, number>;
  execution: ReadonlyMap<string, SubagentExecutionObservation>;
};

export function captureSubagentListReadContext(
  runs: SubagentRunRecord[],
  readIndex: SubagentRunReadIndex<SubagentRunReadRecord>,
  fullRuns: ReadonlyMap<string, SubagentRunRecord>,
  recentMinutes: number,
): SubagentListReadContext {
  const now = Date.now();
  const childSessionsByController = buildChildSessionIndex(readIndex, now);
  const pendingDescendants = new Map(
    runs.map((entry) => [
      entry.childSessionKey,
      readIndex.countPendingDescendantRuns(entry.childSessionKey, {
        excludeSettledDelivery: true,
      }),
    ]),
  );
  const view = buildSubagentRunView({
    runs,
    recentMinutes,
    countPendingDescendantRuns: (key) => pendingDescendants.get(key) ?? 0,
    now,
  });
  const execution = new Map(
    [...view.active, ...view.recent].map((entry) => [
      entry.runId,
      observeSubagentExecution(entry, isSubagentPausedByYield(entry) ? fullRuns.values() : []),
    ]),
  );
  return {
    now,
    recentMinutes,
    view,
    childSessionsByController,
    pendingDescendants,
    execution,
  };
}

export async function readSubagentListSessionEntries(
  cfg: OpenClawConfig,
  context: SubagentListReadContext,
): Promise<Map<string, SessionEntry>> {
  const runs = [...context.view.active, ...context.view.recent];
  const privateReads: Array<Promise<void>> = [];
  const entries = new Map<string, SessionEntry>();
  const batches = new Map<
    string,
    { agentId: string; storePath: string; runs: SubagentRunRecord[] }
  >();
  for (const run of runs) {
    if (!resolveSubagentChildAgentId(run)) {
      continue;
    }
    if (isIncognitoSessionKey(run.childSessionKey)) {
      privateReads.push(
        loadSubagentSessionEntry({ ...run, cfg }).then((entry) => {
          if (entry) {
            entries.set(run.runId, entry);
          }
        }),
      );
      continue;
    }
    const owner = resolveSubagentChildSessionOwner(run, cfg);
    const batch = batches.get(owner.agentId);
    if (batch) {
      batch.runs.push(run);
    } else {
      batches.set(owner.agentId, { ...owner, runs: [run] });
    }
  }
  const privateResults = await Promise.allSettled(privateReads);
  const failure = privateResults.find((result) => result.status === "rejected");
  if (failure?.status === "rejected") {
    throw failure.reason;
  }
  for (const { agentId, storePath, runs: batchRuns } of batches.values()) {
    const selected = await readSessionEntriesFromStoreInWorker({
      agentId,
      storePath,
      sessionKeys: batchRuns.map((run) => run.childSessionKey),
      projection: "list",
    });
    const bySessionKey = new Map(
      selected.entries.map(({ sessionKey, entry }) => [sessionKey, entry]),
    );
    for (const run of batchRuns) {
      const entry = bySessionKey.get(run.childSessionKey);
      if (entry) {
        entries.set(run.runId, entry);
      }
    }
  }
  return entries;
}

function buildChildSessionIndex(
  readIndex: SubagentRunReadIndex<SubagentRunReadRecord>,
  now: number,
) {
  const childSessionsByController = new Map<string, string[]>();
  for (const [childSessionKey, entry] of readIndex.latestRunsByChildSessionKey) {
    const controllerSessionKey =
      entry.controllerSessionKey?.trim() || entry.requesterSessionKey?.trim();
    if (!controllerSessionKey || controllerSessionKey === childSessionKey) {
      continue;
    }
    if (
      !shouldKeepSubagentRunChildLink(entry, {
        activeDescendants: readIndex.countActiveDescendantRuns(childSessionKey),
        now,
      })
    ) {
      continue;
    }
    const children = childSessionsByController.get(controllerSessionKey) ?? [];
    children.push(childSessionKey);
    childSessionsByController.set(controllerSessionKey, children);
  }
  for (const [controllerSessionKey, childSessions] of childSessionsByController) {
    childSessionsByController.set(controllerSessionKey, childSessions.toSorted());
  }

  return childSessionsByController;
}

function canonicalCwdIdentity(resolved: string, memo: Map<string, string>) {
  const cached = memo.get(resolved);
  if (cached !== undefined) {
    return cached;
  }
  let identity = resolved;
  try {
    identity = realpathSync.native(resolved);
  } catch {}
  memo.set(resolved, identity);
  return identity;
}

function compareCodeUnits(a: string, b: string) {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

function capSharedCwdPath(value: string) {
  if (value.length <= SHARED_CWD_PATH_MAX_CHARS) {
    return value;
  }
  const marker = "...";
  return `${marker}${sliceUtf16Safe(value, -(SHARED_CWD_PATH_MAX_CHARS - marker.length))}`;
}

function buildSharedCwdIndex(params: {
  runs: SubagentRunRecord[];
  sessionEntries: ReadonlyMap<string, SessionEntry>;
  now: number;
}) {
  const groups = new Map<
    string,
    { path: string; displayPath: string; runIds: string[]; hasChosenCwd: boolean }
  >();
  const identityMemo = new Map<string, string>();
  for (const run of params.runs) {
    if (!isRetainedUnendedSubagentRun(run, params.now)) {
      continue;
    }
    const sessionEntry = params.sessionEntries.get(run.runId);
    const spawnedCwd = sessionEntry?.spawnedCwd?.trim();
    if (!spawnedCwd) {
      continue;
    }
    const choseCwd = sessionEntry?.inheritedToolPolicySource !== "sender";
    const resolved = resolveUserPath(sessionEntry?.acp?.cwd?.trim() || spawnedCwd);
    if (!resolved) {
      continue;
    }
    const identity = canonicalCwdIdentity(resolved, identityMemo);
    const existing = groups.get(identity);
    if (existing) {
      existing.runIds.push(run.runId);
      existing.hasChosenCwd ||= choseCwd;
      continue;
    }
    groups.set(identity, {
      path: identity,
      displayPath: capSharedCwdPath(identity),
      runIds: [run.runId],
      hasChosenCwd: choseCwd,
    });
  }
  //
  //
  const orderedGroups = [...groups]
    .filter(([, group]) => group.runIds.length >= 2 && group.hasChosenCwd)
    .map(([key, group]) => ({
      key,
      displayPath: group.displayPath,
      runIds: group.runIds.toSorted(compareCodeUnits),
    }))
    .toSorted((a, b) => b.runIds.length - a.runIds.length || compareCodeUnits(a.key, b.key));
  const sharedCwdGroups: SubagentSharedCwdGroup[] = [];
  const groupIdByRunId = new Map<string, number>();
  const sharedCwdGroupTotal = orderedGroups.length;
  for (const group of orderedGroups) {
    if (sharedCwdGroups.length >= SHARED_CWD_GROUP_MAX) {
      break;
    }
    const id = sharedCwdGroups.length + 1;
    const sampledRunIds = group.runIds.slice(0, SHARED_CWD_RUN_SAMPLE_MAX);
    sharedCwdGroups.push({
      id,
      path: group.displayPath,
      runCount: group.runIds.length,
      runIds: sampledRunIds,
    });
    for (const runId of sampledRunIds) {
      groupIdByRunId.set(runId, id);
    }
  }
  return {
    resolveGroupId: (runId: string) => groupIdByRunId.get(runId),
    sharedCwdGroupTotal,
    sharedCwdGroups,
  };
}

function buildListText(params: {
  active: Array<{ line: string }>;
  recent: Array<{ line: string }>;
  recentMinutes: number;
  sharedCwdGroupTotal: number;
  sharedCwdGroups: SubagentSharedCwdGroup[];
}) {
  const lines = [
    "active subagents:",
    ...(params.active.length ? params.active.map((entry) => entry.line) : ["(none)"]),
    "",
    `recent (last ${params.recentMinutes}m):`,
    ...(params.recent.length ? params.recent.map((entry) => entry.line) : ["(none)"]),
  ];
  if (params.sharedCwdGroupTotal > 0) {
    lines.push(
      "",
      `shared working directories (${params.sharedCwdGroups.length}/${params.sharedCwdGroupTotal} shown):`,
      ...params.sharedCwdGroups.map(
        (group) =>
          `[cwd ${group.id}] ${group.runCount} live runs: ${group.path} (sample: ${group.runIds.join(", ")})`,
      ),
    );
  }
  return lines.join("\n");
}

export function buildSubagentList(params: {
  context: SubagentListReadContext;
  sessionEntries: ReadonlyMap<string, SessionEntry>;
  taskMaxChars?: number;
}) {
  const { now, view: runView, childSessionsByController } = params.context;
  const sharedCwdIndex = buildSharedCwdIndex({
    runs: runView.latest,
    sessionEntries: params.sessionEntries,
    now,
  });
  let index = 1;
  const buildListEntry = (entry: SubagentRunRecord, runtimeMs: number) => {
    const sessionEntry = params.sessionEntries.get(entry.runId);
    const modelSelection = {
      runtimeProvider: sessionEntry?.modelProvider,
      runtimeModel: sessionEntry?.model,
      overrideProvider: sessionEntry?.providerOverride,
      overrideModel: sessionEntry?.modelOverride,
      fallbackModel: entry.model,
    };
    const totalTokens = resolveTotalTokens(sessionEntry);
    const usageText = formatTokenUsageDisplay(sessionEntry);
    const pendingDescendants = params.context.pendingDescendants.get(entry.childSessionKey) ?? 0;
    const execution = params.context.execution.get(entry.runId)!;
    const status = resolveSubagentDisplayStatus(
      entry,
      execution.state === "waiting" ? (execution.wait?.pendingCount ?? 0) : pendingDescendants,
    );
    const childSessions = childSessionsByController.get(entry.childSessionKey) ?? [];
    const runtime = formatDurationCompact(runtimeMs) ?? "n/a";
    const label = truncateLine(resolveSubagentLabel(entry), 48);
    const task = truncateLine(entry.task.trim(), params.taskMaxChars ?? 72);
    const taskName = entry.taskName?.trim();
    const taskNamePrefix = taskName ? `${taskName}: ` : "";
    const sharedCwdGroupId = sharedCwdIndex.resolveGroupId(entry.runId);
    const sharedCwdSuffix = sharedCwdGroupId ? ` [shared cwd group ${sharedCwdGroupId}]` : "";
    const pausedForMs = resolveYieldedLeafPausedForMs(entry, execution, now);
    const pausedAge =
      pausedForMs === undefined ? undefined : formatDurationCompact(pausedForMs, { spaced: true });
    const deliveryStatus = resolveSubagentDeliveryStatus(entry);
    const line = `${index}. ${taskNamePrefix}${label} (${resolveModelDisplayName(modelSelection)}, ${runtime}${usageText ? `, ${usageText}` : ""}) ${status}${pausedAge ? `, paused ${pausedAge}` : ""}${normalizeLowercaseStringOrEmpty(task) !== normalizeLowercaseStringOrEmpty(label) ? ` - ${task}` : ""}${sharedCwdSuffix}`;
    const view = {
      index,
      line,
      runId: entry.runId,
      sessionKey: entry.childSessionKey,
      ...(taskName ? { taskName } : {}),
      label,
      task,
      status,
      execution,
      ...(deliveryStatus ? { deliveryStatus } : {}),
      pendingDescendants,
      runtime,
      runtimeMs,
      ...(childSessions.length > 0 ? { childSessions } : {}),
      model: resolveModelDisplayRef(modelSelection),
      totalTokens,
      startedAt: getSubagentSessionStartedAt(entry),
      ...(entry.execution.endedAt ? { endedAt: entry.execution.endedAt } : {}),
      ...(pausedForMs === undefined ? {} : { pausedForMs }),
      ...(sharedCwdGroupId ? { sharedCwdGroupId } : {}),
    };
    index += 1;
    return view;
  };
  const active = runView.active.map((entry) =>
    buildListEntry(entry, getSubagentSessionRuntimeMs(entry, now) ?? 0),
  );
  const recent = runView.recent.map((entry) =>
    buildListEntry(entry, getSubagentSessionRuntimeMs(entry, entry.execution.endedAt ?? now) ?? 0),
  );
  return {
    total: runView.latest.length,
    active,
    recent,
    sharedCwdGroupTotal: sharedCwdIndex.sharedCwdGroupTotal,
    sharedCwdGroups: sharedCwdIndex.sharedCwdGroups,
    text: buildListText({
      active,
      recent,
      recentMinutes: params.context.recentMinutes,
      sharedCwdGroupTotal: sharedCwdIndex.sharedCwdGroupTotal,
      sharedCwdGroups: sharedCwdIndex.sharedCwdGroups,
    }),
  };
}
