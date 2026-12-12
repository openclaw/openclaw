import {
  asNonNegativeFiniteNumber,
  asPositiveFiniteNumber,
} from "@openclaw/normalization-core/number-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { SessionsListParams } from "../../packages/gateway-protocol/src/index.js";
import type { readBackgroundProcessActivity } from "../agents/bash-process-observation.js";
import {
  getSubagentChildControllerSessionKey,
  type readLiveSessionSubagentYieldWait,
} from "../agents/subagents/registry/subagent-registry-read.js";
import { RECENT_ENDED_SUBAGENT_CHILD_SESSION_MS } from "../agents/subagents/registry/subagent-run-liveness.js";
import { isTerminalSessionStatus, type SessionEntry } from "../config/sessions.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { parseAgentSessionKey } from "../sessions/session-key-utils.js";
import { estimateAggregateUsageCost } from "../utils/usage-format.js";
import { deriveGoalSessionTitle } from "./derive-goal-session-title.js";
import { resolveSessionStoreKey } from "./session-store-key.js";
import type { SessionListRowContext } from "./session-utils-contracts.js";
import type { GatewaySessionRow } from "./session-utils.types.js";

export type SessionActivityFields = Pick<
  GatewaySessionRow,
  "backgroundProcessCount" | "waitingForBackgroundProcess" | "yieldWaitReasons"
>;

export function applySessionYieldWait(
  row: SessionActivityFields,
  {
    background,
    subagent: subagentWait,
  }: {
    background: ReturnType<typeof readBackgroundProcessActivity>;
    subagent: ReturnType<typeof readLiveSessionSubagentYieldWait>;
  },
) {
  if (background.count > 0) {
    row.backgroundProcessCount = background.count;
  }
  if (subagentWait || background.waiting) {
    row.yieldWaitReasons = [];
    if (subagentWait === "children") {
      row.yieldWaitReasons.push("children");
    }
    if (background.waiting) {
      row.yieldWaitReasons.push("background-command");
      row.waitingForBackgroundProcess = true;
    }
    if (subagentWait === "message") {
      row.yieldWaitReasons.push("message");
    }
  }
}

export function prepareGatewaySessionBackgroundProcessScope(params: {
  cfg: OpenClawConfig;
  key: string;
  agentId: string;
  entry?: Pick<SessionEntry, "sessionId">;
}) {
  return {
    scopeKeys: [
      resolveSessionStoreKey({
        cfg: params.cfg,
        sessionKey: params.key,
        storeAgentId: params.agentId,
      }),
      params.key,
      params.entry?.sessionId ?? "",
    ],
    agentId: params.agentId,
  };
}

export function matchesSessionArchiveFilter(
  entry: Pick<SessionEntry, "archivedAt">,
  archived: SessionsListParams["archived"],
) {
  return archived === "all" || (entry.archivedAt !== undefined) === (archived === true);
}

export function deriveSessionTitle(
  entry: SessionEntry | undefined,
  firstUserMessage?: string | null,
  externalDisplayName?: string | null,
): string | undefined {
  if (!entry) {
    return undefined;
  }

  // When no model label was persisted, prefer a task-bearing sentence over a
  // raw first-bubble truncation so Control UI and gateway clients stay readable.
  // Derived titles are human content only; UI/TUI/ACP own key-based fallbacks,
  // which an id prefix here would mask.
  return (
    normalizeOptionalString(entry.label) ??
    normalizeOptionalString(externalDisplayName) ??
    normalizeOptionalString(entry.displayName) ??
    normalizeOptionalString(entry.subject) ??
    (deriveGoalSessionTitle(firstUserMessage) || undefined)
  );
}

export function prepareSessionTitleRead(
  entry: SessionEntry | undefined,
  displayName: string | undefined,
  opts: { includeDerivedTitles?: boolean; includeLastMessage?: boolean },
) {
  if (!entry?.sessionId || !(opts.includeDerivedTitles || opts.includeLastMessage)) {
    return undefined;
  }
  // Metadata wins over transcript text in both scalar and tool rows. Carry
  // that result forward so title-only reads do not hydrate discarded payloads.
  const derivedTitle = opts.includeDerivedTitles
    ? deriveSessionTitle(entry, undefined, displayName)
    : undefined;
  return {
    derivedTitle,
    needsTranscript: opts.includeLastMessage || !derivedTitle,
  };
}

export function resolveEstimatedSessionCostUsd(params: {
  provider?: string;
  model?: string;
  entry?: Pick<
    SessionEntry,
    "estimatedCostUsd" | "inputTokens" | "outputTokens" | "cacheRead" | "cacheWrite" | "usageReport"
  >;
  explicitCostUsd?: number;
  rowContext?: SessionListRowContext;
}): number | undefined {
  if (params.entry?.usageReport?.state === "unavailable") {
    return undefined;
  }
  const explicitCostUsd = asNonNegativeFiniteNumber(
    params.explicitCostUsd ?? params.entry?.estimatedCostUsd,
  );
  if (explicitCostUsd !== undefined) {
    return explicitCostUsd;
  }
  const input = asPositiveFiniteNumber(params.entry?.inputTokens);
  const output = asPositiveFiniteNumber(params.entry?.outputTokens);
  const cacheRead = asPositiveFiniteNumber(params.entry?.cacheRead);
  const cacheWrite = asPositiveFiniteNumber(params.entry?.cacheWrite);
  if (
    input === undefined &&
    output === undefined &&
    cacheRead === undefined &&
    cacheWrite === undefined
  ) {
    return undefined;
  }
  const cost = params.rowContext?.modelCostPricing?.resolve(params.provider, params.model);
  if (!cost) {
    return undefined;
  }
  const estimated = estimateAggregateUsageCost({
    usage: {
      ...(input !== undefined ? { input } : {}),
      ...(output !== undefined ? { output } : {}),
      ...(cacheRead !== undefined ? { cacheRead } : {}),
      ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    },
    cost,
  });
  return asNonNegativeFiniteNumber(estimated);
}

const STALE_STORE_ONLY_CHILD_LINK_MS = 60 * 60 * 1_000;

export function isFinitePositiveTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function storeOnlyChildLinkExpiresAt(entry: SessionEntry): number {
  if (isTerminalSessionStatus(entry.status) || isFinitePositiveTimestamp(entry.endedAt)) {
    const endedAt = isFinitePositiveTimestamp(entry.endedAt) ? entry.endedAt : entry.updatedAt;
    return isFinitePositiveTimestamp(endedAt)
      ? endedAt + RECENT_ENDED_SUBAGENT_CHILD_SESSION_MS
      : -Infinity;
  }
  return isFinitePositiveTimestamp(entry.startedAt)
    ? Infinity
    : isFinitePositiveTimestamp(entry.updatedAt)
      ? entry.updatedAt + STALE_STORE_ONLY_CHILD_LINK_MS
      : -Infinity;
}

function shouldKeepStoreOnlyChildLink(entry: SessionEntry, now: number): boolean {
  return now <= storeOnlyChildLinkExpiresAt(entry);
}

function hasDurableChildLink(rest: string | undefined, entry: SessionEntry): boolean {
  return (
    !entry.acp &&
    !rest?.startsWith("acp:") &&
    (rest?.startsWith("subagent:") === true ||
      (Boolean(entry.spawnedBy) && (entry.spawnDepth ?? 0) > 0))
  );
}

/** The next clock-only navigation change; execution/reservation changes invalidate separately. */
export function sessionChildLinkExpiresAt(
  key: string,
  entry: SessionEntry,
  subagentRuns: SessionListRowContext["subagentRuns"],
  now: number,
): number {
  const parsed = parseAgentSessionKey(key);
  if (
    hasDurableChildLink(parsed?.rest, entry) ||
    (entry.parentSessionKey && parsed?.rest.startsWith("dashboard:")) ||
    (!entry.parentSessionKey && !entry.spawnedBy)
  ) {
    return Infinity;
  }
  const run = subagentRuns.getSessionDisplayFacts(key, now);
  const expires = run ? run.childLinkExpiresAt : storeOnlyChildLinkExpiresAt(entry);
  return expires >= now ? expires : Infinity;
}

const emptyChildOwners: readonly string[] = Object.freeze([]);

/** Only the current executor/reservation can confer control; display snapshots cannot. */
export function resolveSessionChildController(
  key: string,
  entry: SessionEntry,
  parentSessionKey?: string,
): string | undefined {
  if (
    parentSessionKey &&
    parentSessionKey !== entry.parentSessionKey &&
    parentSessionKey !== entry.spawnedBy
  ) {
    return undefined;
  }
  return getSubagentChildControllerSessionKey(key, entry);
}

/** Promotion cuts navigation activity, not a live controller's ownership. */
export function shouldPropagateChildActivity(
  key: string,
  entry: SessionEntry,
  ownerSessionKey: string,
): boolean {
  return (
    entry.sidebarRoot !== true ||
    parseAgentSessionKey(key)?.rest.startsWith("subagent:") === true ||
    resolveSessionChildController(key, entry) === ownerSessionKey
  );
}

const sessionChildOwners = new WeakMap<
  SessionEntry,
  {
    key: string;
    controller?: string;
    parent?: string;
    owners: readonly string[];
  }
>();

/** Reuse owner identities, but recheck time and live authority on every read. */
export function resolveSessionChildOwners(params: {
  key: string;
  parsedKey?: ReturnType<typeof parseAgentSessionKey>;
  entry: SessionEntry;
  now: number;
  subagentRuns: SessionListRowContext["subagentRuns"];
  hasActiveRun?: boolean;
}): readonly string[] {
  const { key, entry, now } = params;
  const controller = resolveSessionChildController(key, entry);
  let parent: string | undefined;
  if (entry.parentSessionKey || entry.spawnedBy) {
    const parsed = params.parsedKey === undefined ? parseAgentSessionKey(key) : params.parsedKey;
    const rest = parsed?.rest;
    const native = hasDurableChildLink(rest, entry);
    // Native lineage is a durable relationship, not a retained-run lease. Saved
    // dashboard navigation keeps its existing lifetime. Other store-only rows
    // retain the bounded fallback rather than acquiring permanent authority.
    let keep = native || params.hasActiveRun;
    if (!keep) {
      const { subagentRuns } = params;
      const latest = subagentRuns.getSessionDisplayFacts(key, now);
      keep = latest
        ? latest.retainChildLink || subagentRuns.countActiveDescendantRuns(key) > 0
        : shouldKeepStoreOnlyChildLink(entry, now);
    }
    const explicitParent =
      keep || rest?.startsWith("dashboard:")
        ? normalizeOptionalString(entry.parentSessionKey)
        : undefined;
    const spawner = keep ? normalizeOptionalString(entry.spawnedBy) : undefined;
    // Modern explicit lineage remains readable during foreign control. Legacy
    // spawnedBy-only facts yield to a verified active controller. Neither grants
    // permission to take over that execution (delivery checks the current owner).
    parent = explicitParent ?? (!controller || controller === spawner ? spawner : undefined);
  }
  const cached = sessionChildOwners.get(entry);
  if (cached?.key === key && cached.controller === controller && cached.parent === parent) {
    return cached.owners;
  }
  const owners: string[] = [];
  if (controller && controller !== key) {
    owners.push(controller);
  }
  if (parent && parent !== key && parent !== controller) {
    owners.push(parent);
  }
  const result = owners.length ? Object.freeze(owners) : emptyChildOwners;
  sessionChildOwners.set(entry, {
    key,
    controller,
    parent,
    owners: result,
  });
  return result;
}

/** Compare committed entries within one session identity, not the passage of time. */
export function sessionEntryChildOwnersChanged(
  key: string,
  previous: SessionEntry,
  next: SessionEntry,
  now: number,
  readSubagentRuns: (now: number) => SessionListRowContext["subagentRuns"] | undefined,
): boolean {
  // Without a persisted link neither entry can change the independent live controller.
  if (
    previous === next ||
    (!previous.parentSessionKey && !previous.spawnedBy && !next.parentSessionKey && !next.spawnedBy)
  ) {
    return false;
  }
  const parsedKey = parseAgentSessionKey(key);
  const durable = hasDurableChildLink(parsedKey?.rest, previous);
  if (
    previous.parentSessionKey === next.parentSessionKey &&
    previous.spawnedBy === next.spawnedBy &&
    durable === hasDurableChildLink(parsedKey?.rest, next) &&
    (durable ||
      shouldKeepStoreOnlyChildLink(previous, now) === shouldKeepStoreOnlyChildLink(next, now))
  ) {
    return false;
  }
  const subagentRuns = readSubagentRuns(now);
  // While the registry recovers, do not certify a possible entry-driven change as unchanged.
  if (!subagentRuns) {
    return true;
  }
  const lineage = { key, parsedKey, entry: previous, now, subagentRuns };
  const before = resolveSessionChildOwners(lineage);
  lineage.entry = next;
  const after = resolveSessionChildOwners(lineage);
  return before.length !== after.length || before.some((owner) => !after.includes(owner));
}

export type SessionChildLink = {
  key: string;
  entry: SessionEntry;
  agentId?: string;
  storePath?: string;
};

/** Select canonical children; retained run results cannot create session links. */
export function readStoreChildSessionLinks(params: {
  store: Record<string, SessionEntry>;
  key: string;
  subagentRunsByChildSessionKey: SessionListRowContext["subagentRunsByChildSessionKey"];
}): SessionChildLink[] | undefined {
  const children: SessionChildLink[] = [];
  // One store pass discovers both persisted navigation and runtime-only controller links.
  for (const [key, entry] of Object.entries(params.store)) {
    if (key === params.key || !params.key) {
      continue;
    }
    const runs = params.subagentRunsByChildSessionKey.get(key.trim()) ?? [];
    const owners = [
      ...runs.map(
        (run) =>
          normalizeOptionalString(run.controllerSessionKey) ||
          normalizeOptionalString(run.requesterSessionKey),
      ),
      normalizeOptionalString(entry.spawnedBy),
      normalizeOptionalString(entry.parentSessionKey),
    ];
    if (owners.includes(params.key)) {
      children.push({ key, entry });
    }
  }
  return children.length ? children : undefined;
}
