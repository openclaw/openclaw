import type { QuestionRecord } from "@openclaw/gateway-client/browser";
import { resolveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  QuestionAnswers,
  QuestionRequestedEvent,
  QuestionResolvedEvent,
} from "../../../packages/gateway-protocol/src/index.js";
import { createChangeListeners } from "../../../src/shared/listeners.js";
import { GatewayRequestError } from "../api/gateway-connect-errors.ts";
import type { GatewayEventFrame } from "../api/gateway.ts";
import { t } from "../i18n/index.ts";
import { formatUiError } from "../lib/format-error.ts";
import { pendingReconnectDispatch } from "./connection-bootstrap.ts";
import {
  invalidateQuestionList,
  registerQuestionClientOwner,
  requestQuestionGateway,
  unregisterQuestionClientOwner,
  type QuestionClient,
  type QuestionClientResolutionOwner,
} from "./question-prompt-client.ts";
import { parseQuestion } from "./question-prompt-parse.ts";
import { clearSecretQuestionDrafts } from "./question-prompt-secret-store.ts";
import { retryControlUiImport } from "./stale-chunk-reload.ts";

export type QuestionDraft = {
  selected: Set<string>;
  freeText: string;
};

export type QuestionPrompt = Omit<QuestionRecord, "status"> & {
  status: QuestionRecord["status"] | "unavailable";
  submittedAnswers?: QuestionAnswers;
  answeredElsewhere: boolean;
  localResolutionConfirmed: boolean;
  locallyExpired: boolean;
  submitting: boolean;
  error: string | null;
  drafts: Map<string, QuestionDraft>;
  secretStoreAllowedHostsDraft?: string;
  revision: number;
};

export type QuestionPromptState = QuestionClientResolutionOwner & {
  ownerClient: QuestionClient | null;
  prompts: Map<string, QuestionPrompt>;
  readonly snapshot: QuestionPrompt[];
  unmatchedResolutions: Map<string, QuestionResolvedEvent>;
  revision: number;
  expiryTimer: ReturnType<typeof globalThis.setTimeout> | null;
  refreshRetryTimer: ReturnType<typeof globalThis.setTimeout> | null;
  refreshGeneration: number;
  refreshing: boolean;
  onChange: () => void;
  subscribe: (listener: () => void) => () => void;
};

const REFRESH_RETRY_DELAYS_MS = [1_000, 2_000, 4_000] as const;

function questionAnswersEqual(
  left: QuestionAnswers | undefined,
  right: QuestionAnswers | undefined,
): boolean {
  if (!left || !right) {
    return false;
  }
  const leftIds = Object.keys(left.answers).toSorted();
  const rightIds = Object.keys(right.answers).toSorted();
  return (
    leftIds.length === rightIds.length &&
    leftIds.every(
      (id, index) =>
        id === rightIds[index] &&
        left.answers[id]?.length === right.answers[id]?.length &&
        left.answers[id]?.every((answer, answerIndex) =>
          Object.is(answer, right.answers[id]?.[answerIndex]),
        ),
    )
  );
}

function parseQuestionRecord(payload: QuestionRecord): QuestionRecord | null {
  const questions = payload.questions.map(parseQuestion);
  if (!questions.every((question) => question !== null)) {
    return null;
  }
  return {
    ...payload,
    id: payload.id.trim(),
    questions,
    ...(payload.agentId ? { agentId: payload.agentId.trim() } : {}),
    ...(payload.sessionKey ? { sessionKey: payload.sessionKey.trim() } : {}),
    ...(payload.runId ? { runId: payload.runId.trim() } : {}),
  };
}

export function createQuestionPromptState(onChange: () => void = () => {}): QuestionPromptState {
  const listeners = createChangeListeners();
  let snapshot: QuestionPrompt[] = [];
  const state: QuestionPromptState = {
    client: null,
    ownerClient: null,
    clientGeneration: 0,
    refreshGeneration: 0,
    refreshing: false,
    prompts: new Map(),
    get snapshot() {
      return snapshot;
    },
    unmatchedResolutions: new Map(),
    revision: 0,
    expiryTimer: null,
    refreshRetryTimer: null,
    onChange: () => {
      snapshot = [...state.prompts.values()].toSorted(
        (left, right) => left.createdAtMs - right.createdAtMs || left.id.localeCompare(right.id),
      );
      onChange();
      listeners.publish();
    },
    subscribe: listeners.subscribe,
    onQuestionResolution: (resolution) => recordQuestionResolution(state, resolution),
  };
  return state;
}

function clearQuestionPromptTimer(
  state: QuestionPromptState,
  field: "expiryTimer" | "refreshRetryTimer",
): void {
  const timer = state[field];
  if (timer) {
    globalThis.clearTimeout(timer);
    state[field] = null;
  }
}

function scheduleExpiry(state: QuestionPromptState): void {
  clearQuestionPromptTimer(state, "expiryTimer");
  let nextExpiry = Infinity;
  for (const prompt of state.prompts.values()) {
    if (prompt.status === "pending") {
      nextExpiry = Math.min(nextExpiry, prompt.expiresAtMs);
    }
  }
  if (nextExpiry === Infinity) {
    return;
  }
  state.expiryTimer = globalThis.setTimeout(
    () => {
      state.expiryTimer = null;
      const now = Date.now();
      let changed = false;
      for (const prompt of state.prompts.values()) {
        if (prompt.status === "pending" && prompt.expiresAtMs <= now) {
          prompt.status = "expired";
          clearSecretQuestionDrafts(prompt.questions, prompt.drafts);
          prompt.locallyExpired = true;
          prompt.submitting = false;
          prompt.error = null;
          prompt.revision = ++state.revision;
          changed = true;
        }
      }
      scheduleExpiry(state);
      if (changed) {
        state.onChange();
      }
    },
    resolveTimerTimeoutMs(nextExpiry - Date.now(), 0, 0),
  );
}

function storeQuestionRecord(
  state: QuestionPromptState,
  id: string,
  record: QuestionRecord,
  previous?: QuestionPrompt,
): void {
  const revision = ++state.revision;
  const drafts = previous?.drafts ?? new Map();
  if (record.status !== "pending") {
    clearSecretQuestionDrafts(record.questions, drafts);
  }
  const prompt: QuestionPrompt = {
    ...record,
    ...(previous?.submittedAnswers ? { submittedAnswers: previous.submittedAnswers } : {}),
    answeredElsewhere:
      record.status === "answered" && !previous?.localResolutionConfirmed && !previous?.submitting,
    localResolutionConfirmed: previous?.localResolutionConfirmed ?? false,
    locallyExpired: false,
    submitting:
      record.status === "pending" ||
      (record.status === "answered" && !(previous?.localResolutionConfirmed ?? false))
        ? (previous?.submitting ?? false)
        : false,
    error: record.status === "pending" ? (previous?.error ?? null) : null,
    drafts,
    ...(previous?.secretStoreAllowedHostsDraft !== undefined
      ? { secretStoreAllowedHostsDraft: previous.secretStoreAllowedHostsDraft }
      : {}),
    revision,
  };
  const unmatched = state.unmatchedResolutions.get(id);
  if (unmatched) {
    state.unmatchedResolutions.delete(id);
    applyQuestionResolution(state, prompt, unmatched);
  }
  state.prompts.set(id, prompt);
}

function applyQuestionResolution(
  state: QuestionPromptState,
  prompt: QuestionPrompt,
  resolved: QuestionResolvedEvent,
): void {
  prompt.status = resolved.status;
  prompt.resolvedBy = resolved.resolvedBy;
  clearSecretQuestionDrafts(prompt.questions, prompt.drafts);
  prompt.answers = resolved.status === "answered" ? resolved.answers : undefined;
  const matchesSubmittedAnswer =
    resolved.status === "answered" &&
    questionAnswersEqual(prompt.submittedAnswers, resolved.answers);
  prompt.answeredElsewhere =
    resolved.status === "answered" &&
    !prompt.localResolutionConfirmed &&
    !matchesSubmittedAnswer &&
    !prompt.submitting;
  prompt.locallyExpired = false;
  if (resolved.status !== "answered" || prompt.localResolutionConfirmed) {
    prompt.submitting = false;
  }
  prompt.error = null;
  prompt.revision = ++state.revision;
}

function recordQuestionResolution(
  state: QuestionPromptState,
  resolved: QuestionResolvedEvent,
): void {
  if (state.client) {
    invalidateQuestionList(state.client);
  }
  const prompt = state.prompts.get(resolved.id);
  if (prompt) {
    applyQuestionResolution(state, prompt, resolved);
    scheduleExpiry(state);
  } else {
    state.unmatchedResolutions.set(resolved.id, resolved);
    state.revision += 1;
  }
  state.onChange();
}

export function handleQuestionPromptEvent(
  state: QuestionPromptState,
  event: Pick<GatewayEventFrame, "event" | "payload">,
): boolean {
  if (event.event === "question.requested") {
    // SAFETY: This named Gateway event carries its validated canonical question record.
    const record = parseQuestionRecord(event.payload as QuestionRequestedEvent);
    if (!record || record.status !== "pending") {
      return false;
    }
    if (state.client) {
      invalidateQuestionList(state.client);
    }
    const previous = state.prompts.get(record.id);
    if (previous && previous.status !== "pending") {
      return true;
    }
    storeQuestionRecord(state, record.id, record, previous);
    scheduleExpiry(state);
    state.onChange();
    return true;
  }
  if (event.event === "sessions.changed") {
    const payload = isRecord(event.payload) ? event.payload : {};
    const { sessionKey } = payload;
    const moved = !sessionKey || payload.catalogChanged === true;
    const retired = payload.archived === true || payload.reason === "delete";
    const affected = [...state.prompts.values()].some(
      (prompt) =>
        prompt.status === "pending" &&
        (moved || (retired && prompt.requesterSessionKey === sessionKey)),
    );
    if (state.client && (affected || (moved && state.refreshing))) {
      invalidateQuestionList(state.client, event);
      refreshPendingQuestionsWithRetry(state, state.client);
    }
    return false;
  }
  if (event.event !== "question.resolved") {
    return false;
  }
  // SAFETY: This named Gateway event carries the manager's canonical terminal outcome.
  const resolved = event.payload as QuestionResolvedEvent;
  recordQuestionResolution(state, { ...resolved, id: resolved.id.trim() });
  return true;
}

export function isQuestionNotFoundError(error: unknown): boolean {
  return (
    error instanceof GatewayRequestError &&
    isRecord(error.details) &&
    error.details.reason === "QUESTION_NOT_FOUND"
  );
}

function markRecoveryUnavailable(state: QuestionPromptState, prompt: QuestionPrompt): void {
  prompt.status = "unavailable";
  clearSecretQuestionDrafts(prompt.questions, prompt.drafts);
  prompt.answers = undefined;
  prompt.answeredElsewhere = false;
  prompt.localResolutionConfirmed = false;
  prompt.locallyExpired = false;
  prompt.submitting = false;
  prompt.error = null;
  prompt.revision = ++state.revision;
}

async function refreshPendingQuestions(
  state: QuestionPromptState,
  client: QuestionClient,
  isCurrentClient: () => boolean,
): Promise<boolean> {
  const startedAtRevision = state.revision;
  const listResult = await requestQuestionGateway(client, "question.list", {});
  const records = listResult.questions.map(parseQuestionRecord);
  if (!records.every((record) => record !== null)) {
    invalidateQuestionList(client);
    return false;
  }
  if (!isCurrentClient()) {
    return false;
  }
  const refreshedIds = new Set(records.map((record) => record.id));
  for (const record of records) {
    const previous = state.prompts.get(record.id);
    if (!previous || previous.revision <= startedAtRevision || previous.locallyExpired) {
      storeQuestionRecord(state, record.id, record, previous);
    }
  }
  scheduleExpiry(state);
  state.onChange();
  const missing: Array<{
    id: string;
    prompt: QuestionPrompt | undefined;
    revision: number;
  }> = [...state.prompts.values()]
    .filter(
      (prompt) =>
        (prompt.locallyExpired ||
          (prompt.status === "pending" && prompt.revision <= startedAtRevision)) &&
        !refreshedIds.has(prompt.id),
    )
    .map((prompt) => ({ id: prompt.id, prompt, revision: prompt.revision }));
  const missingIds = new Set(missing.map((candidate) => candidate.id));
  for (const id of state.unmatchedResolutions.keys()) {
    if (!refreshedIds.has(id) && !missingIds.has(id)) {
      missing.push({ id, prompt: undefined, revision: state.revision });
      missingIds.add(id);
    }
  }
  const recovered = await Promise.all(
    missing.map(async (candidate) => {
      const result = await requestQuestionGateway(client, "question.get", {
        id: candidate.id,
      }).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      if (!isCurrentClient()) {
        return false;
      }
      const current = state.prompts.get(candidate.id);
      if (candidate.prompt && current !== candidate.prompt) {
        return Boolean(current && current.status !== "pending" && !current.locallyExpired);
      }
      if (
        candidate.prompt &&
        current?.revision !== candidate.revision &&
        !current?.locallyExpired
      ) {
        return current?.status !== "pending";
      }
      if (!candidate.prompt && !state.unmatchedResolutions.has(candidate.id)) {
        return true;
      }
      if (!result.ok) {
        if (!isQuestionNotFoundError(result.error)) {
          return false;
        }
        if (current) {
          markRecoveryUnavailable(state, current);
          scheduleExpiry(state);
        }
        state.unmatchedResolutions.delete(candidate.id);
        state.onChange();
        return true;
      }
      const record = parseQuestionRecord(result.value.question);
      if (!record) {
        return false;
      }
      storeQuestionRecord(state, candidate.id, record, current);
      scheduleExpiry(state);
      state.onChange();
      return true;
    }),
  );
  return isCurrentClient() && recovered.every(Boolean);
}

export function refreshPendingQuestionsWithRetry(
  state: QuestionPromptState,
  client: QuestionClient,
  isCurrentClient: () => boolean = () => state.client === client,
): void {
  const clientGeneration = state.clientGeneration;
  const refreshGeneration = ++state.refreshGeneration;
  const refreshIsCurrent = () =>
    state.client === client &&
    state.clientGeneration === clientGeneration &&
    state.refreshGeneration === refreshGeneration &&
    isCurrentClient();
  let retryIndex = 0;
  const run = async () => {
    if (!refreshIsCurrent()) {
      return;
    }
    let complete: boolean;
    try {
      state.refreshing = true;
      complete = await refreshPendingQuestions(state, client, refreshIsCurrent);
    } catch {
      complete = false;
    }
    if (!refreshIsCurrent()) {
      return;
    }
    state.refreshing = !complete;
    if (complete) {
      return;
    }
    const delayMs = REFRESH_RETRY_DELAYS_MS[retryIndex];
    retryIndex = Math.min(retryIndex + 1, REFRESH_RETRY_DELAYS_MS.length - 1);
    state.refreshRetryTimer = globalThis.setTimeout(() => {
      state.refreshRetryTimer = null;
      void run();
    }, delayMs);
  };
  const dispatch =
    state.prompts.size === 0 &&
    state.unmatchedResolutions.size === 0 &&
    pendingReconnectDispatch(client);
  if (dispatch) {
    void dispatch.ready.then((resume) => {
      if (resume) {
        void run();
      }
    });
  } else {
    void run();
  }
}

export function setQuestionPromptClient(
  state: QuestionPromptState,
  client: QuestionClient | null,
): void {
  clearQuestionPromptTimer(state, "refreshRetryTimer");
  if (state.client === client) {
    return;
  }

  if (state.client) {
    unregisterQuestionClientOwner(state.client, state);
  }
  state.clientGeneration += 1;
  const ownerChanged =
    client !== null && state.ownerClient !== null && state.ownerClient !== client;
  state.client = client;
  if (client !== null) {
    state.ownerClient = client;
    registerQuestionClientOwner(client, state);
  }

  if (ownerChanged) {
    const changed = state.prompts.size > 0 || state.unmatchedResolutions.size > 0;
    clearQuestionPromptTimer(state, "expiryTimer");
    state.prompts.clear();
    state.unmatchedResolutions.clear();
    if (changed) {
      state.revision += 1;
      state.onChange();
    }
    return;
  }

  if (client) {
    scheduleExpiry(state);
  }
  let changed = false;
  for (const prompt of state.prompts.values()) {
    if (!prompt.submitting) {
      continue;
    }
    prompt.submitting = false;
    prompt.revision = ++state.revision;
    changed = true;
  }
  if (changed) {
    state.onChange();
  }
}

export function disposeQuestionPromptState(state: QuestionPromptState): void {
  if (state.client) {
    unregisterQuestionClientOwner(state.client, state);
  }
  clearQuestionPromptTimer(state, "expiryTimer");
  clearQuestionPromptTimer(state, "refreshRetryTimer");
  state.clientGeneration += 1;
  state.client = null;
}

async function resolveQuestionPrompt(
  state: QuestionPromptState,
  id: string,
  resolution: { answers: QuestionAnswers["answers"] } | { cancel: true },
): Promise<void> {
  const prompt = state.prompts.get(id);
  const client = state.client;
  const clientGeneration = state.clientGeneration;
  if (!prompt || prompt.status !== "pending" || prompt.submitting) {
    return;
  }
  if (!client) {
    prompt.error = t("chat.questions.disconnected");
    prompt.revision = ++state.revision;
    state.onChange();
    return;
  }
  prompt.submitting = true;
  prompt.error = null;
  prompt.revision = ++state.revision;
  state.onChange();
  try {
    const { sendQuestionResolution } = await retryControlUiImport(
      () => import("./question-prompt-submission.ts"),
    );
    await sendQuestionResolution(state, client, clientGeneration, id, prompt, resolution);
  } catch (error) {
    if (state.client !== client || state.clientGeneration !== clientGeneration) {
      return;
    }
    const current = state.prompts.get(id);
    if (!current) {
      return;
    }
    current.submitting = false;
    if (current.status === "pending") {
      current.error = formatUiError(error);
    } else if (current.status === "answered" && !current.localResolutionConfirmed) {
      current.answeredElsewhere = !questionAnswersEqual(current.submittedAnswers, current.answers);
    }
    current.revision = ++state.revision;
    state.onChange();
  }
}

export async function submitQuestionPrompt(
  state: QuestionPromptState,
  id: string,
  answers: QuestionAnswers["answers"],
): Promise<void> {
  await resolveQuestionPrompt(state, id, { answers });
}

export async function cancelQuestionPrompt(state: QuestionPromptState, id: string): Promise<void> {
  await resolveQuestionPrompt(state, id, { cancel: true });
}

export function listQuestionPrompts(state: QuestionPromptState): QuestionPrompt[] {
  return state.snapshot;
}
