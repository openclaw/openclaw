import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  SESSION_DASHBOARD_ROW_FIELDS,
  SESSION_ROW_DETAIL_FIELDS,
  SESSION_SIDEBAR_ROW_FIELDS,
} from "../../packages/gateway-protocol/src/session-row-fields.js";
import { buildSubagentSessionListReadIndex } from "../agents/subagents/registry/subagent-registry-read.js";
import {
  isTerminalSessionStatus,
  resolveSessionGoalDisplayState,
  type InternalSessionEntry as SessionEntry,
} from "../config/sessions.js";
import { projectSessionGoal } from "../config/sessions/goals-transitions.js";
import { buildGroupDisplayName, buildGroupDisplayTitle } from "../config/sessions/group-display.js";
import { isRouteIdentityOriginLabel } from "../config/sessions/metadata-projection.js";
import {
  deliveryThreadTitleRoute,
  supportsPrivateThreadTitles,
} from "../config/sessions/thread-title.js";
import {
  type prepareProjectedAgentRunProgressState,
  resolveProjectedAgentRunProgressState,
} from "../infra/agent-run-registry.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { classifySessionKind } from "../sessions/classify-session-kind.js";
import { sessionDeliveryChannel, sessionDeliveryOrigin } from "../utils/delivery-context.read.js";
import type {
  SessionListActiveRunProjector,
  SessionListRowContext,
} from "./session-utils-contracts.js";
import {
  resolveSessionChildOwners,
  shouldPropagateChildActivity,
  type SessionChildLink,
} from "./session-utils-core.js";
import { isGroupOrChannelDisplaySession, parseGroupKey } from "./session-utils-store.js";
import type { GatewaySessionRow } from "./session-utils.types.js";

export function resolveGatewaySessionDisplayName(key: string, entry?: SessionEntry) {
  const explicitLabel = normalizeOptionalString(entry?.label);
  if (explicitLabel !== undefined) {
    return explicitLabel;
  }
  const parsed = parseGroupKey(key);
  const isGroupSession = isGroupOrChannelDisplaySession(entry, parsed);
  const groupTitle = isGroupSession ? buildGroupDisplayTitle(entry ?? {}) : undefined;
  const channel = sessionDeliveryChannel(entry) ?? parsed?.channel;
  if (groupTitle !== undefined && channel !== "x") {
    return groupTitle;
  }
  const origin = sessionDeliveryOrigin(entry);
  const topicName = isGroupSession ? undefined : normalizeOptionalString(entry?.topicName);
  const privateTitle = supportsPrivateThreadTitles(channel);
  if (
    topicName !== undefined &&
    privateTitle &&
    // SDK writes can supply a destination without inbound chat metadata. Once
    // the title has an owner, only that exact destination may display it.
    (entry?.topicNameRoute === undefined
      ? origin?.provider === channel && origin?.chatType === "direct" && origin.threadId != null
      : entry.topicNameRoute !== null &&
        entry.topicNameRoute === deliveryThreadTitleRoute(entry.delivery))
  ) {
    return topicName;
  }
  // Reply initialization also copies ThreadLabel to displayName. Falling back
  // to this mirror would reveal a title we just rejected for this destination.
  const rejectedMirror =
    topicName !== undefined &&
    (privateTitle || entry?.topicNameRoute !== undefined) &&
    normalizeOptionalString(entry?.displayName) === topicName;
  const id = parsed?.id;
  const compactGroupFallback =
    isGroupSession && channel
      ? buildGroupDisplayName({
          provider: channel,
          subject: entry?.subject,
          topicName: entry?.topicName,
          groupChannel: entry?.groupChannel,
          space: entry?.space,
          id,
          key,
        })
      : undefined;
  const storedDisplayName =
    rejectedMirror ||
    ((channel === "imessage" || channel === "x") &&
      isGroupSession &&
      entry?.displayName === compactGroupFallback)
      ? undefined
      : entry?.displayName;
  const displayName =
    storedDisplayName ??
    groupTitle ??
    entry?.autoLabel ??
    (channel === "imessage" ? undefined : compactGroupFallback);
  if (displayName !== undefined) {
    return displayName;
  }
  if (parseAgentSessionKey(key)?.rest.startsWith("dashboard:")) {
    return undefined;
  }
  const originLabel = origin?.label;
  const originIsRouteIdentity = isRouteIdentityOriginLabel(originLabel, origin?.from);
  const originIsGenericGroupFallback =
    channel === "imessage" &&
    isGroupSession &&
    id != null &&
    originLabel?.toLowerCase() === `group id:${id.toLowerCase()}`;
  return originIsRouteIdentity || originIsGenericGroupFallback ? undefined : originLabel;
}

export function resolveGatewaySessionKind(key: string, entry?: SessionEntry) {
  const sessionKind = classifySessionKind(key, entry);
  const gatewayKind =
    sessionKind === "cron" || sessionKind === "spawn-child" ? "direct" : sessionKind;
  return gatewayKind;
}

type GatewaySessionRunState = {
  directActive: boolean;
  subagent: ReturnType<SessionListRowContext["subagentRuns"]["getSessionDisplayFacts"]>;
  fields: Pick<
    GatewaySessionRow,
    | "status"
    | "lastRunError"
    | "suppressErrorNotice"
    | "subagentRunState"
    | "hasActiveSubagentRun"
    | "startedAt"
    | "endedAt"
    | "runtimeMs"
  >;
};

export type GatewaySessionRunStateCache = {
  current?: {
    entry: SessionEntry | undefined;
    active: boolean;
    value: GatewaySessionRunState;
  };
};

export function projectGatewaySessionRunState(params: {
  key: string;
  projectRunProgress?: ReturnType<typeof prepareProjectedAgentRunProgressState>;
  visibleDescendantActivity?: boolean;
  cache?: GatewaySessionRunStateCache;
  parsedKey?: ReturnType<typeof parseAgentSessionKey>;
  entry?: SessionEntry;
  now: number;
  rowContext?: Pick<
    SessionListRowContext,
    "subagentRuns" | "projectedAgentRuns" | "projectedSubagentActivity"
  >;
}): GatewaySessionRunState {
  const { key, entry, now, rowContext } = params;
  const subagentRuns = rowContext?.subagentRuns ?? buildSubagentSessionListReadIndex(now);
  const subagent = subagentRuns.getSessionDisplayFacts(key, now);
  const liveSubagentRunActive = subagent?.active === true;
  const directActive =
    liveSubagentRunActive ||
    ((subagent !== null || entry?.spawnedBy !== undefined) &&
      rowContext?.projectedAgentRuns !== undefined &&
      (params.projectRunProgress
        ? params.projectRunProgress(rowContext.projectedAgentRuns)
        : resolveProjectedAgentRunProgressState({
            sessionKeys: [key],
            sessionId: entry?.sessionId,
            agentId:
              (params.parsedKey === undefined ? parseAgentSessionKey(key) : params.parsedKey)
                ?.agentId ?? "",
            index: rowContext.projectedAgentRuns,
          })) !== undefined);
  const hasActiveSubagentRun =
    directActive ||
    (params.visibleDescendantActivity ??
      (subagentRuns.countActiveDescendantRuns(key) > 0 ||
        rowContext?.projectedSubagentActivity?.has(key) === true));
  const previous = params.cache?.current;
  if (
    previous &&
    previous.entry === entry &&
    previous.value.subagent?.identity === subagent?.identity &&
    previous.value.subagent?.active === subagent?.active &&
    previous.active === hasActiveSubagentRun &&
    previous.value.directActive === directActive &&
    previous.value.subagent?.clock === subagent?.clock
  ) {
    return previous.value;
  }
  const fields: GatewaySessionRunState["fields"] = {
    status: entry?.status,
    lastRunError: entry?.lastRunError,
    suppressErrorNotice: entry?.suppressErrorNotice,
    subagentRunState: undefined,
    hasActiveSubagentRun: subagent || hasActiveSubagentRun ? hasActiveSubagentRun : undefined,
    startedAt: entry?.startedAt,
    endedAt: entry?.endedAt,
    runtimeMs: entry?.runtimeMs,
  };
  if (subagent) {
    const { endedAt, status: subagentStatus } = subagent;
    fields.subagentRunState = liveSubagentRunActive
      ? "active"
      : subagent.paused
        ? "paused"
        : typeof endedAt === "number" ||
            isTerminalSessionStatus(fields.status) ||
            typeof fields.endedAt === "number"
          ? "historical"
          : "interrupted";
    fields.status = liveSubagentRunActive
      ? subagentStatus
      : (fields.status ?? (typeof endedAt === "number" ? subagentStatus : undefined));
    const fallbackEndedAt =
      typeof fields.startedAt === "number" &&
      typeof endedAt === "number" &&
      fields.startedAt > endedAt
        ? undefined
        : endedAt;
    fields.startedAt = (liveSubagentRunActive ? undefined : fields.startedAt) ?? subagent.startedAt;
    fields.endedAt = liveSubagentRunActive ? endedAt : (fields.endedAt ?? fallbackEndedAt);
    fields.runtimeMs = liveSubagentRunActive
      ? subagent.runtimeMs
      : (fields.runtimeMs ??
        (typeof fallbackEndedAt === "number" ? subagent.runtimeMs : undefined));
  }
  const value = { directActive, subagent, fields };
  if (params.cache) {
    params.cache.current = {
      entry,
      active: hasActiveSubagentRun,
      value,
    };
  }
  return value;
}

export function resolveGatewaySessionGoal(
  entry: SessionEntry | undefined,
  now: number,
  usage:
    | Pick<SessionEntry, "totalTokens" | "totalTokensFresh" | "totalTokensVersion">
    | undefined = entry,
) {
  const goal = entry?.goal
    ? resolveSessionGoalDisplayState(
        { ...usage, goal: entry.goal, agentHarnessId: entry.agentHarnessId },
        now,
        { adoptFreshBaseline: false },
      )
    : undefined;
  return goal && projectSessionGoal(goal);
}

export function projectGatewaySessionActiveRun(
  active: ReturnType<SessionListActiveRunProjector> | undefined,
  status: GatewaySessionRow["status"],
): Pick<GatewaySessionRow, "status" | "hasActiveRun"> {
  return {
    hasActiveRun: active?.active,
    status: active?.active ? (active.status ?? "running") : status,
  };
}

export function applyGatewaySessionRowMode(
  row: GatewaySessionRow,
  rowMode: GatewaySessionRow["rowMode"],
): void {
  if (rowMode === "dashboard" || rowMode === "sidebar") {
    const fields =
      rowMode === "sidebar" ? SESSION_SIDEBAR_ROW_FIELDS : SESSION_DASHBOARD_ROW_FIELDS;
    for (const field of Object.keys(row)) {
      if (!fields.has(field)) {
        Reflect.deleteProperty(row, field);
      }
    }
    row.rowMode = rowMode;
  } else if (rowMode === "compact") {
    for (const field of SESSION_ROW_DETAIL_FIELDS) {
      delete row[field];
    }
    row.rowMode = "compact";
  }
}

export function projectPreparedSessionChild(
  child: SessionChildLink & { parsedKey?: ReturnType<typeof parseAgentSessionKey> },
  parentKey: string,
  now: number,
  rowContext: NonNullable<Parameters<typeof projectGatewaySessionRunState>[0]["rowContext"]>,
  hasActiveDescendantRun = false,
  visibleOnly = false,
) {
  const { directActive, fields } = projectGatewaySessionRunState({
    ...child,
    now,
    rowContext,
    visibleDescendantActivity: visibleOnly ? hasActiveDescendantRun : undefined,
  });
  const active =
    hasActiveDescendantRun ||
    fields.hasActiveSubagentRun ||
    fields.subagentRunState === "paused" ||
    (visibleOnly && rowContext.subagentRuns.retainsChildRun(parentKey, child.key));
  return projectSessionChildContribution(
    child,
    parentKey,
    now,
    rowContext,
    active,
    directActive || fields.subagentRunState === "paused",
  );
}

export function projectSessionChildContribution(
  child: SessionChildLink,
  parentKey: string,
  now: number,
  rowContext: Pick<SessionListRowContext, "subagentRuns">,
  active: boolean,
  directActive: boolean,
) {
  const propagates = active && shouldPropagateChildActivity(child.key, child.entry, parentKey);
  return {
    included: resolveSessionChildOwners({
      ...child,
      now,
      subagentRuns: rowContext.subagentRuns,
      hasActiveRun: active,
    }).includes(parentKey),
    active: propagates,
    directActive: propagates && directActive,
  };
}
