import { isRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeOptionalString,
  readNonBlankString,
  readStringValue,
} from "@openclaw/normalization-core/string-coerce";
import type {
  ApprovalExplanation,
  StreamApprovalProposal,
} from "../../../packages/gateway-protocol/src/schema/approvals.js";
import type { ApprovalScope } from "../../../src/infra/approval-scope.ts";
import { exceedsApprovalTextLimit } from "../../../src/infra/exec-approval-text-sanitize.ts";
import type { ExecApprovalCommandSpan } from "../../../src/infra/exec-approvals-core.ts";

export type ExecApprovalRequestPayload = {
  explanation?: ApprovalExplanation;
  command: string;
  /** Gateway-supplied turn attribution for display, never approval authority. */
  turnActor?: ApprovalTurnActor;
  warningText?: string | null;
  streamProposal?: StreamApprovalProposal;
  scope?: ApprovalScope | null;
  cwd?: string | null;
  host?: string | null;
  nodeId?: string | null;
  security?: string | null;
  ask?: string | null;
  agentId?: string | null;
  resolvedPath?: string | null;
  sessionKey?: string | null;
  runId?: string | null;
  commandSpans?: readonly ExecApprovalCommandSpan[];
  allowedDecisions?: readonly ExecApprovalDecision[];
};

export type ExecApprovalDecision = "allow-once" | "allow-always" | "deny";

export type ApprovalTurnActor = { id: string; label: string };

function parseApprovalExplanation(value: unknown): ApprovalExplanation | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const { agentPurpose, origin, actionClass, denyConsequence } = value;
  const bounded = (text: unknown, max: number): text is string =>
    typeof text === "string" && text.length > 0 && !exceedsApprovalTextLimit(text, max);
  if (
    (agentPurpose !== undefined && !bounded(agentPurpose, 240)) ||
    !bounded(origin, 240) ||
    !bounded(denyConsequence, 256) ||
    (actionClass !== "read" &&
      actionClass !== "write" &&
      actionClass !== "run" &&
      actionClass !== "spawn" &&
      actionClass !== "unknown")
  ) {
    return undefined;
  }
  return {
    ...(agentPurpose !== undefined ? { agentPurpose } : {}),
    origin,
    actionClass,
    denyConsequence,
  };
}

function parseApprovalTurnActor(value: unknown): ApprovalTurnActor | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const id = normalizeOptionalString(value.id);
  const label = normalizeOptionalString(value.label);
  return id && label ? { id, label } : undefined;
}

export type ExecApprovalRequest = {
  id: string;
  /** Canonical shellless review document, including the Control UI base path. */
  urlPath?: string;
  kind: "exec" | "plugin" | "system-agent";
  /** Exact recipient eligibility projected by the Gateway; never derived from turnActor. */
  canDecide?: boolean;
  request: ExecApprovalRequestPayload;
  pluginTitle?: string;
  pluginDescription?: string | null;
  pluginDetail?: string | null;
  pluginSeverity?: string | null;
  pluginId?: string | null;
  pluginActions?: unknown;
  proposalHash?: string | null;
  /** Canonical raising session when this request is projected into an ancestor session. */
  sourceSessionKey?: string | null;
  createdAtMs: number;
  expiresAtMs: number;
};

/** Presentation only: resolve always rechecks the Gateway's exact approval binding. */
export function canDecideApproval(approval: ExecApprovalRequest, canGrantApprovals: boolean) {
  return approval.canDecide ?? canGrantApprovals;
}

export type ExecApprovalPromptState = {
  client: {
    request(method: string, params?: unknown): Promise<unknown>;
  } | null;
  execApprovalQueue: ExecApprovalRequest[];
  execApprovalBusy: boolean;
  execApprovalErrors: Map<string, string>;
  execApprovalRefreshes?: Set<{ removedIds: Set<string> }>;
  execApprovalExpiryTimers?: Map<string, ReturnType<typeof globalThis.setTimeout>>;
  execApprovalChanged?: () => void;
};

const APPROVAL_ALREADY_RESOLVED = "APPROVAL_ALREADY_RESOLVED";
const APPROVAL_NOT_FOUND = "APPROVAL_NOT_FOUND";

function parseCommandSpans(
  value: unknown,
  commandLength: number,
): ExecApprovalRequestPayload["commandSpans"] {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const spans = value.filter(
    (item): item is NonNullable<ExecApprovalRequestPayload["commandSpans"]>[number] => {
      if (!isRecord(item)) {
        return false;
      }
      const { startIndex, endIndex } = item;
      return (
        Number.isSafeInteger(startIndex) &&
        Number.isSafeInteger(endIndex) &&
        typeof startIndex === "number" &&
        typeof endIndex === "number" &&
        startIndex >= 0 &&
        endIndex > startIndex &&
        endIndex <= commandLength
      );
    },
  );
  return spans.length > 0 ? spans : undefined;
}

function parseAllowedDecisions(value: unknown): ExecApprovalDecision[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const decisions = value.filter(
    (decision): decision is ExecApprovalDecision =>
      decision === "allow-once" || decision === "allow-always" || decision === "deny",
  );
  return decisions.length > 0 ? decisions : undefined;
}

function parseApprovalScope(value: unknown): ApprovalScope | null {
  if (!isRecord(value)) {
    return null;
  }
  switch (value.kind) {
    case "standing-grant":
      return typeof value.automation === "string" && typeof value.command === "string"
        ? {
            kind: "standing-grant",
            automation: value.automation,
            command: value.command,
            ...(typeof value.expiresInDays === "number"
              ? { expiresInDays: value.expiresInDays }
              : {}),
          }
        : null;
    case "message-send":
      return typeof value.target === "string" && typeof value.recipientCount === "number"
        ? {
            kind: "message-send",
            target: value.target,
            recipientCount: value.recipientCount,
            ...(isStringArray(value.recipients) ? { recipients: value.recipients } : {}),
            ...(value.audience === "internal" || value.audience === "external"
              ? { audience: value.audience }
              : {}),
          }
        : null;
    case "payment":
      return typeof value.amount === "string" &&
        typeof value.currency === "string" &&
        typeof value.target === "string"
        ? { kind: "payment", amount: value.amount, currency: value.currency, target: value.target }
        : null;
    case "external-post":
      return typeof value.target === "string" &&
        (value.visibility === "public" || value.visibility === "restricted")
        ? { kind: "external-post", target: value.target, visibility: value.visibility }
        : null;
    default:
      return null;
  }
}

function parseStreamProposal(value: unknown): ExecApprovalRequestPayload["streamProposal"] {
  return isRecord(value) &&
    typeof value.jobId === "string" &&
    typeof value.name === "string" &&
    (value.operation === "add" || value.operation === "update")
    ? { jobId: value.jobId, name: value.name, operation: value.operation }
    : undefined;
}

function parseApprovalRequested(
  kind: ExecApprovalRequest["kind"],
  payload: unknown,
): ExecApprovalRequest | null {
  if (!isRecord(payload) || !isRecord(payload.request)) {
    return null;
  }
  const id = normalizeOptionalString(payload.id);
  const request = payload.request;
  const createdAtMs = typeof payload.createdAtMs === "number" ? payload.createdAtMs : 0;
  const expiresAtMs = typeof payload.expiresAtMs === "number" ? payload.expiresAtMs : 0;
  if (!id || !createdAtMs || !expiresAtMs) {
    return null;
  }
  const base = {
    id,
    kind,
    createdAtMs,
    expiresAtMs,
    ...(typeof payload.canDecide === "boolean" ? { canDecide: payload.canDecide } : {}),
  };
  const turnActor = parseApprovalTurnActor(request.turnActor);
  const source = {
    agentId: readStringValue(request.agentId) ?? null,
    sessionKey: readStringValue(request.sessionKey) ?? null,
    ...(turnActor ? { turnActor } : {}),
    explanation: parseApprovalExplanation(request.explanation),
  };
  if (kind === "exec") {
    const command = readNonBlankString(request.command);
    return command
      ? {
          ...base,
          request: {
            ...source,
            command,
            warningText: readStringValue(request.warningText) ?? null,
            streamProposal: parseStreamProposal(request.streamProposal),
            cwd: readStringValue(request.cwd) ?? null,
            host: readStringValue(request.host) ?? null,
            nodeId: readStringValue(request.nodeId) ?? null,
            security: readStringValue(request.security) ?? null,
            ask: readStringValue(request.ask) ?? null,
            resolvedPath: readStringValue(request.resolvedPath) ?? null,
            runId: readStringValue(request.runId) ?? null,
            commandSpans: parseCommandSpans(request.commandSpans, command.length),
            allowedDecisions: parseAllowedDecisions(request.allowedDecisions),
            scope: parseApprovalScope(request.scope),
          },
        }
      : null;
  }
  const title = normalizeOptionalString(request.title);
  if (!title) {
    return null;
  }
  if (kind === "plugin") {
    return {
      ...base,
      request: {
        ...source,
        command: title,
        allowedDecisions: parseAllowedDecisions(request.allowedDecisions),
      },
      pluginTitle: title,
      pluginDescription: readStringValue(request.description) ?? null,
      pluginDetail: readStringValue(request.detail) ?? null,
      pluginSeverity: readStringValue(request.severity) ?? null,
      pluginId: readStringValue(request.pluginId) ?? null,
      pluginActions: request.actions,
    };
  }
  const description = readNonBlankString(request.description);
  const command = normalizeOptionalString(request.command);
  const proposalHash = normalizeOptionalString(request.proposalHash);
  if (!description || !command || !proposalHash) {
    return null;
  }
  return {
    ...base,
    request: { ...source, command, allowedDecisions: ["allow-once", "deny"] },
    pluginTitle: title,
    pluginDescription: description,
    proposalHash,
  };
}

export function parseApprovalResolvedEvent(event: string, payload: unknown): { id: string } | null {
  if (
    (event !== "exec.approval.resolved" &&
      event !== "plugin.approval.resolved" &&
      event !== "openclaw.approval.resolved") ||
    !isRecord(payload)
  ) {
    return null;
  }
  const id = normalizeOptionalString(payload.id);
  return id ? { id } : null;
}

export function parseApprovalRequestedEvent(
  event: string,
  payload: unknown,
): ExecApprovalRequest | null {
  const kind =
    event === "exec.approval.requested"
      ? "exec"
      : event === "plugin.approval.requested"
        ? "plugin"
        : event === "openclaw.approval.requested"
          ? "system-agent"
          : undefined;
  return kind ? parseApprovalRequested(kind, payload) : null;
}

export async function resolveApprovalRequest(
  client: NonNullable<ExecApprovalPromptState["client"]>,
  approval: ExecApprovalRequest,
  decision: ExecApprovalDecision,
): Promise<void> {
  await client.request("approval.resolve", {
    id: approval.id,
    kind: approval.kind,
    decision,
  });
}

/** The pending owner supplies complete reviewer-safe text; the hash binds its display. */
export async function loadSystemAgentApprovalEvidence(
  client: NonNullable<ExecApprovalPromptState["client"]>,
  id: string,
  proposalHash: string,
): Promise<string | null> {
  const pending = await client.request("openclaw.approval.list", {});
  if (!Array.isArray(pending)) {
    return null;
  }
  for (const value of pending) {
    if (
      !isRecord(value) ||
      (value.approvalKind !== undefined && value.approvalKind !== "system-agent")
    ) {
      continue;
    }
    const approval = parseApprovalRequested("system-agent", value);
    if (approval?.id === id && approval.proposalHash === proposalHash) {
      return approval.pluginDescription ?? null;
    }
  }
  return null;
}

function pruneExecApprovalQueue(queue: ExecApprovalRequest[]): ExecApprovalRequest[] {
  const now = Date.now();
  return queue.filter((entry) => entry.expiresAtMs > now);
}

export function isStaleApprovalResolutionError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  const record = isRecord(err) ? err : null;
  const reason = isRecord(record?.details)
    ? normalizeOptionalString(record.details.reason)
    : undefined;
  return (
    reason === APPROVAL_ALREADY_RESOLVED ||
    reason === APPROVAL_NOT_FOUND ||
    normalizeOptionalString(record?.gatewayCode) === APPROVAL_NOT_FOUND ||
    /unknown or expired approval id/i.test(err.message)
  );
}

function readRefreshedApprovals(
  result: PromiseSettledResult<unknown>,
  kind: ExecApprovalRequest["kind"],
  queue: ExecApprovalRequest[],
): ExecApprovalRequest[] {
  if (result.status === "rejected") {
    return pruneExecApprovalQueue(queue).filter((entry) => entry.kind === kind);
  }
  return Array.isArray(result.value)
    ? result.value.flatMap((entry) => {
        const parsed = parseApprovalRequested(kind, entry);
        return parsed ? [parsed] : [];
      })
    : [];
}

function sortApprovalsOldestFirst(queue: ExecApprovalRequest[]): ExecApprovalRequest[] {
  return queue.toSorted((a, b) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id));
}

function clearApprovalExpiryTimer(state: ExecApprovalPromptState, id: string): void {
  const timer = state.execApprovalExpiryTimers?.get(id);
  if (timer === undefined) {
    return;
  }
  globalThis.clearTimeout(timer);
  state.execApprovalExpiryTimers?.delete(id);
}

function scheduleApprovalExpiryPrune(
  state: ExecApprovalPromptState,
  entry: ExecApprovalRequest,
): void {
  clearApprovalExpiryTimer(state, entry.id);
  const timer = globalThis.setTimeout(
    () => {
      const trackedTimer = state.execApprovalExpiryTimers?.get(entry.id);
      if (trackedTimer !== undefined && trackedTimer !== timer) {
        return;
      }
      state.execApprovalExpiryTimers?.delete(entry.id);
      const hadEntry = state.execApprovalQueue.some((item) => item.id === entry.id);
      removeExecApprovalFromState(state, entry.id);
      if (hadEntry) {
        state.execApprovalChanged?.();
      }
    },
    Math.max(0, entry.expiresAtMs - Date.now() + 500),
  );
  state.execApprovalExpiryTimers?.set(entry.id, timer);
}

function removeExecApprovalFromState(state: ExecApprovalPromptState, id: string): void {
  clearApprovalExpiryTimer(state, id);
  state.execApprovalQueue = pruneExecApprovalQueue(state.execApprovalQueue).filter(
    (entry) => entry.id !== id,
  );
  state.execApprovalErrors.delete(id);
}

export function clearExecApprovalTimers(state: ExecApprovalPromptState): void {
  state.execApprovalExpiryTimers?.forEach((timer) => globalThis.clearTimeout(timer));
  state.execApprovalExpiryTimers?.clear();
}

export function enqueueExecApprovalPrompt(
  state: ExecApprovalPromptState,
  entry: ExecApprovalRequest,
): void {
  const next = pruneExecApprovalQueue(state.execApprovalQueue).filter(
    (item) => item.id !== entry.id,
  );
  next.push(entry);
  state.execApprovalQueue = sortApprovalsOldestFirst(next);
  scheduleApprovalExpiryPrune(state, entry);
}

export async function refreshPendingApprovalQueue(
  state: ExecApprovalPromptState,
  options?: {
    isCurrentClient?: (client: NonNullable<ExecApprovalPromptState["client"]>) => boolean;
  },
): Promise<boolean> {
  const client = state.client;
  if (!client) {
    return false;
  }
  if (options?.isCurrentClient && !options.isCurrentClient(client)) {
    return false;
  }
  const refresh = { removedIds: new Set<string>() };
  const refreshes = (state.execApprovalRefreshes ??= new Set());
  refreshes.add(refresh);
  const refreshStartedWith = pruneExecApprovalQueue(state.execApprovalQueue);
  try {
    const [execResult, pluginResult, systemAgentResult] = await Promise.allSettled([
      client.request("exec.approval.list", {}),
      client.request("plugin.approval.list", {}),
      client.request("openclaw.approval.list", {}),
    ]);
    const refreshedApprovals = [
      ...readRefreshedApprovals(execResult, "exec", state.execApprovalQueue),
      ...readRefreshedApprovals(pluginResult, "plugin", state.execApprovalQueue),
      ...readRefreshedApprovals(systemAgentResult, "system-agent", state.execApprovalQueue),
    ];
    const currentQueue = state.execApprovalQueue;
    const removedDuringRefresh = refresh.removedIds;
    const refreshStartIds = new Set(refreshStartedWith.map((entry) => entry.id));
    const prunedCurrentQueue = pruneExecApprovalQueue(currentQueue);
    const currentQueueIds = new Set(prunedCurrentQueue.map((entry) => entry.id));
    const currentRefreshed = pruneExecApprovalQueue(refreshedApprovals).filter(
      (entry) =>
        !removedDuringRefresh.has(entry.id) &&
        (!refreshStartIds.has(entry.id) || currentQueueIds.has(entry.id)),
    );
    const incomingIds = new Set(currentRefreshed.map((entry) => entry.id));
    const arrivedDuringRefresh = prunedCurrentQueue.filter(
      (entry) => !refreshStartIds.has(entry.id) && !incomingIds.has(entry.id),
    );
    const refreshed = sortApprovalsOldestFirst([...currentRefreshed, ...arrivedDuringRefresh]);
    if (options?.isCurrentClient && !options.isCurrentClient(client)) {
      return false;
    }
    state.execApprovalQueue = refreshed;
    const refreshedIds = new Set(refreshed.map((entry) => entry.id));
    for (const id of state.execApprovalErrors.keys()) {
      if (!refreshedIds.has(id)) {
        state.execApprovalErrors.delete(id);
      }
    }
    for (const id of state.execApprovalExpiryTimers?.keys() ?? []) {
      if (!refreshedIds.has(id)) {
        clearApprovalExpiryTimer(state, id);
      }
    }
    for (const entry of refreshed) {
      scheduleApprovalExpiryPrune(state, entry);
    }
    return [execResult, pluginResult, systemAgentResult].every(
      (result) => result.status === "fulfilled",
    );
  } finally {
    refreshes.delete(refresh);
    if (refreshes.size === 0) {
      state.execApprovalRefreshes = undefined;
    }
  }
}

export function clearResolvedExecApprovalPrompt(state: ExecApprovalPromptState, id: string): void {
  removeExecApprovalFromState(state, id);
  for (const refresh of state.execApprovalRefreshes ?? []) {
    refresh.removedIds.add(id);
  }
}
