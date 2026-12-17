import { randomUUID } from "node:crypto";
import {
  isValidWorkboardBoardId,
  WORKBOARD_ATTEMPT_STATUSES,
  WORKBOARD_DECISION_OPTION_LIMITS,
  WORKBOARD_DIAGNOSTIC_KINDS,
  WORKBOARD_DIAGNOSTIC_SEVERITIES,
  WORKBOARD_DISPATCH_MODES,
  WORKBOARD_EXECUTION_MODES,
  WORKBOARD_EXECUTION_STATUSES,
  WORKBOARD_INTERACTION_SURFACES,
  WORKBOARD_LINK_TYPES,
  WORKBOARD_NOTIFICATION_KINDS,
  WORKBOARD_PRIORITIES,
  WORKBOARD_PROOF_STATUSES,
  WORKBOARD_REVIEW_LINK_STATES,
  WORKBOARD_STATUSES,
  WORKBOARD_WORKER_STATES,
  WORKBOARD_TEMPLATE_IDS,
  type WorkboardArtifact,
  type WorkboardAttachment,
  type WorkboardAutomation,
  type WorkboardClaim,
  type WorkboardComment,
  type WorkboardDecisionOption,
  type WorkboardDiagnostic,
  type WorkboardDiagnosticAction,
  type WorkboardDiagnosticKind,
  type WorkboardDispatchMode,
  type WorkboardExecution,
  type WorkboardInteraction,
  type WorkboardLink,
  type WorkboardLinkType,
  type WorkboardLaunchState,
  type WorkboardMetadata,
  type WorkboardNotification,
  type WorkboardNotificationKind,
  type WorkboardNotificationSubscription,
  type WorkboardPriority,
  type WorkboardProof,
  type WorkboardReviewLink,
  type WorkboardRunAttempt,
  type WorkboardStatus,
  type WorkboardTemplateId,
  type WorkboardWorkerLog,
  type WorkboardWorkerProtocol,
  type WorkboardWorkspace,
} from "@openclaw/workboard-contract";
import {
  resolveIntegerOption,
  resolveOptionalIntegerOption,
} from "openclaw/plugin-sdk/number-runtime";
import { isRecord, normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { definedFields } from "../record-fields.js";
import {
  DEFAULT_WORKBOARD_OWNER_SLOT_LIMIT,
  MAX_ATTACHMENT_BYTES,
  MAX_CARD_ARTIFACTS,
  MAX_CARD_ATTACHMENTS,
  MAX_CARD_ATTEMPTS,
  MAX_CARD_COMMENTS,
  MAX_CARD_DIAGNOSTICS,
  MAX_CARD_LINKS,
  MAX_CARD_METADATA_BYTES,
  MAX_CARD_NOTIFICATIONS,
  MAX_CARD_PROOF,
  MAX_CARD_WORKER_LOGS,
  MAX_RUN_ID_LENGTH,
  MAX_WORKBOARD_OWNER_SLOT_LIMIT,
  WORKBOARD_SUMMARY_MAX_LENGTH,
} from "./store-constants.js";
import type {
  WorkboardAttachmentInput,
  WorkboardNotificationSubscribeInput,
  WorkboardProofInput,
  WorkboardWorkerLogInput,
} from "./store-inputs.js";
import {
  assertReviewRequestsFitMetadataBudget,
  resolveWorkboardReviewRequests,
} from "./store-review-requests.js";
import { assertReviewFitsMetadataBudget, resolveWorkboardReview } from "./store-review.js";
import { normalizeWorkboardAsk, normalizeWorkboardAskKind } from "./workboard-operator-ask.js";
import { isAbsoluteWorkspacePath } from "./workspace-path.js";

export function normalizeBoardId(value: unknown, fallback?: string): string | undefined {
  const raw = normalizeBoundedString(value, fallback, 80, "board id");
  if (!raw) {
    return undefined;
  }
  const boardId = raw.toLowerCase();
  if (!isValidWorkboardBoardId(boardId)) {
    throw new Error("board id must match [a-z0-9][a-z0-9._-]{0,79}.");
  }
  return boardId;
}

export function normalizeBoardIdRequired(value: unknown): string {
  return normalizeBoardId(value) ?? "default";
}

function normalizeNotificationKinds(value: unknown): WorkboardNotificationKind[] | undefined {
  if (value == null) {
    return undefined;
  }
  const entries = typeof value === "string" ? value.split(",") : Array.isArray(value) ? value : [];
  const kinds: WorkboardNotificationKind[] = [];
  for (const entry of entries) {
    const kind = typeof entry === "string" ? entry.trim() : "";
    if (!WORKBOARD_NOTIFICATION_KINDS.includes(kind as WorkboardNotificationKind)) {
      throw new Error(
        `notification kind must be one of: ${WORKBOARD_NOTIFICATION_KINDS.join(", ")}.`,
      );
    }
    const notificationKind = kind as WorkboardNotificationKind;
    if (!kinds.includes(notificationKind)) {
      kinds.push(notificationKind);
    }
  }
  return kinds.length ? kinds : undefined;
}

export function normalizeNotificationSubscription(
  input: WorkboardNotificationSubscribeInput,
): WorkboardNotificationSubscription {
  const now = Date.now();
  const boardId = normalizeBoardId(input.boardId) ?? "default";
  const cardId = normalizeBoundedString(input.cardId, undefined, 120, "card id");
  const sessionKey = normalizeBoundedString(input.sessionKey, undefined, 240, "session key");
  const runId = normalizeRunId(input.runId);
  const target = normalizeBoundedString(input.target, undefined, 240, "notification target");
  if (!cardId && !sessionKey && !runId && !target) {
    throw new Error("notification subscription needs cardId, sessionKey, runId, or target.");
  }
  const eventKinds = normalizeNotificationKinds(input.eventKinds);
  return definedFields({
    id: randomUUID(),
    boardId,
    cardId,
    sessionKey,
    runId,
    target,
    eventKinds,
    createdAt: now,
    updatedAt: now,
  });
}

export function normalizeTitle(value: unknown): string {
  const title = normalizeOptionalString(value);
  if (!title) {
    throw new Error("title is required.");
  }
  if (title.length > 180) {
    throw new Error("title must be 180 characters or fewer.");
  }
  return title;
}

export function normalizeNotes(value: unknown): string | undefined {
  const notes = normalizeOptionalString(value);
  if (!notes) {
    return undefined;
  }
  if (notes.length > 4000) {
    throw new Error("notes must be 4000 characters or fewer.");
  }
  return notes;
}

export function normalizeBoundedString(
  value: unknown,
  fallback: string | undefined,
  maxLength: number,
  fieldName: string,
): string | undefined {
  const normalized = normalizeOptionalString(value);
  if (!normalized) {
    return fallback;
  }
  if (normalized.length > maxLength) {
    throw new Error(
      `${fieldName} must be ${maxLength} characters or fewer (got ${normalized.length}).`,
    );
  }
  return normalized;
}

export function normalizeRunId(value: unknown): string | undefined {
  return normalizeBoundedString(value, undefined, MAX_RUN_ID_LENGTH, "run id");
}

export function capText(value: string | undefined, max: number): string | undefined {
  if (!value) {
    return undefined;
  }
  return value.length <= max ? value : `${truncateUtf16Safe(value, Math.max(0, max - 1))}…`;
}

/** Recognisable tail naming the real number of characters dropped by a summary cap. */
function summaryTruncationMarker(omitted: number): string {
  return ` … [truncated: ${omitted} characters omitted]`;
}

/**
 * Caps a card summary (completion, spec, or decompose prose) at the stored
 * ceiling instead of refusing the whole write. A summary is review prose, not
 * authority: an over-long one must never discard the proof, artifacts, or status
 * move that travel with it. The cap is visible, never silent - the tail is
 * replaced with a marker naming the real number of dropped characters - and the
 * returned warning is recorded on the card so `workboard show` and the Control
 * UI can surface it. Callers still fail closed on real authority fields; only
 * the prose is capped.
 */
export function capWorkboardSummary(
  value: unknown,
  fieldLabel: string,
  now: number,
  maxLength: number = WORKBOARD_SUMMARY_MAX_LENGTH,
): { summary: string | undefined; workerLog?: WorkboardWorkerLog } {
  const normalized = normalizeOptionalString(value);
  if (!normalized || normalized.length <= maxLength) {
    return { summary: normalized || undefined };
  }
  // The marker width grows with the digits of the omitted count, which depends on
  // the kept prefix, so settle the two in a couple of passes before trimming.
  let omitted = normalized.length;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const kept = truncateUtf16Safe(
      normalized,
      maxLength - summaryTruncationMarker(omitted).length,
    ).length;
    const next = normalized.length - kept;
    if (next === omitted) {
      break;
    }
    omitted = next;
  }
  const marker = summaryTruncationMarker(omitted);
  const prefix = truncateUtf16Safe(normalized, maxLength - marker.length);
  const message = `${fieldLabel} was ${normalized.length} characters and was capped to ${maxLength}; ${normalized.length - prefix.length} characters omitted.`;
  return {
    summary: `${prefix}${marker}`,
    workerLog: workerLogEntry({ level: "warning", message }, message, now),
  };
}

/** Append one worker-log entry inside the shared worker-log cap, if there is one. */
export function appendWorkerLogEntry(
  workerLogs: WorkboardMetadata["workerLogs"],
  entry: WorkboardWorkerLog | undefined,
): WorkboardMetadata["workerLogs"] {
  return entry ? [...(workerLogs ?? []), entry].slice(-MAX_CARD_WORKER_LOGS) : workerLogs;
}

export function normalizeStatus(value: unknown, fallback: WorkboardStatus): WorkboardStatus {
  return normalizeEnumValue(value, WORKBOARD_STATUSES, fallback, "status");
}

export function normalizePriority(value: unknown, fallback: WorkboardPriority): WorkboardPriority {
  return normalizeEnumValue(value, WORKBOARD_PRIORITIES, fallback, "priority");
}

export function normalizeStringList(value: unknown, fieldName: string, maxLength = 80): string[] {
  if (value == null) {
    return [];
  }
  const entries =
    typeof value === "string" ? value.split(",") : Array.isArray(value) ? value : undefined;
  if (!entries) {
    throw new Error(`${fieldName} must be an array or comma-separated string.`);
  }
  const values: string[] = [];
  for (const entry of entries) {
    if (Array.isArray(value) && typeof entry !== "string") {
      throw new Error(`${fieldName} entries must be strings.`);
    }
    const normalized = normalizeBoundedString(entry, undefined, maxLength, fieldName);
    if (normalized && !values.includes(normalized)) {
      values.push(normalized);
    }
    if (values.length > 20) {
      throw new Error(`${fieldName} supports at most 20 entries.`);
    }
  }
  return values;
}

function normalizePositiveInteger(value: unknown, fieldName: string): number | undefined {
  if (value == null || value === "") {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${fieldName} must be a number.`);
  }
  return Math.max(1, Math.trunc(value));
}

function normalizeOptionalBoolean(value: unknown, fieldName: string): boolean | undefined {
  if (value == null || value === "") {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw new Error(`${fieldName} must be a boolean.`);
  }
  return value;
}

/**
 * Placement owner of a card. Only the two declared modes count; a typo or an
 * unknown mode is refused instead of silently falling back to native, because a
 * card the operator marked external must never be started by the local dispatcher.
 */
function normalizeDispatchMode(value: unknown): WorkboardDispatchMode | undefined {
  if (value == null || value === "") {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new Error(`dispatch mode must be one of: ${WORKBOARD_DISPATCH_MODES.join(", ")}.`);
  }
  return normalizeEnumValue(value, WORKBOARD_DISPATCH_MODES, undefined, "dispatch mode");
}

/** Keep a stored owner ceiling inside the range the slot gates actually enforce. */
function clampWorkboardOwnerSlotLimit(value: number | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  return Math.min(
    MAX_WORKBOARD_OWNER_SLOT_LIMIT,
    Math.max(DEFAULT_WORKBOARD_OWNER_SLOT_LIMIT, value),
  );
}

export function normalizeWorkspace(
  record: unknown,
  fallback?: WorkboardWorkspace,
): WorkboardWorkspace | undefined {
  if (!isRecord(record)) {
    return fallback;
  }
  const kind =
    record.kind === "scratch" || record.kind === "dir" || record.kind === "worktree"
      ? record.kind
      : fallback?.kind;
  if (!kind) {
    throw new Error("workspace kind must be scratch, dir, or worktree.");
  }
  const workspacePath = normalizeBoundedString(record.path, fallback?.path, 2000, "workspace path");
  if (kind === "dir" && (!workspacePath || !isAbsoluteWorkspacePath(workspacePath))) {
    throw new Error("dir workspace path must be absolute.");
  }
  const workspaceFallback = workspacePath === fallback?.path ? fallback : undefined;
  const branch = normalizeBoundedString(
    record.branch,
    workspaceFallback?.branch,
    160,
    "workspace branch",
  );
  const sourcePath = normalizeBoundedString(
    record.sourcePath,
    workspaceFallback?.sourcePath,
    2000,
    "workspace source path",
  );
  if (sourcePath && !isAbsoluteWorkspacePath(sourcePath)) {
    throw new Error("workspace source path must be absolute.");
  }
  const sourceBranch = normalizeBoundedString(
    record.sourceBranch,
    workspaceFallback?.sourceBranch,
    160,
    "workspace source branch",
  );
  return definedFields({
    kind,
    path: workspacePath || undefined,
    branch: branch || undefined,
    sourcePath: kind === "worktree" ? sourcePath || undefined : undefined,
    sourceBranch: kind === "worktree" ? sourceBranch || undefined : undefined,
  });
}

/**
 * Reference data only, never authority: the session a card-bound turn came from.
 * Malformed input is dropped whole (missing or empty session key, non-finite
 * timestamps, unknown surface) so a bad write cannot leave a half-record behind.
 * Over-long strings are clamped like the neighbouring capped fields; `updatedAt`
 * never predates `startedAt`.
 */
export function normalizeInteraction(value: unknown): WorkboardInteraction | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const sessionKey = capText(normalizeOptionalString(value.sessionKey), 240);
  const startedAt = normalizeTimestamp(value.startedAt, 0);
  const updatedAt = normalizeTimestamp(value.updatedAt, 0);
  const agentId = capText(normalizeOptionalString(value.agentId), 120);
  const surface = WORKBOARD_INTERACTION_SURFACES.includes(
    value.surface as (typeof WORKBOARD_INTERACTION_SURFACES)[number],
  )
    ? (value.surface as WorkboardInteraction["surface"])
    : undefined;
  if (!sessionKey || !startedAt || !updatedAt) {
    return undefined;
  }
  return definedFields({
    sessionKey,
    agentId,
    startedAt,
    updatedAt: Math.max(startedAt, updatedAt),
    surface,
  });
}

function normalizeRestartTombstone(value: unknown): WorkboardAutomation["restartTombstone"] {
  if (!isRecord(value)) {
    return undefined;
  }
  const sessionKey = normalizeOptionalString(value.sessionKey);
  const detectedAt = normalizeTimestamp(value.detectedAt, 0);
  return sessionKey && detectedAt ? { sessionKey, detectedAt } : undefined;
}

function normalizeDanglingSession(value: unknown): WorkboardAutomation["danglingSession"] {
  if (!isRecord(value)) {
    return undefined;
  }
  const sessionKey = normalizeOptionalString(value.sessionKey);
  const runId = normalizeRunId(value.runId);
  const detectedAt = normalizeTimestamp(value.detectedAt, 0);
  const misses = normalizeTimestamp(value.misses, 0);
  return sessionKey && detectedAt && misses
    ? { sessionKey, ...(runId ? { runId } : {}), detectedAt, misses }
    : undefined;
}

function normalizeDispatchStartFailures(
  value: unknown,
): WorkboardAutomation["dispatchStartFailures"] {
  if (!isRecord(value)) {
    return undefined;
  }
  const count = normalizeTimestamp(value.count, 0);
  const lastError = capText(normalizeOptionalString(value.lastError), 800);
  const firstFailedAt = normalizeTimestamp(value.firstFailedAt, 0);
  const lastFailedAt = normalizeTimestamp(value.lastFailedAt, 0);
  return count && lastError && firstFailedAt && lastFailedAt
    ? { count, lastError, firstFailedAt, lastFailedAt: Math.max(firstFailedAt, lastFailedAt) }
    : undefined;
}

/**
 * Choices for a decision card's picker, bounded by WORKBOARD_DECISION_OPTION_LIMITS.
 * By default invalid input is dropped, never thrown: an entry whose label is missing,
 * not a string, empty, longer than labelMax, or repeats an earlier label is dropped; a
 * description that is not a string or longer than descriptionMax is dropped from its
 * entry; a non-boolean `recommended` is ignored and only the first `true` is kept. A
 * value that is not an array, or a list left with fewer than min or more than max
 * entries, is undefined, as is `[]` (which clears stored options). `strict` throws at
 * the first dropped entry or field instead, so agent tools report it.
 */
export function normalizeDecisionOptions(
  value: unknown,
  options: { strict?: boolean } = {},
): WorkboardDecisionOption[] | undefined {
  const { min, max, labelMax, descriptionMax } = WORKBOARD_DECISION_OPTION_LIMITS;
  const drop = (reason: string) => {
    if (options.strict) {
      throw new Error(`decisionOptions ${reason}`);
    }
  };
  if (!Array.isArray(value)) {
    drop("must be an array.");
    return undefined;
  }
  const choices: WorkboardDecisionOption[] = [];
  let recommended = false;
  for (const entry of value) {
    const record = isRecord(entry) ? entry : {};
    const label = typeof record.label === "string" ? record.label.trim() : "";
    if (!label || label.length > labelMax) {
      drop(`labels must be 1 to ${labelMax} characters.`);
      continue;
    }
    if (choices.some((choice) => choice.label === label)) {
      drop(`labels must be unique (repeated "${label}").`);
      continue;
    }
    const choice: WorkboardDecisionOption = { label };
    if (record.description !== undefined) {
      const description =
        typeof record.description === "string" ? record.description.trim() : undefined;
      if (description === undefined || description.length > descriptionMax) {
        drop(`descriptions must be strings of at most ${descriptionMax} characters.`);
      } else if (description) {
        choice.description = description;
      }
    }
    if (record.recommended !== undefined && typeof record.recommended !== "boolean") {
      drop("recommended must be a boolean.");
    } else if (record.recommended === true && !recommended) {
      choice.recommended = true;
      recommended = true;
    }
    choices.push(choice);
  }
  if (choices.length === 0) {
    return undefined;
  }
  if (choices.length < min || choices.length > max) {
    drop(`needs ${min} to ${max} options (got ${choices.length}).`);
    return undefined;
  }
  return choices;
}

export function normalizeAutomation(
  value: unknown,
  fallback: WorkboardAutomation = {},
  options: { launch?: WorkboardLaunchState } = {},
): WorkboardAutomation | undefined {
  const record = isRecord(value) ? value : {};
  const timestamp = (
    key:
      | "scheduledAt"
      | "dispatchCount"
      | "lastDispatchAt"
      | "autoCompletedAt"
      | "acceptanceSeenAt",
  ) => (Object.hasOwn(record, key) ? normalizeTimestamp(record[key], 0) : fallback[key]);
  const strings = (key: "skills" | "createdCardIds", name: string, limit = 80) =>
    Object.hasOwn(record, key) ? normalizeStringList(record[key], name, limit) : fallback[key];
  const next = {
    tenant: normalizeBoundedString(record.tenant, fallback.tenant, 80, "tenant"),
    boardId: Object.hasOwn(record, "boardId")
      ? normalizeBoardId(record.boardId, fallback.boardId)
      : fallback.boardId,
    createdByCardId: normalizeBoundedString(
      record.createdByCardId,
      fallback.createdByCardId,
      120,
      "created by card id",
    ),
    idempotencyKey: normalizeBoundedString(
      record.idempotencyKey,
      fallback.idempotencyKey,
      160,
      "idempotency key",
    ),
    skills: strings("skills", "skills"),
    workspace: Object.hasOwn(record, "workspace")
      ? normalizeWorkspace(record.workspace, fallback.workspace)
      : fallback.workspace,
    // Raw metadata preserves host-issued authority/state but cannot mint or widen either.
    workspaceAccess: fallback.workspaceAccess,
    maxRuntimeSeconds: Object.hasOwn(record, "maxRuntimeSeconds")
      ? normalizePositiveInteger(record.maxRuntimeSeconds, "max runtime seconds")
      : fallback.maxRuntimeSeconds,
    maxRetries: Object.hasOwn(record, "maxRetries")
      ? normalizePositiveInteger(record.maxRetries, "max retries")
      : fallback.maxRetries,
    parallelizable: Object.hasOwn(record, "parallelizable")
      ? normalizeOptionalBoolean(record.parallelizable, "parallelizable")
      : fallback.parallelizable,
    // Clamp on write so the stored ceiling matches the limit the gates enforce;
    // otherwise the UI would advertise a value the dispatcher never honours.
    maxConcurrentPerOwner: Object.hasOwn(record, "maxConcurrentPerOwner")
      ? clampWorkboardOwnerSlotLimit(
          normalizePositiveInteger(record.maxConcurrentPerOwner, "max concurrent per owner"),
        )
      : fallback.maxConcurrentPerOwner,
    // Absent means `native`; only the two declared modes count, so a typo cannot
    // silently turn a card into external work the dispatcher never starts.
    dispatchMode: Object.hasOwn(record, "dispatchMode")
      ? normalizeDispatchMode(record.dispatchMode)
      : fallback.dispatchMode,
    scheduledAt: timestamp("scheduledAt") || undefined,
    summary: normalizeBoundedString(
      record.summary,
      fallback.summary,
      WORKBOARD_SUMMARY_MAX_LENGTH,
      "summary",
    ),
    createdCardIds: strings("createdCardIds", "created card ids", 120),
    dispatchCount: timestamp("dispatchCount") || undefined,
    lastDispatchAt: timestamp("lastDispatchAt") || undefined,
    launch: options.launch ?? fallback.launch,
    awaitingAcceptance: Object.hasOwn(record, "awaitingAcceptance")
      ? normalizeOptionalBoolean(record.awaitingAcceptance, "awaiting acceptance") || undefined
      : fallback.awaitingAcceptance,
    autoCompletedAt: timestamp("autoCompletedAt") || undefined,
    autoCompletedBy: Object.hasOwn(record, "autoCompletedBy")
      ? normalizeBoundedString(record.autoCompletedBy, undefined, 120, "auto completed by")
      : fallback.autoCompletedBy,
    acceptanceSeenAt: timestamp("acceptanceSeenAt") || undefined,
    restartTombstone: Object.hasOwn(record, "restartTombstone")
      ? normalizeRestartTombstone(record.restartTombstone)
      : fallback.restartTombstone,
    danglingSession: Object.hasOwn(record, "danglingSession")
      ? normalizeDanglingSession(record.danglingSession)
      : fallback.danglingSession,
    dispatchStartFailures: Object.hasOwn(record, "dispatchStartFailures")
      ? normalizeDispatchStartFailures(record.dispatchStartFailures)
      : fallback.dispatchStartFailures,
    decisionOptions: Object.hasOwn(record, "decisionOptions")
      ? normalizeDecisionOptions(record.decisionOptions)
      : fallback.decisionOptions,
    // The one guard every write path shares (create, update, specify, raw metadata,
    // and the Control UI's patch route all land here): bad ask text or an unknown
    // blocker kind is refused with the rule named, never silently dropped or cut.
    ask: Object.hasOwn(record, "ask") ? normalizeWorkboardAsk(record.ask) : fallback.ask,
    askKind: Object.hasOwn(record, "askKind")
      ? normalizeWorkboardAskKind(record.askKind)
      : fallback.askKind,
    wakeSessionKey: fallback.wakeSessionKey,
  };
  // Legacy imports can retain empty workspace or authority objects.
  for (const [key, entry] of Object.entries(next)) {
    if (!entry || (typeof entry === "object" && Object.keys(entry).length === 0)) {
      Reflect.deleteProperty(next, key);
    }
  }
  return Object.keys(next).length ? next : undefined;
}

export function deriveChildIdempotencyKey(
  parentKey: string | undefined,
  index: number,
): string | undefined {
  if (!parentKey) {
    return undefined;
  }
  const key = `${parentKey}:child:${index}`;
  return key.length <= 160 ? key : undefined;
}

function normalizeEnumValue<T extends string, TFallback extends T | undefined>(
  value: unknown,
  allowed: readonly T[],
  fallback: TFallback,
  fieldName?: string,
): T | TFallback {
  if (typeof value === "string" && allowed.includes(value as T)) {
    return value as T;
  }
  if (fieldName && typeof value === "string" && value.trim()) {
    throw new Error(`${fieldName} must be one of: ${allowed.join(", ")}.`);
  }
  return fallback;
}

export function normalizeLinkType(value: unknown, fallback: WorkboardLinkType): WorkboardLinkType {
  return normalizeEnumValue(value, WORKBOARD_LINK_TYPES, fallback);
}

export function normalizeTemplateId(value: unknown): WorkboardTemplateId | undefined {
  return normalizeEnumValue(value, WORKBOARD_TEMPLATE_IDS, undefined);
}

export function normalizeTimestamp(value: unknown, fallback: number): number {
  return resolveOptionalIntegerOption(value, { min: 0 }) ?? fallback;
}

function normalizeAttempt(record: Record<string, unknown>): WorkboardRunAttempt | null {
  const id = normalizeOptionalString(record.id);
  const startedAt = normalizeTimestamp(record.startedAt, 0);
  if (!id || !startedAt) {
    return null;
  }
  const error = normalizeBoundedString(record.error, undefined, 800, "attempt error");
  const engine = normalizeBoundedString(record.engine, undefined, 160, "attempt engine");
  const model = normalizeBoundedString(record.model, undefined, 160, "attempt model");
  return definedFields({
    id,
    status: normalizeEnumValue(record.status, WORKBOARD_ATTEMPT_STATUSES, "running"),
    startedAt,
    endedAt: normalizeTimestamp(record.endedAt, 0) || undefined,
    engine,
    mode: normalizeEnumValue(record.mode, WORKBOARD_EXECUTION_MODES, undefined),
    model,
    sessionKey: normalizeOptionalString(record.sessionKey),
    runId: normalizeOptionalString(record.runId),
    error,
  });
}

function normalizeComment(
  record: Record<string, unknown>,
  stored?: readonly WorkboardComment[],
): WorkboardComment | null {
  const id = normalizeOptionalString(record.id);
  // Lifecycle updates must preserve stored text; only new or edited bodies need validation.
  const body =
    stored?.find((comment) => comment.id === id && comment.body === record.body)?.body ??
    normalizeBoundedString(record.body, undefined, 2000, "comment body");
  const createdAt = normalizeTimestamp(record.createdAt, 0);
  if (!id || !body || !createdAt) {
    return null;
  }
  return definedFields({
    id,
    body,
    createdAt,
    updatedAt: normalizeTimestamp(record.updatedAt, 0) || undefined,
  });
}

function normalizeLink(record: unknown): WorkboardLink | null {
  if (!isRecord(record)) {
    return null;
  }
  const id = normalizeOptionalString(record.id);
  const createdAt = normalizeTimestamp(record.createdAt, 0);
  if (!id || !createdAt) {
    return null;
  }
  const targetCardId = normalizeBoundedString(record.targetCardId, undefined, 120, "link target");
  const title = normalizeBoundedString(record.title, undefined, 180, "link title");
  const url = normalizeBoundedString(record.url, undefined, 2000, "link URL");
  if (!targetCardId && !url) {
    return null;
  }
  return definedFields({
    id,
    type: normalizeLinkType(record.type, "relates_to"),
    createdAt,
    targetCardId,
    title,
    url,
  });
}

function isDependencyLink(link: WorkboardLink): boolean {
  return link.type === "parent" || link.type === "child";
}

function normalizeProof(record: Record<string, unknown>): WorkboardProof | null {
  const id = normalizeOptionalString(record.id);
  const createdAt = normalizeTimestamp(record.createdAt, 0);
  if (!id || !createdAt) {
    return null;
  }
  return normalizeProofInput(record, createdAt, id);
}

export function normalizeArtifact(record: unknown): WorkboardArtifact | null {
  if (!isRecord(record)) {
    return null;
  }
  const id = normalizeOptionalString(record.id) ?? randomUUID();
  const createdAt = normalizeTimestamp(record.createdAt, Date.now());
  const label = normalizeBoundedString(record.label, undefined, 160, "artifact label");
  const url = normalizeBoundedString(record.url, undefined, 2000, "artifact URL");
  const artifactPath = normalizeBoundedString(record.path, undefined, 2000, "artifact path");
  const mimeType = normalizeBoundedString(record.mimeType, undefined, 160, "artifact MIME type");
  if (!url && !artifactPath) {
    return null;
  }
  return definedFields({
    id,
    createdAt,
    label,
    url,
    path: artifactPath,
    mimeType,
    review: normalizeReviewLink(record.review),
  });
}

/**
 * The named review-link state on one card file. Derived state the sync writes, so a
 * member that cannot be read whole drops the field (the file record stays) and an
 * unknown state drops it as well rather than inventing a fifth state. `detail` is
 * capped prose; an over-bound link or document id is dropped rather than truncated,
 * because a truncated deep link would point somewhere nobody reviewed.
 */
function normalizeReviewLink(value: unknown): WorkboardReviewLink | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const state = normalizeEnumValue(value.state, WORKBOARD_REVIEW_LINK_STATES, undefined);
  if (!state) {
    return undefined;
  }
  const documentId = normalizeOptionalString(value.documentId);
  const link = normalizeOptionalString(value.link);
  return definedFields({
    state,
    detail: capText(normalizeOptionalString(value.detail), 300),
    documentId: documentId && documentId.length <= 160 ? documentId : undefined,
    link: link && link.length <= 512 ? link : undefined,
  });
}

function normalizeAttachment(record: Record<string, unknown>): WorkboardAttachment | null {
  const id = normalizeOptionalString(record.id);
  const cardId = normalizeBoundedString(record.cardId, undefined, 120, "card id");
  const fileName = normalizeBoundedString(record.fileName, undefined, 240, "attachment file name");
  const createdAt = normalizeTimestamp(record.createdAt, 0);
  const byteSize = normalizeTimestamp(record.byteSize, 0);
  if (!id || !cardId || !fileName || !createdAt || byteSize <= 0) {
    return null;
  }
  const mimeType = normalizeBoundedString(record.mimeType, undefined, 160, "attachment MIME type");
  const note = normalizeBoundedString(record.note, undefined, 400, "attachment note");
  return definedFields({
    id,
    cardId,
    createdAt,
    fileName,
    byteSize,
    mimeType,
    note,
    review: normalizeReviewLink(record.review),
  });
}

function normalizeWorkerLog(record: Record<string, unknown>): WorkboardWorkerLog | null {
  const id = normalizeOptionalString(record.id);
  const message = normalizeBoundedString(record.message, undefined, 800, "worker log message");
  const createdAt = normalizeTimestamp(record.createdAt, 0);
  if (!id || !message || !createdAt) {
    return null;
  }
  return workerLogEntry(record, message, createdAt, id);
}

export function workerLogEntry(
  record: WorkboardWorkerLogInput,
  message: string,
  createdAt: number,
  id?: string,
): WorkboardWorkerLog {
  const level =
    record.level === "warning" || record.level === "error" || record.level === "info"
      ? record.level
      : "info";
  const sessionKey = normalizeBoundedString(record.sessionKey, undefined, 240, "session key");
  const runId = normalizeRunId(record.runId);
  return definedFields({
    id: id ?? randomUUID(),
    level,
    message,
    createdAt,
    sessionKey,
    runId,
  });
}

function normalizeWorkerProtocol(
  record: unknown,
  fallback?: WorkboardWorkerProtocol,
): WorkboardWorkerProtocol | undefined {
  if (!isRecord(record)) {
    return fallback;
  }
  const state = normalizeEnumValue(record.state, WORKBOARD_WORKER_STATES, fallback?.state);
  if (!state) {
    return undefined;
  }
  const updatedAt = normalizeTimestamp(record.updatedAt, fallback?.updatedAt ?? Date.now());
  const detail = normalizeBoundedString(record.detail, fallback?.detail, 800, "protocol detail");
  return definedFields({
    state,
    updatedAt,
    detail: detail || undefined,
  });
}

export function normalizeAttachmentInput(
  cardId: string,
  input: WorkboardAttachmentInput,
  now: number,
): { attachment: WorkboardAttachment; contentBase64: string } {
  const fileName = normalizeBoundedString(input.fileName, undefined, 240, "attachment file name");
  if (!fileName) {
    throw new Error("attachment fileName is required.");
  }
  const contentBase64 =
    typeof input.contentBase64 === "string" && input.contentBase64
      ? input.contentBase64
      : undefined;
  if (!contentBase64) {
    throw new Error("attachment contentBase64 is required.");
  }
  if (
    !/^[A-Za-z0-9+/]*={0,2}$/.test(contentBase64) ||
    contentBase64.length % 4 !== 0 ||
    contentBase64.length > Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4
  ) {
    throw new Error("attachment contentBase64 must be canonical base64.");
  }
  const decoded = Buffer.from(contentBase64, "base64");
  if (decoded.toString("base64") !== contentBase64) {
    throw new Error("attachment contentBase64 must be canonical base64.");
  }
  const byteSize = decoded.length;
  if (byteSize <= 0 || byteSize > MAX_ATTACHMENT_BYTES) {
    throw new Error(`attachment must be between 1 and ${MAX_ATTACHMENT_BYTES} bytes.`);
  }
  const mimeType = normalizeBoundedString(input.mimeType, undefined, 160, "attachment MIME type");
  const note = normalizeBoundedString(input.note, undefined, 400, "attachment note");
  const attachment: WorkboardAttachment = definedFields({
    id: randomUUID(),
    cardId,
    createdAt: now,
    fileName,
    byteSize,
    mimeType,
    note,
  });
  return { attachment, contentBase64 };
}

function normalizeClaim(record: unknown, fallback?: WorkboardClaim): WorkboardClaim | undefined {
  if (!isRecord(record)) {
    return fallback;
  }
  const ownerId = normalizeBoundedString(record.ownerId, fallback?.ownerId, 120, "claim owner");
  const token = normalizeBoundedString(record.token, fallback?.token, 160, "claim token");
  const claimedAt = normalizeTimestamp(record.claimedAt, fallback?.claimedAt ?? Date.now());
  const lastHeartbeatAt = normalizeTimestamp(
    record.lastHeartbeatAt,
    fallback?.lastHeartbeatAt ?? claimedAt,
  );
  const expiresAt = normalizeTimestamp(record.expiresAt, fallback?.expiresAt ?? 0);
  if (!ownerId || !token || !claimedAt || !lastHeartbeatAt) {
    return undefined;
  }
  return definedFields({
    ownerId,
    token,
    claimedAt,
    lastHeartbeatAt,
    expiresAt: expiresAt || undefined,
  });
}

function normalizeDiagnosticAction(record: unknown): WorkboardDiagnosticAction | null {
  if (!isRecord(record)) {
    return null;
  }
  const kind =
    record.kind === "claim" ||
    record.kind === "unblock" ||
    record.kind === "reassign" ||
    record.kind === "add_proof" ||
    record.kind === "open_session"
      ? record.kind
      : undefined;
  const label = normalizeBoundedString(record.label, undefined, 120, "diagnostic action label");
  return kind && label ? { kind, label } : null;
}

function normalizeDiagnostic(record: Record<string, unknown>): WorkboardDiagnostic | null {
  const kind = normalizeEnumValue(record.kind, WORKBOARD_DIAGNOSTIC_KINDS, undefined);
  const severity = normalizeEnumValue(record.severity, WORKBOARD_DIAGNOSTIC_SEVERITIES, "warning");
  const title = normalizeBoundedString(record.title, undefined, 160, "diagnostic title");
  const detail = normalizeBoundedString(record.detail, undefined, 800, "diagnostic detail");
  const firstSeenAt = normalizeTimestamp(record.firstSeenAt, Date.now());
  const lastSeenAt = normalizeTimestamp(record.lastSeenAt, firstSeenAt);
  if (!kind || !title || !detail) {
    return null;
  }
  return {
    kind,
    severity,
    title,
    detail,
    firstSeenAt,
    lastSeenAt,
    count: resolveIntegerOption(record.count, 1, { min: 1 }),
    actions: Array.isArray(record.actions)
      ? record.actions
          .map(normalizeDiagnosticAction)
          .filter((action): action is WorkboardDiagnosticAction => action !== null)
          .slice(0, 4)
      : [],
  };
}

function normalizeNotification(record: Record<string, unknown>): WorkboardNotification | null {
  const id = normalizeOptionalString(record.id) ?? randomUUID();
  const kind = normalizeEnumValue(record.kind, WORKBOARD_NOTIFICATION_KINDS, undefined);
  const createdAt = normalizeTimestamp(record.createdAt, Date.now());
  const sequence = normalizeTimestamp(record.sequence, 0) || undefined;
  const message = capText(normalizeOptionalString(record.message), 240);
  if (!kind || !message) {
    return null;
  }
  const sessionKey = normalizeBoundedString(record.sessionKey, undefined, 240, "session key");
  const runId = normalizeRunId(record.runId);
  return definedFields({
    id,
    kind,
    createdAt,
    sequence,
    message,
    sessionKey,
    runId,
  });
}

export function normalizeProofInput(
  input: WorkboardProofInput,
  now: number,
  id?: string,
): WorkboardProof {
  const label = normalizeBoundedString(input.label, undefined, 160, "proof label");
  const command = normalizeBoundedString(input.command, undefined, 1000, "proof command");
  const url = normalizeBoundedString(input.url, undefined, 2000, "proof URL");
  const note = normalizeBoundedString(input.note, undefined, 2000, "proof note");
  return definedFields({
    id: id ?? randomUUID(),
    status: normalizeEnumValue(input.status, WORKBOARD_PROOF_STATUSES, "unknown"),
    createdAt: now,
    label,
    command,
    url,
    note,
  });
}

function completionProofConflicts(existing: WorkboardProof, completion: WorkboardProof): boolean {
  return (["label", "command", "url", "note"] as const).some(
    (field) => completion[field] !== undefined && completion[field] !== existing[field],
  );
}

export function appendCompletionProof(
  existing: readonly WorkboardProof[] | undefined,
  proof: WorkboardProof | undefined,
  proofId?: string,
): WorkboardProof[] {
  const entries = [...(existing ?? [])];
  if (!proofId) {
    return proof ? [...entries, proof].slice(-MAX_CARD_PROOF) : entries;
  }
  const index = entries.findIndex((entry) => entry.id === proofId);
  const pending = index >= 0 ? entries[index] : undefined;
  if (!pending) {
    throw new Error(`proof not found: ${proofId}`);
  }
  const completionProof = proof ?? pending;
  if (completionProof.status === "unknown") {
    throw new Error(
      proof
        ? "completion proof status must be passed, failed, or skipped."
        : "proof is required to resolve a pending proof.",
    );
  }
  if (completionProofConflicts(pending, completionProof)) {
    throw new Error(`completion proof does not match pending proof: ${proofId}`);
  }
  if (pending.status !== "unknown" && pending.status !== completionProof.status) {
    throw new Error(`completion proof status does not match existing proof: ${proofId}`);
  }
  if (pending.status === "unknown") {
    // Preserve the stored evidence identity and timestamp when resolving its status.
    entries[index] = { ...pending, status: completionProof.status };
  }
  return entries.slice(-MAX_CARD_PROOF);
}

function normalizeList<T>(
  value: unknown,
  normalize: (entry: Record<string, unknown>) => T | null,
  limit: number,
  fallback?: T[],
): T[] | undefined {
  return Array.isArray(value)
    ? value
        .map((entry) => (isRecord(entry) ? normalize(entry) : null))
        .filter((entry): entry is T => entry !== null)
        .slice(-limit)
    : fallback;
}

export function normalizeMetadata(
  value: unknown,
  fallback: WorkboardMetadata = {},
  options: {
    allowDependencyLinks?: boolean;
    allowArchivedAt?: boolean;
    automationLaunch?: WorkboardLaunchState;
    preserveProofId?: string;
    preserveNotificationId?: string;
  } = {},
): WorkboardMetadata {
  if (!isRecord(value) && !options.automationLaunch) {
    // No patch means no review write: a stored review must not refuse an unrelated write.
    return trimMetadataToBudget(fallback, {
      ...options,
      reviewWritten: false,
      reviewRequestsWritten: false,
    });
  }
  const record = isRecord(value) ? value : {};
  // The review family owns its own validation and bounds in `store-review.ts`; both
  // card writers funnel through here, so its two rules sit at the write path. The
  // resolved flag says whether *this write* introduced review data - the budget guard is
  // gated on the write, never on the card merely holding a review.
  const resolvedReview = resolveWorkboardReview(record, fallback.review);
  // The review-request family is its own field family with its own bounds; its flag says
  // whether *this write* introduced review-request data, exactly like the review flag.
  const resolvedReviewRequests = resolveWorkboardReviewRequests(record, fallback.reviewRequests);
  const stale = isRecord(record.stale) ? record.stale : null;
  // Archival is a transition owned by archive(), which appends the matching
  // `archived` event. Callers that cannot produce that event (create) must not
  // be able to declare it, or the card is excluded from dispatch from the
  // instant it exists with an event log recording only `created`.
  const hasArchivedAt = Object.hasOwn(record, "archivedAt") && options.allowArchivedAt !== false;
  const hasStale = Object.hasOwn(record, "stale");
  const hasLifecycleStatusSourceUpdatedAt = Object.hasOwn(record, "lifecycleStatusSourceUpdatedAt");
  const links = Array.isArray(record.links)
    ? record.links.map(normalizeLink).filter((link): link is WorkboardLink => link !== null)
    : undefined;
  const normalizedLinks =
    links === undefined
      ? fallback.links
      : options.allowDependencyLinks === false
        ? (() => {
            const dependencyLinks = (fallback.links ?? []).filter(isDependencyLink);
            const ordinaryCapacity = Math.max(0, MAX_CARD_LINKS - dependencyLinks.length);
            return [
              ...dependencyLinks.slice(-MAX_CARD_LINKS),
              ...(ordinaryCapacity > 0
                ? links.filter((link) => !isDependencyLink(link)).slice(-ordinaryCapacity)
                : []),
            ];
          })()
        : links.slice(-MAX_CARD_LINKS);
  const normalized = {
    attempts: normalizeList(
      record.attempts,
      normalizeAttempt,
      MAX_CARD_ATTEMPTS,
      fallback.attempts,
    ),
    comments: normalizeList(
      record.comments,
      (entry) => normalizeComment(entry, fallback.comments),
      MAX_CARD_COMMENTS,
      fallback.comments,
    ),
    links: normalizedLinks,
    proof: normalizeList(record.proof, normalizeProof, MAX_CARD_PROOF, fallback.proof),
    artifacts: normalizeList(
      record.artifacts,
      normalizeArtifact,
      MAX_CARD_ARTIFACTS,
      fallback.artifacts,
    ),
    attachments: normalizeList(
      record.attachments,
      normalizeAttachment,
      MAX_CARD_ATTACHMENTS,
      fallback.attachments,
    ),
    workerLogs: normalizeList(
      record.workerLogs,
      normalizeWorkerLog,
      MAX_CARD_WORKER_LOGS,
      fallback.workerLogs,
    ),
    workerProtocol: Object.hasOwn(record, "workerProtocol")
      ? normalizeWorkerProtocol(record.workerProtocol, fallback.workerProtocol)
      : fallback.workerProtocol,
    automation: normalizeAutomation(
      Object.hasOwn(record, "automation") ? record.automation : {},
      fallback.automation,
      { launch: options.automationLaunch },
    ),
    claim: Object.hasOwn(record, "claim")
      ? record.claim
        ? normalizeClaim(record.claim, fallback.claim)
        : undefined
      : fallback.claim,
    diagnostics: normalizeList(
      record.diagnostics,
      normalizeDiagnostic,
      MAX_CARD_DIAGNOSTICS,
      fallback.diagnostics,
    ),
    notifications: normalizeList(
      record.notifications,
      normalizeNotification,
      MAX_CARD_NOTIFICATIONS,
      fallback.notifications,
    ),
    templateId: normalizeTemplateId(record.templateId) ?? fallback.templateId,
    archivedAt: hasArchivedAt
      ? normalizeTimestamp(record.archivedAt, 0) || undefined
      : fallback.archivedAt,
    stale: hasStale
      ? stale
        ? {
            detectedAt: normalizeTimestamp(stale.detectedAt, Date.now()),
            lastSessionUpdatedAt: normalizeTimestamp(stale.lastSessionUpdatedAt, 0) || undefined,
            reason:
              normalizeBoundedString(stale.reason, fallback.stale?.reason, 240, "stale reason") ??
              "Session has not reported recent activity.",
          }
        : undefined
      : fallback.stale,
    // Host-resolved provenance, never minted from a caller-supplied patch: like
    // `workspaceAccess`, it survives only as the owner already recorded it, and
    // `updateCard` is the single writer that sets it.
    interaction: fallback.interaction,
    // The review family owns its own validation and bounds in `store-review.ts`; both
    // card writers funnel through here, so its two rules sit at the write path.
    review: resolvedReview.review,
    // The review-request family owns its own validation and bounds too; both card writers
    // funnel through here, so its rules sit at the write path next to the review's.
    reviewRequests: resolvedReviewRequests.reviewRequests,
    lifecycleStatusSourceUpdatedAt: hasLifecycleStatusSourceUpdatedAt
      ? normalizeTimestamp(record.lifecycleStatusSourceUpdatedAt, 0)
      : fallback.lifecycleStatusSourceUpdatedAt,
    failureCount:
      resolveOptionalIntegerOption(record.failureCount, { min: 0 }) ?? fallback.failureCount,
  };
  return trimMetadataToBudget(normalized, {
    ...options,
    reviewWritten: resolvedReview.reviewWritten,
    reviewRequestsWritten: resolvedReviewRequests.reviewRequestsWritten,
  });
}

export function normalizeExecution(record: unknown): WorkboardExecution | undefined {
  if (!isRecord(record)) {
    return undefined;
  }
  const now = Date.now();
  // Preserve historical labels as written; old hardcoded "codex" rows cannot be inferred safely.
  const engine = normalizeBoundedString(record.engine, undefined, 160, "execution engine");
  const model = normalizeBoundedString(record.model, undefined, 160, "execution model");
  const normalizedId = normalizeOptionalString(record.id);
  const sessionKey = normalizeOptionalString(record.sessionKey);
  const runId = normalizeRunId(record.runId);
  if (!normalizedId && !engine && !model && !sessionKey && !runId) {
    return undefined;
  }
  const id = normalizedId ?? randomUUID();
  const startedAt = normalizeTimestamp(record.startedAt, now);
  const updatedAt = normalizeTimestamp(record.updatedAt, startedAt);
  return definedFields<WorkboardExecution>({
    id,
    kind: "agent-session",
    mode: normalizeEnumValue(record.mode, WORKBOARD_EXECUTION_MODES, "autonomous"),
    status: normalizeEnumValue(record.status, WORKBOARD_EXECUTION_STATUSES, "idle"),
    startedAt,
    updatedAt,
    engine,
    model,
    sessionKey,
    runId,
  });
}

export function syncExecutionSessionKey(
  execution: WorkboardExecution | undefined,
  sessionKey: string | undefined,
): WorkboardExecution | undefined {
  if (!execution) {
    return undefined;
  }
  return definedFields({
    ...execution,
    sessionKey,
    updatedAt: Date.now(),
  });
}

export function removeUndefinedMetadataFields(metadata: WorkboardMetadata): WorkboardMetadata {
  const next = definedFields({ ...metadata });
  for (const [key, value] of Object.entries(next)) {
    if ((Array.isArray(value) && value.length === 0) || (key === "failureCount" && value === 0)) {
      Reflect.deleteProperty(next, key);
    }
  }
  return next;
}

export function clearDiagnostics(
  metadata: WorkboardMetadata | undefined,
  kinds: readonly WorkboardDiagnosticKind[],
): WorkboardMetadata {
  if (!metadata?.diagnostics) {
    return metadata ?? {};
  }
  return {
    ...metadata,
    diagnostics: metadata.diagnostics.filter((entry) => !kinds.includes(entry.kind)),
  };
}

export function metadataIsEmpty(metadata: WorkboardMetadata | undefined): boolean {
  return !metadata || Object.keys(metadata).length === 0;
}

function metadataByteSize(metadata: WorkboardMetadata): number {
  return Buffer.byteLength(JSON.stringify(metadata), "utf8");
}

export function appendLinkPreservingDependencies(
  links: readonly WorkboardLink[],
  link: WorkboardLink,
): WorkboardLink[] {
  const next = [...links, link];
  if (next.length <= MAX_CARD_LINKS) {
    return next;
  }
  const dropIndex = next.findIndex((entry) => !isDependencyLink(entry));
  if (dropIndex < 0 || dropIndex === next.length - 1) {
    throw new Error("card link limit reached.");
  }
  return next.filter((_, index) => index !== dropIndex);
}

export function trimMetadataToBudget(
  metadata: WorkboardMetadata,
  options: {
    preserveProofId?: string;
    preserveNotificationId?: string;
    /**
     * True when this write carries review data that was not already stored. Only then does
     * the review budget guard run: an unrelated write (comment, proof, link, heartbeat,
     * status settle) on a card that happens to hold a review keeps the trim it always had.
     */
    reviewWritten?: boolean;
    /**
     * True when this write carries review-request data that was not already stored. Only
     * then does the review-request budget guard run, for the same reason as `reviewWritten`.
     */
    reviewRequestsWritten?: boolean;
  } = {},
): WorkboardMetadata {
  let next = removeUndefinedMetadataFields(metadata);
  // Refuse a review that crowds out the data it must not displace, before the trim can
  // drop a comment or a proof to make room for it (R27). The existing order below is
  // untouched: the review family is never a trim candidate at all. Gated on this write
  // introducing review data - a stored review is not ground for refusing a comment.
  if (options.reviewWritten) {
    assertReviewFitsMetadataBudget(next, metadataByteSize, MAX_CARD_METADATA_BYTES);
  }
  // The review-request family gets the same terminal guard, gated on its own write.
  if (options.reviewRequestsWritten) {
    assertReviewRequestsFitMetadataBudget(next, metadataByteSize, MAX_CARD_METADATA_BYTES);
  }
  while (metadataByteSize(next) > MAX_CARD_METADATA_BYTES) {
    const currentSize = metadataByteSize(next);
    for (const key of [
      "attempts",
      "diagnostics",
      "notifications",
      "proof",
      "artifacts",
      "attachments",
      "workerLogs",
      "links",
      "comments",
    ] as const) {
      const entries = next[key];
      if (!entries?.length) {
        continue;
      }
      const preserveId = key === "proof" ? options.preserveProofId : options.preserveNotificationId;
      const index =
        key === "proof" || key === "notifications"
          ? (next[key]?.findIndex((entry) => entry.id !== preserveId) ?? -1)
          : key === "links"
            ? (next.links?.findIndex((link) => !isDependencyLink(link)) ?? -1)
            : 0;
      if (index < 0) {
        continue;
      }
      next = removeUndefinedMetadataFields({
        ...next,
        [key]: entries.filter((_, entryIndex) => entryIndex !== index),
      });
      break;
    }
    if (metadataByteSize(next) >= currentSize) {
      if (options.preserveProofId) {
        throw new Error(`card metadata cannot retain proof: ${options.preserveProofId}`);
      }
      if (options.preserveNotificationId) {
        throw new Error(
          `card metadata cannot retain notification: ${options.preserveNotificationId}`,
        );
      }
      break;
    }
  }
  return next;
}
