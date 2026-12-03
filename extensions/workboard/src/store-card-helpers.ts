import { randomUUID } from "node:crypto";
import {
  WORKBOARD_STATUSES,
  type WorkboardAttemptStatus,
  type WorkboardCard,
  type WorkboardDiagnostic,
  type WorkboardEvent,
  type WorkboardExecution,
  type WorkboardMetadata,
  type WorkboardNotification,
  type WorkboardRunAttempt,
  type WorkboardStatus,
} from "@openclaw/workboard-contract";
import { safeEqualSecret } from "openclaw/plugin-sdk/security-runtime";
import { isRecord, normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  BLOCKED_TOO_LONG_MS,
  MAX_CARD_ATTEMPTS,
  MAX_CARD_COMMENTS,
  MAX_CARD_EVENTS,
  MAX_WORKER_CONTEXT_PARENTS,
  MAX_WORKER_CONTEXT_RECENT_CARDS,
  READY_STRANDED_MS,
  RUNNING_HEARTBEAT_STALE_MS,
} from "./store-constants.js";
import type { WorkboardMutationScope } from "./store-inputs.js";
import { capText, normalizeTimestamp, removeUndefinedMetadataFields } from "./store-normalizers.js";

export function compareCards(left: WorkboardCard, right: WorkboardCard): number {
  if (left.status !== right.status) {
    return WORKBOARD_STATUSES.indexOf(left.status) - WORKBOARD_STATUSES.indexOf(right.status);
  }
  if (left.position !== right.position) {
    return left.position - right.position;
  }
  return left.createdAt - right.createdAt;
}

export function cardSessionKey(card: WorkboardCard): string | undefined {
  return card.sessionKey ?? card.execution?.sessionKey;
}

export function cardRunId(card: WorkboardCard): string | undefined {
  return card.runId ?? card.execution?.runId;
}

function executionAttemptStatus(execution: WorkboardExecution): WorkboardAttemptStatus {
  if (execution.status === "running") {
    return "running";
  }
  if (execution.status === "blocked") {
    return "blocked";
  }
  if (execution.status === "done" || execution.status === "review") {
    return "succeeded";
  }
  return "stopped";
}

export function syncExecutionAttemptMetadata(
  metadata: WorkboardMetadata,
  execution: WorkboardExecution | undefined,
  now: number,
): WorkboardMetadata {
  if (!execution) {
    return metadata;
  }
  const attemptStatus = executionAttemptStatus(execution);
  const attempts = [...(metadata.attempts ?? [])];
  const existingIndex = attempts.findIndex((attempt) =>
    execution.runId
      ? attempt.runId === execution.runId
      : execution.sessionKey
        ? !attempt.runId && attempt.sessionKey === execution.sessionKey
        : !attempt.runId && !attempt.sessionKey,
  );
  const existingAttempt = existingIndex >= 0 ? attempts[existingIndex] : undefined;
  const nextAttempt: WorkboardRunAttempt = {
    id: existingAttempt?.id ?? randomUUID(),
    status: attemptStatus,
    startedAt: existingAttempt?.startedAt ?? execution.startedAt,
    mode: execution.mode,
    ...(execution.engine ? { engine: execution.engine } : {}),
    ...(execution.model ? { model: execution.model } : {}),
    ...(execution.sessionKey ? { sessionKey: execution.sessionKey } : {}),
    ...(execution.runId ? { runId: execution.runId } : {}),
    ...(attemptStatus !== "running" && { endedAt: execution.updatedAt || now }),
    ...(attemptStatus !== "succeeded" && existingAttempt?.error
      ? { error: existingAttempt.error }
      : {}),
  };
  if (existingIndex >= 0) {
    attempts[existingIndex] = nextAttempt;
  } else {
    attempts.push(nextAttempt);
  }
  const previousFailed =
    existingAttempt?.status === "blocked" || existingAttempt?.status === "failed";
  const attemptFailed = attemptStatus === "blocked";
  const failureCount = attemptFailed
    ? previousFailed
      ? metadata.failureCount
      : (metadata.failureCount ?? 0) + 1
    : attemptStatus === "succeeded"
      ? 0
      : metadata.failureCount;
  return removeUndefinedMetadataFields({
    ...metadata,
    attempts: attempts.slice(-MAX_CARD_ATTEMPTS),
    failureCount,
  });
}

export function appendEvent(
  card: WorkboardCard,
  event: Omit<WorkboardEvent, "id" | "at">,
  at = Date.now(),
): WorkboardEvent[] {
  return [
    ...(card.events ?? []),
    {
      id: randomUUID(),
      at,
      ...event,
    },
  ].slice(-MAX_CARD_EVENTS);
}

export function appendComment(
  comments: WorkboardMetadata["comments"],
  body: string | undefined,
  now?: number,
): WorkboardMetadata["comments"] {
  return body
    ? [...(comments ?? []), { id: randomUUID(), body, createdAt: now ?? Date.now() }].slice(
        -MAX_CARD_COMMENTS,
      )
    : comments;
}

function metadataEntriesChanged(
  existing: WorkboardCard,
  next: WorkboardCard,
  key:
    | "comments"
    | "links"
    | "proof"
    | "artifacts"
    | "attachments"
    | "workerLogs"
    | "notifications",
): boolean {
  const previous = existing.metadata?.[key];
  const current = next.metadata?.[key];
  const latestId = current?.at(-1)?.id;
  return (
    (previous?.length ?? 0) !== (current?.length ?? 0) ||
    Boolean(latestId && latestId !== previous?.at(-1)?.id)
  );
}

export function lifecycleStatusSourceUpdatedAtFromPatch(metadata: unknown): number | undefined {
  if (!isRecord(metadata) || !Object.hasOwn(metadata, "lifecycleStatusSourceUpdatedAt")) {
    return undefined;
  }
  return normalizeTimestamp(metadata.lifecycleStatusSourceUpdatedAt, 0);
}

function latestStatusTransitionAt(card: WorkboardCard): number | undefined {
  for (let index = (card.events?.length ?? 0) - 1; index >= 0; index -= 1) {
    const event = card.events?.[index];
    if (
      (event?.kind === "moved" || event?.kind === "created") &&
      ((event.kind === "created" && card.status !== "todo") ||
        (event.kind === "moved" && event.fromStatus !== event.toStatus)) &&
      event.toStatus === card.status
    ) {
      return event.at;
    }
  }
  return undefined;
}

export function shouldSkipPersistedLifecycleStatusUpdate(
  existing: WorkboardCard,
  sourceUpdatedAt: number,
): boolean {
  const lifecycleStatusSourceUpdatedAt = existing.metadata?.lifecycleStatusSourceUpdatedAt;
  if (lifecycleStatusSourceUpdatedAt !== undefined) {
    return sourceUpdatedAt < lifecycleStatusSourceUpdatedAt;
  }
  const statusTransitionAt = latestStatusTransitionAt(existing);
  return statusTransitionAt !== undefined && sourceUpdatedAt < statusTransitionAt;
}

export function shouldSyncWorkboardLifecycleStatus(
  card: WorkboardCard,
  target: WorkboardStatus | undefined,
): boolean {
  if (!target || card.status === target) {
    return false;
  }
  if (target === "running") {
    return card.status === "backlog" || card.status === "todo" || card.status === "ready";
  }
  return (
    (target === "blocked" || target === "review") &&
    (card.status === "running" || card.status === "todo" || card.status === "ready")
  );
}

export function updateEvent(
  existing: WorkboardCard,
  next: WorkboardCard,
): Omit<WorkboardEvent, "id" | "at"> {
  if (
    existing.metadata?.workerProtocol?.state !== next.metadata?.workerProtocol?.state &&
    next.metadata?.workerProtocol?.state === "violated"
  ) {
    return { kind: "protocol_violation" };
  }
  if (existing.status !== next.status || existing.position !== next.position) {
    return {
      kind: "moved",
      fromStatus: existing.status,
      toStatus: next.status,
    };
  }
  if (cardSessionKey(existing) !== cardSessionKey(next)) {
    return {
      kind: "linked",
      ...(cardSessionKey(next) ? { sessionKey: cardSessionKey(next) } : {}),
    };
  }
  if (existing.metadata?.claim?.token !== next.metadata?.claim?.token) {
    return { kind: "claimed" };
  }
  if (existing.metadata?.claim?.lastHeartbeatAt !== next.metadata?.claim?.lastHeartbeatAt) {
    return { kind: "heartbeat" };
  }
  if (
    existing.execution?.status !== next.execution?.status ||
    existing.execution?.engine !== next.execution?.engine ||
    cardRunId(existing) !== cardRunId(next)
  ) {
    const existingAttempts = existing.metadata?.attempts ?? [];
    const nextAttempts = next.metadata?.attempts ?? [];
    const latestAttempt = nextAttempts.at(-1);
    const attemptStarted = nextAttempts.length > existingAttempts.length;
    const previousAttempt =
      !attemptStarted && latestAttempt
        ? existingAttempts.find((attempt) => attempt.id === latestAttempt.id)
        : undefined;
    if (attemptStarted || (latestAttempt && previousAttempt?.status !== latestAttempt.status)) {
      return {
        kind: attemptStarted ? "attempt_started" : "attempt_updated",
        ...(latestAttempt?.sessionKey ? { sessionKey: latestAttempt.sessionKey } : {}),
        ...(latestAttempt?.runId ? { runId: latestAttempt.runId } : {}),
      };
    }
    return {
      kind: "execution_updated",
      ...(cardSessionKey(next) ? { sessionKey: cardSessionKey(next) } : {}),
      ...(cardRunId(next) ? { runId: cardRunId(next) } : {}),
    };
  }
  for (const [key, kind] of [
    ["comments", "comment_added"],
    ["links", "link_added"],
    ["proof", "proof_added"],
    ["artifacts", "artifact_added"],
  ] as const) {
    if (metadataEntriesChanged(existing, next, key)) {
      return { kind };
    }
  }
  if (metadataEntriesChanged(existing, next, "attachments")) {
    return (next.metadata?.attachments?.length ?? 0) > (existing.metadata?.attachments?.length ?? 0)
      ? { kind: "attachment_added" }
      : { kind: "edited" };
  }
  if (
    existing.metadata?.workerProtocol?.state !== next.metadata?.workerProtocol?.state ||
    metadataEntriesChanged(existing, next, "workerLogs")
  ) {
    return { kind: "orchestration" };
  }
  if ((existing.metadata?.diagnostics?.length ?? 0) !== (next.metadata?.diagnostics?.length ?? 0)) {
    return { kind: "diagnostic" };
  }
  if (metadataEntriesChanged(existing, next, "notifications")) {
    return { kind: "notification" };
  }
  if (
    existing.metadata?.automation?.dispatchCount !== next.metadata?.automation?.dispatchCount ||
    existing.metadata?.automation?.lastDispatchAt !== next.metadata?.automation?.lastDispatchAt
  ) {
    return { kind: "dispatch" };
  }
  if (!existing.metadata?.archivedAt && next.metadata?.archivedAt) {
    return { kind: "archived" };
  }
  if (existing.metadata?.archivedAt && !next.metadata?.archivedAt) {
    return { kind: "unarchived" };
  }
  if (!existing.metadata?.stale && next.metadata?.stale) {
    return { kind: "stale" };
  }
  return { kind: "edited" };
}

export function cardHasRunAttempt(card: WorkboardCard, runId: string): boolean {
  return Boolean(card.metadata?.attempts?.some((attempt) => attempt.runId === runId));
}

export function assertCanMutateClaimedCard(
  card: WorkboardCard,
  scope: WorkboardMutationScope | undefined,
) {
  if (!scope) {
    return;
  }
  // A retry keeps the agent (claim owner) and often the session, so only the run id tells a
  // superseded attempt that finished late apart from the card's current one.
  const runId = normalizeOptionalString(scope.runId);
  if (runId && runId !== card.runId && cardHasRunAttempt(card, runId)) {
    throw new Error(
      `run ${runId} was superseded by a retry of this card; it can no longer change the card. Report its result in your reply instead.`,
    );
  }
  const claim = card.metadata?.claim;
  if (!claim) {
    return;
  }
  const ownerId = normalizeOptionalString(scope.ownerId);
  const token = normalizeOptionalString(scope.token);
  if (claim.ownerId !== ownerId && !safeEqualSecret(token, claim.token)) {
    throw new Error(`card is claimed by ${claim.ownerId}.`);
  }
}

class WorkboardAcceptanceRefusedError extends Error {
  constructor(message: string) {
    super(message);
    // The name lets Gateway tool invocation return the actionable message.
    this.name = "ToolInputError";
  }
}

/** The owner a scoped write acts as: the calling agent, else the claim owner its token proved. */
export function mutationActorId(
  card: WorkboardCard,
  scope: WorkboardMutationScope | undefined,
): string | undefined {
  return normalizeOptionalString(scope?.ownerId) ?? card.metadata?.claim?.ownerId;
}

/**
 * The one settle check: `updateCard` runs it on every card write, so no store method
 * decides it alone. A write settles a pending result when it changes the card's status
 * or clears `awaitingAcceptance`: `done` accepts it, anything else sends it back. The
 * owner that reported it (`autoCompletedBy`) may do neither, or it could shed the marker
 * and then move the card to `done`. It can still revise the result in place (claim +
 * complete keeps `review` and re-stamps it). The operator and the system (`null`) and any
 * other owner can settle it. Results reported by older builds name no reporter, so any
 * actor settles them. A settling write that names no actor comes from a writer that was
 * never wired to this check, and it fails instead of settling unchecked.
 */
export function assertCanSettlePendingResult(
  existing: WorkboardCard,
  next: Pick<WorkboardCard, "status" | "metadata">,
  actor: WorkboardMutationScope | null | undefined,
) {
  const { awaitingAcceptance, autoCompletedBy } = existing.metadata?.automation ?? {};
  if (
    !awaitingAcceptance ||
    (next.status === existing.status && next.metadata?.automation?.awaitingAcceptance)
  ) {
    return;
  }
  if (actor === undefined) {
    throw new Error("Workboard write would settle a pending result without naming its actor.");
  }
  if (actor && autoCompletedBy && mutationActorId(existing, actor) === autoCompletedBy) {
    throw new WorkboardAcceptanceRefusedError(
      `card awaits acceptance of the result ${autoCompletedBy} reported; only the operator or another agent can accept it (done) or send it back. To revise it, claim the card and complete it again.`,
    );
  }
}

export function retryBudgetExhausted(card: WorkboardCard): boolean {
  const maxRetries = card.metadata?.automation?.maxRetries;
  return Boolean(maxRetries && (card.metadata?.failureCount ?? 0) > maxRetries);
}

export function mergeDiagnostics(
  previous: readonly WorkboardDiagnostic[] | undefined,
  next: WorkboardDiagnostic[],
): WorkboardDiagnostic[] {
  const byKind = new Map(previous?.map((entry) => [entry.kind, entry]));
  return next.map((entry) => {
    const prior = byKind.get(entry.kind);
    return prior
      ? {
          ...entry,
          firstSeenAt: prior.firstSeenAt,
          count: prior.count + 1,
        }
      : entry;
  });
}

export function computeCardDiagnostics(card: WorkboardCard, now: number): WorkboardDiagnostic[] {
  const diagnostics: WorkboardDiagnostic[] = [];
  const addDiagnostic = (
    params: Omit<WorkboardDiagnostic, "firstSeenAt" | "lastSeenAt" | "count">,
  ): void => {
    diagnostics.push({ ...params, firstSeenAt: now, lastSeenAt: now, count: 1 });
  };
  if (card.metadata?.archivedAt) {
    // Archived cards intentionally skip automation. Keep nonterminal cards
    // visible as a transient diagnostic without rewriting archived metadata.
    if (card.status !== "done") {
      addDiagnostic({
        kind: "archived_but_active",
        severity: "warning",
        title: "Archived card is still in an active status",
        detail: `Card status is "${card.status}" but it is archived, so it is excluded from dispatch without any start failure or error. Unarchive it or move it to "done" to stop the silent skip.`,
        actions: [],
      });
    }
    return diagnostics;
  }
  const claim = card.metadata?.claim;
  const lastHeartbeatAt = claim?.lastHeartbeatAt ?? card.execution?.updatedAt ?? card.updatedAt;
  if (
    (card.status === "todo" || card.status === "backlog" || card.status === "ready") &&
    card.agentId &&
    now - card.updatedAt > READY_STRANDED_MS
  ) {
    addDiagnostic({
      kind: "stranded_ready",
      severity: "warning",
      title: "Assigned card is waiting",
      detail: "The card has an assigned agent but has not been claimed recently.",
      actions: [{ kind: "claim", label: "Claim card" }],
    });
  }
  if (card.status === "running" && now - lastHeartbeatAt > RUNNING_HEARTBEAT_STALE_MS) {
    addDiagnostic({
      kind: "running_without_heartbeat",
      severity: "error",
      title: "Running card has no recent heartbeat",
      detail: "The linked run or claim has not reported recent activity.",
      actions: [
        { kind: "open_session", label: "Open session" },
        { kind: "reassign", label: "Reassign card" },
      ],
    });
  }
  if (card.status === "blocked" && now - card.updatedAt > BLOCKED_TOO_LONG_MS) {
    addDiagnostic({
      kind: "blocked_too_long",
      severity: "warning",
      title: "Blocked card needs attention",
      detail: "The card has been blocked for more than a day.",
      actions: [{ kind: "unblock", label: "Move to todo" }],
    });
  }
  if ((card.metadata?.failureCount ?? 0) >= 2) {
    addDiagnostic({
      kind: "repeated_failures",
      severity: "error",
      title: "Repeated run failures",
      detail: "Multiple attempts failed or blocked on this card.",
      actions: [{ kind: "reassign", label: "Reassign card" }],
    });
  }
  if (
    card.status === "done" &&
    !(
      card.metadata?.proof?.length ||
      card.metadata?.artifacts?.length ||
      card.metadata?.attachments?.length
    )
  ) {
    addDiagnostic({
      kind: "missing_proof",
      severity: "warning",
      title: "Done card has no proof",
      detail: "The card is marked done without proof or an attached artifact.",
      actions: [{ kind: "add_proof", label: "Add proof" }],
    });
  }
  // Every move to `done` clears `awaitingAcceptance`, so only `review` reaches here.
  if (card.metadata?.automation?.awaitingAcceptance && card.status === "review") {
    addDiagnostic({
      kind: "awaiting_acceptance",
      severity: "warning",
      title: "Finished automatically, not accepted yet",
      detail:
        "The worker reported this card complete. Review its result and move it to done to accept it.",
      actions: [{ kind: "open_session", label: "Open session" }],
    });
  }
  if (card.sessionKey && !card.execution && card.status === "running") {
    addDiagnostic({
      kind: "orphaned_session",
      severity: "warning",
      title: "Running card has only a loose session link",
      detail: "The card is running but has no execution record for lifecycle handoff.",
      actions: [{ kind: "open_session", label: "Open session" }],
    });
  }
  return diagnostics;
}

export function cardBoardId(card: WorkboardCard): string {
  return card.metadata?.automation?.boardId ?? "default";
}

function cardResultSummary(card: WorkboardCard): string | undefined {
  return (
    card.metadata?.automation?.summary ??
    card.metadata?.comments?.findLast((comment) => comment.body.trim())?.body ??
    card.metadata?.proof?.findLast((proof) => proof.note?.trim())?.note
  );
}

function appendWorkerContextSection<T>(
  lines: string[],
  heading: string,
  entries: readonly T[] | undefined,
  format: (entry: T) => string,
  maxEntries = 8,
): void {
  const recent = entries?.slice(-maxEntries) ?? [];
  if (recent.length) {
    lines.push("", `## ${heading}`, ...recent.map(format));
  }
}

export function buildWorkerContext(
  card: WorkboardCard,
  cards: readonly WorkboardCard[] = [],
): string {
  const lines = [
    `# Workboard card ${card.id}`,
    `Title: ${card.title}`,
    `Status: ${card.status}`,
    `Priority: ${card.priority}`,
    `Board: ${cardBoardId(card)}`,
    `Agent: ${card.agentId ?? "(default)"}`,
  ];
  if (card.notes) {
    lines.push("", "## Notes", capText(card.notes, 4000) ?? "");
  }
  appendWorkerContextSection(lines, "Recent attempts", card.metadata?.attempts, (attempt) =>
    `- ${attempt.status} ${attempt.model ?? ""} ${attempt.error ? `error=${capText(attempt.error, 240)}` : ""}`.trim(),
  );
  appendWorkerContextSection(
    lines,
    "Recent comments",
    card.metadata?.comments,
    (comment) => `- ${capText(comment.body, 400)}`,
    12,
  );
  appendWorkerContextSection(
    lines,
    "Proof",
    card.metadata?.proof,
    (entry) =>
      `- ${entry.status}: ${capText(entry.label ?? entry.command ?? entry.url ?? entry.note, 400)}`,
  );
  appendWorkerContextSection(
    lines,
    "Artifacts",
    card.metadata?.artifacts,
    (artifact) => `- ${capText(artifact.label ?? artifact.url ?? artifact.path, 400)}`,
  );
  appendWorkerContextSection(lines, "Attachments", card.metadata?.attachments, (attachment) => {
    const detail = [
      attachment.fileName,
      `${attachment.byteSize} bytes`,
      attachment.mimeType,
      attachment.note,
    ]
      .filter(Boolean)
      .join(" · ");
    return `- ${capText(detail, 500)}`;
  });
  if (card.metadata?.workerProtocol) {
    const protocol = card.metadata.workerProtocol;
    lines.push("", "## Worker protocol");
    lines.push(`${protocol.state}: ${capText(protocol.detail, 500) ?? "no detail"}`);
  }
  appendWorkerContextSection(
    lines,
    "Worker logs",
    card.metadata?.workerLogs,
    (log) => `- ${log.level}: ${capText(log.message, 500)}`,
  );
  appendWorkerContextSection(
    lines,
    "Links",
    card.metadata?.links,
    (link) => `- ${link.type}: ${link.title ?? link.url ?? link.targetCardId ?? ""}`,
  );
  const cardsById = new Map(cards.map((entry) => [entry.id, entry]));
  const parentResults = cardParentIds(card)
    .map((parentId) => cardsById.get(parentId))
    .filter((parent): parent is WorkboardCard => parent !== undefined && parent.status === "done")
    .slice(-MAX_WORKER_CONTEXT_PARENTS);
  appendWorkerContextSection(
    lines,
    "Parent results",
    parentResults,
    (parent) =>
      `- ${parent.id} ${parent.title}: ${capText(cardResultSummary(parent), 500) ?? "done"}`,
  );
  const recentAgentWork =
    card.agentId && cards.length
      ? cards
          .filter(
            (entry) =>
              entry.id !== card.id &&
              cardBoardId(entry) === cardBoardId(card) &&
              entry.agentId === card.agentId &&
              entry.status === "done",
          )
          .toSorted((a, b) => b.updatedAt - a.updatedAt)
          .slice(0, MAX_WORKER_CONTEXT_RECENT_CARDS)
      : [];
  appendWorkerContextSection(
    lines,
    `Recent done work by ${card.agentId}`,
    recentAgentWork,
    (entry) => `- ${entry.id} ${entry.title}: ${capText(cardResultSummary(entry), 300) ?? "done"}`,
  );
  const automation = card.metadata?.automation;
  if (automation) {
    lines.push("", "## Automation");
    if (automation.tenant) {
      lines.push(`Tenant: ${automation.tenant}`);
    }
    if (automation.boardId) {
      lines.push(`Board: ${automation.boardId}`);
    }
    if (automation.skills?.length) {
      lines.push(`Skills: ${automation.skills.join(", ")}`);
    }
    if (automation.workspace) {
      lines.push(
        `Workspace: ${automation.workspace.kind}${automation.workspace.path ? ` ${automation.workspace.path}` : ""}`,
      );
    }
    if (automation.summary) {
      lines.push(`Summary: ${capText(automation.summary, 400)}`);
    }
  }
  const diagnostics = computeCardDiagnostics(card, Date.now());
  appendWorkerContextSection(
    lines,
    "Active diagnostics",
    diagnostics,
    (entry) => `- ${entry.severity}: ${entry.title}`,
    diagnostics.length,
  );
  return lines.join("\n");
}

function cardDependencyIds(card: WorkboardCard, type: "parent" | "child"): string[] {
  return (card.metadata?.links ?? [])
    .filter((link) => link.type === type && link.targetCardId)
    .map((link) => link.targetCardId!)
    .filter((id, index, ids) => ids.indexOf(id) === index);
}

export function cardParentIds(card: WorkboardCard): string[] {
  return cardDependencyIds(card, "parent");
}

export function cardChildIds(card: WorkboardCard): string[] {
  return cardDependencyIds(card, "child");
}

export function latestRunningAttempt(card: WorkboardCard): WorkboardRunAttempt | undefined {
  return card.metadata?.attempts?.findLast((attempt) => attempt.status === "running");
}

export function isDependencyPromotableStatus(status: WorkboardStatus): boolean {
  return (
    status === "backlog" ||
    status === "triage" ||
    status === "todo" ||
    status === "scheduled" ||
    status === "ready"
  );
}

export function isActiveDependencyTarget(
  card: WorkboardCard,
  options: { allowStatusOnly?: boolean } = {},
): boolean {
  return (
    Boolean(card.metadata?.claim) ||
    card.execution?.status === "running" ||
    Boolean(latestRunningAttempt(card)) ||
    (!options.allowStatusOnly && (card.status === "running" || card.status === "review"))
  );
}

export function closeRunningAttempts(
  attempts: WorkboardRunAttempt[] | undefined,
  now: number,
  status: WorkboardAttemptStatus,
  reason?: string,
): WorkboardRunAttempt[] | undefined {
  if (!attempts?.some((attempt) => attempt.status === "running")) {
    return attempts;
  }
  return attempts.map((attempt) =>
    attempt.status === "running"
      ? { ...attempt, status, endedAt: now, ...(reason ? { error: reason } : {}) }
      : attempt,
  );
}

export function compareNotifications(a: WorkboardNotification, b: WorkboardNotification): number {
  if (a.createdAt !== b.createdAt) {
    return a.createdAt - b.createdAt;
  }
  const aSequence = a.sequence;
  const bSequence = b.sequence;
  if (aSequence !== undefined && bSequence !== undefined) {
    return aSequence - bSequence || a.id.localeCompare(b.id);
  }
  if (aSequence !== undefined) {
    return -1;
  }
  if (bSequence !== undefined) {
    return 1;
  }
  return a.id.localeCompare(b.id);
}
