import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { isCronRunSessionKey } from "openclaw/plugin-sdk/session-key-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { Page } from "./page-context.js";
import {
  checkRunMessage,
  previousMemorySources,
  type MemorySource,
  SCRIBE_SESSION_TARGET,
  SCRIBES,
  scribeDeclarationKey,
  scribeLabel,
  setupIdempotencyKey,
  type RunMessageCheck,
  type ScribeDefinition,
  type ScribePlugin,
} from "./scribes-catalog.js";

export type ScribeStatus =
  | "available"
  | "starting"
  | "importing"
  | "waiting"
  | "stopped"
  | "on"
  | "attention"
  | "paused"
  | "failing"
  | "done"
  | "missing";

type ScribeSession = {
  key: string;
  sessionId?: string;
  activeRunIds?: string[];
  lastRunId?: string;
  startedAt?: number;
  displayName?: string;
  agentId?: string;
  archived?: boolean;
  createdAt?: number;
  model?: string;
  status?: string;
};

export type ScribeJob = {
  id: string;
  declarationKey?: string;
  agentId?: string;
  effectiveAgentId?: string | null;
  enabled: boolean;
  configRevision?: string;
  sessionTarget?: string;
  sessionKey?: string;
  schedule: { kind: string; expr?: string; tz?: string; everyMs?: number; at?: string };
  failureAlert?: false | { after?: number };
  scheduledToolPolicy?: { mode?: string };
  payload?: { kind: string; message?: string } & Record<string, unknown>;
  activeHours?: unknown;
  pacing?: unknown;
  idleOnly?: boolean;
  trigger?: unknown;
  delivery?: unknown;
  createdAtMs?: number;
  state: {
    nextRunAtMs?: number;
    runningAtMs?: number;
    lastRunAtMs?: number;
    lastRunStatus?: "ok" | "error" | "skipped";
    lastError?: string;
    lastDurationMs?: number;
    consecutiveErrors?: number;
    autoDisabled?: { reason: string };
  };
};

export type ScribeRun = {
  report?: ScribeResult;
  result?: { outcome: string };
  ts: number;
  runAtMs?: number;
  status?: "ok" | "error" | "skipped";
  completionStatus?: "succeeded" | "failed" | "unknown";
  summary?: string;
  error?: string;
  durationMs?: number;
  model?: string;
  usage?: { total_tokens?: number };
  runId?: string;
  sessionKey?: string;
  sessionId?: string;
};

type ScribeResult = {
  state: "on" | "done" | "failed" | "needs-attention";
  summary: string;
};

export type ScribeSnapshot = {
  scribe: ScribeDefinition;
  status: ScribeStatus;
  importRunId?: string;
  runs?: ScribeRun[];
  lastRun?: ScribeRun;
  session?: ScribeSession;
  job?: ScribeJob;
  jobs: ScribeJob[];
  result?: ScribeResult;
  savedRecords?: { count: number; kind: "claims" | "records"; morePossible: boolean };
  runMessage?: RunMessageCheck;
  memorySources?: MemorySource[];
  memoryInstructions?: string | null;
};

export type PluginReadiness = "missing" | "disabled" | "needs-sign-in" | "ready";

export const neededPluginState = (
  scribe: ScribeDefinition,
  detection: ScribeDetection,
): PluginReadiness | undefined => scribe.plugin && detection.plugins?.[scribe.plugin.id];

export type ScribeDetection = {
  activeConversations?: number;
  archivedConversations?: number;
  memoryFile?: { size?: number } | null;
  plugins?: Record<string, PluginReadiness>;
  tokens?: Record<string, AccountTokens>;
};

type AccountTokens = { bot?: boolean; user?: boolean };

type ScribeReader = Pick<ControlUiHost, "request">;

function messageText(message: unknown): string {
  if (!isRecord(message)) {
    return "";
  }
  const content = message.content ?? message.text;
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
      .join("\n");
  }
  return "";
}

const STATUS_LINE =
  /^scribe status\s*:\s*(on|done|failed|needs[ -]attention)\b\s*(?:[—–:-]+\s*)?(.*)$/i;

export function statusFromText(text: string): ScribeResult | undefined {
  for (const line of text.split(/\n|(?<=[.!?])\s+(?=[*_`>]*scribe status\b)/i).toReversed()) {
    const match = STATUS_LINE.exec(
      line
        .replace(/[*`>]/g, "")
        .trim()
        .replace(/^_+|_+$/g, ""),
    );
    if (match) {
      // SAFETY: the pattern only matches the four states.
      const state = match[1]!.toLowerCase().replace(" ", "-") as ScribeResult["state"];
      return { state, summary: match[2]!.trim() };
    }
  }
  return undefined;
}

function parseScribeResult(
  messages: readonly unknown[],
  options: {
    answers?: (sent: unknown, reply: unknown) => boolean;
    run?: { start: number; end: number; sharedJobId?: string };
  } = {},
) {
  const { answers, run } = options;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (!isRecord(message) || message.role !== "assistant") {
      continue;
    }
    const until = messageTime(message);
    if (run && until !== undefined && (until < run.start || until > run.end)) {
      continue;
    }
    const result = statusFromText(messageText(message));
    const source = message.openclawAutomation;
    if (run?.sharedJobId) {
      if (
        !isRecord(source) ||
        source.kind !== "cron" ||
        source.jobId !== run.sharedJobId ||
        until === undefined
      ) {
        continue;
      }
      const turn = source.turn;
      if (
        isRecord(turn) &&
        typeof turn.startedAtMs === "number" &&
        typeof turn.endedAtMs === "number" &&
        run.start <= turn.startedAtMs &&
        turn.startedAtMs <= turn.endedAtMs &&
        turn.endedAtMs <= until
      ) {
        return { result, index, since: turn.startedAtMs, until: turn.endedAtMs };
      }
    }
    if (run) {
      return { result, index, until };
    }
    if (result && !source) {
      const prompt = messages[lastSent(messages.slice(0, index))];
      if (!answers || answers(prompt, message)) {
        return { result, index, prompt, reply: message };
      }
    }
  }
  return { result: undefined, index: -1 };
}

const isUser = (message: unknown) => isRecord(message) && message.role === "user";
const lastSent = (messages: readonly unknown[]) => messages.findLastIndex(isUser);

type ScribeHistory = {
  sessionId?: string;
  olderCursor?: string;
  messages?: unknown[];
  pendingInputs?: {
    items: {
      runId?: string;
      state: string;
      endCause?: string;
      acceptedAt: number;
      message?: unknown;
    }[];
  };
  inFlightRun?: { runId: string; startedAt?: number };
  continuation?: { source: string; runId: string; sourceRunIds: string[] };
};

export const isOn = (status: ScribeStatus) => status !== "available" && status !== "done";

function messageRunId(message: unknown): string | undefined {
  if (!isRecord(message)) {
    return undefined;
  }
  const meta = message["__openclaw"];
  const id = isRecord(meta)
    ? (meta.runId ?? meta.idempotencyKey ?? message.idempotencyKey)
    : message.idempotencyKey;
  return typeof id === "string" ? id.replace(/:user$/, "") : undefined;
}

function memoryImportRunOwner(session: ScribeSession, history: ScribeHistory) {
  const key = setupIdempotencyKey("memory", session.key, "");
  const continuations = new Map<string, string[]>();
  const retain = (value: unknown) => {
    if (
      isRecord(value) &&
      value.source === "restart" &&
      typeof value.runId === "string" &&
      Array.isArray(value.sourceRunIds)
    ) {
      continuations.set(
        value.runId,
        value.sourceRunIds.filter((id): id is string => typeof id === "string"),
      );
    }
  };
  retain(history.continuation);
  for (const message of history.messages ?? []) {
    const metadata = isRecord(message) ? message["__openclaw"] : undefined;
    const continuation = isRecord(metadata) ? metadata.continuation : undefined;
    if (isRecord(continuation) && continuation.runId === messageRunId(message)) {
      retain(continuation);
    }
  }
  return (runId: string | undefined): string | undefined => {
    const pending = runId ? [runId] : [];
    const seen = new Set<string>();
    for (const id of pending) {
      if (seen.has(id)) {
        continue;
      }
      seen.add(id);
      if (id.startsWith(key)) {
        return id;
      }
      pending.push(...(continuations.get(id) ?? []));
    }
    return undefined;
  };
}

function memoryImportState(
  session: ScribeSession,
  history: ScribeHistory,
  result?: ScribeResult,
  fromThisTurn = false,
): Pick<ScribeSnapshot, "status" | "importRunId"> {
  const owner = memoryImportRunOwner(session, history);
  const runs = session.activeRunIds?.filter((id) => owner(id));
  const live = history.inFlightRun;
  const running = live && runs?.includes(live.runId) ? live : undefined;
  const importRunId = running?.runId ?? (runs?.length === 1 ? runs[0] : undefined);
  if (importRunId) {
    const lastMessage = history.messages?.at(-1);
    const at = messageTime(lastMessage);
    const timedOut =
      running?.startedAt !== undefined &&
      at !== undefined &&
      at >= running.startedAt &&
      isRecord(lastMessage) &&
      lastMessage.role === "assistant" &&
      lastMessage.stopReason === "aborted" &&
      typeof lastMessage.errorMessage === "string" &&
      lastMessage.errorMessage.includes("(first-event timeout)");
    return { status: timedOut ? "waiting" : "importing", importRunId };
  }
  if (runs?.length) {
    return { status: "importing" };
  }
  const lastWasImport = session.lastRunId ? Boolean(owner(session.lastRunId)) : undefined;
  const setupSent = lastSent(history.messages ?? []) >= 0;
  if (
    lastWasImport &&
    (!result || !fromThisTurn) &&
    session.status &&
    ENDED_WITHOUT_RESULT.has(session.status)
  ) {
    return { status: session.status === "killed" ? "stopped" : "failing" };
  }
  if (!result && (session.activeRunIds?.length || lastWasImport === false)) {
    return { status: "available" };
  }
  return { status: deriveStatus({ session, result, setupSent }) };
}

export const expectsReport = (run: ScribeRun) =>
  run.status !== "skipped" && !(run.status === "ok" && run.result?.outcome === "no_change");

export const schedulerFailed = (run: ScribeRun) =>
  run.status === "error" || run.completionStatus === "failed";

export const runFailed = (run: ScribeRun) => schedulerFailed(run) || run.report?.state === "failed";

const ENDED_WITHOUT_RESULT = new Set(["failed", "interrupted", "killed", "timeout"]);

function deriveStatus(input: {
  latest?: ScribeRun;
  session?: ScribeSession;
  job?: ScribeJob;
  result?: ScribeResult;
  setupSent: boolean;
}): ScribeStatus {
  const { session, job, result, setupSent, latest } = input;
  if (!session || session.archived) {
    return job ? "missing" : "available";
  }
  if (job) {
    if (job.state.autoDisabled) {
      return "failing";
    }
    if (!job.enabled) {
      return "paused";
    }
    if (result?.state === "failed") {
      return "failing";
    }
    if (
      latest
        ? schedulerFailed(latest)
        : (job.state.consecutiveErrors ?? 0) > 0 || job.state.lastRunStatus === "error"
    ) {
      return "failing";
    }
    return result?.state === "needs-attention" ? "attention" : "on";
  }
  if (!result) {
    if (!setupSent) {
      return "available";
    }
    return session.status && ENDED_WITHOUT_RESULT.has(session.status) ? "failing" : "starting";
  }
  return result.state === "done" ? "done" : result.state === "on" ? "available" : "failing";
}

async function findSessions(host: ScribeReader, agentId: string, scribe: ScribeDefinition) {
  const title = scribeLabel(scribe);
  const result = await host.request<{ sessions?: unknown[] }>("sessions.list", {
    agentId,
    search: title,
    archived: "all",
    limit: 20,
  });
  return (result?.sessions ?? []).filter(
    (row): row is ScribeSession =>
      isRecord(row) && typeof row.key === "string" && row.displayName === title,
  );
}

const SESSION_TARGET = "session:";

export function jobConversationKey(job: ScribeJob) {
  if (job.sessionTarget?.startsWith(SESSION_TARGET)) {
    return job.sessionTarget.slice(SESSION_TARGET.length);
  }
  return job.sessionTarget === SCRIBE_SESSION_TARGET ? job.sessionKey : undefined;
}

async function describeTargets(host: ScribeReader, keyed: ScribeJob[]) {
  const keys = new Set(
    keyed.flatMap((job) => {
      const key = jobConversationKey(job);
      return key ? [key] : [];
    }),
  );
  const rows = await Promise.all(
    [...keys].map((key) =>
      host.request<{ session?: unknown }>("sessions.describe", { key }).then((r) => r?.session),
    ),
  );
  return rows.filter((row): row is ScribeSession => isRecord(row) && typeof row.key === "string");
}

async function pairScribe(
  host: ScribeReader,
  agentId: string,
  scribe: ScribeDefinition,
  keyed: ScribeJob[],
) {
  const sessions = keyed.length
    ? await describeTargets(host, keyed)
    : await findSessions(host, agentId, scribe);
  const session = sessions.find((row) => !row.archived) ?? sessions[0];
  const job =
    keyed.find((entry) => session && jobConversationKey(entry) === session.key) ?? keyed[0];
  return { session, job };
}

async function findJobs(host: ScribeReader, agentId?: string) {
  const jobs = new Map<string, ScribeJob[]>();
  let offset: number | null = 0;
  for (let page = 0; offset !== null && page < 10; page++) {
    const result: { jobs?: unknown[]; nextOffset?: number | null; hasMore?: boolean } =
      await host.request("cron.list", { agentId, includeDisabled: true, limit: 200, offset });
    for (const job of result?.jobs ?? []) {
      if (
        isRecord(job) &&
        typeof job.id === "string" &&
        typeof job.declarationKey === "string" &&
        job.declarationKey.startsWith("knowledge:scribe:")
      ) {
        // SAFETY: a scheduler job row; the fields the view reads are optional or checked.
        jobs.set(job.declarationKey, [...(jobs.get(job.declarationKey) ?? []), job as ScribeJob]);
      }
    }
    offset = result?.hasMore && typeof result.nextOffset === "number" ? result.nextOffset : null;
  }
  return { jobs, complete: offset === null };
}

export async function hasScribeSetup(
  host: ScribeReader,
  agentId: string,
  scribe: ScribeDefinition,
  members: readonly string[],
) {
  const shared = members.length > 1;
  const { jobs, complete } = await findJobs(host, shared ? undefined : agentId);
  const existing = jobs.get(scribeDeclarationKey(scribe.id)) ?? [];
  return (
    !complete ||
    existing.some(
      (job) => !shared || (job.effectiveAgentId && members.includes(job.effectiveAgentId)),
    ) ||
    (await findSessions(host, agentId, scribe)).length > 0
  );
}

function readHistory(host: ScribeReader, session: ScribeSession, agentId: string, cursor?: string) {
  return host
    .request<ScribeHistory>("chat.history", {
      sessionKey: session.key,
      agentId,
      limit: 100,
      ...(cursor ? { cursor } : {}),
    })
    .catch(() => undefined);
}

const verifiesSaves = (result?: ScribeResult) => result?.state === "done" || result?.state === "on";

async function readMemoryInstructions(
  host: ScribeReader,
  session: ScribeSession,
  agentId: string,
  history: ScribeHistory,
  input: unknown,
): Promise<string | null> {
  const metadata = isRecord(input) ? input["__openclaw"] : undefined;
  const messageId = isRecord(metadata) ? metadata.id : undefined;
  const inputKey = isRecord(input)
    ? (input.idempotencyKey ?? (isRecord(metadata) ? metadata.idempotencyKey : undefined))
    : undefined;
  const legacy =
    isRecord(metadata) &&
    (Array.isArray(metadata.knowledgeMemorySources) ||
      (typeof inputKey === "string" &&
        inputKey.startsWith(setupIdempotencyKey("memory", session.key, "")))) &&
    !Object.hasOwn(metadata, "knowledgeMemoryAutomatic") &&
    !Object.hasOwn(metadata, "knowledgeMemoryInstructionsFromInput");
  if (
    !isRecord(metadata) ||
    (!legacy &&
      (metadata.knowledgeMemoryAutomatic !== true ||
        metadata.knowledgeMemoryInstructionsFromInput !== true)) ||
    !history.sessionId ||
    (session.sessionId && session.sessionId !== history.sessionId) ||
    typeof messageId !== "string" ||
    !messageId
  ) {
    return null;
  }
  const result = await host
    .request<{ ok: boolean; message?: unknown }>("chat.message.get", {
      sessionKey: session.key,
      agentId,
      sessionId: history.sessionId,
      messageId,
    })
    .catch(() => undefined);
  const message = result?.message;
  const full = isRecord(message) ? message["__openclaw"] : undefined;
  if (
    !result?.ok ||
    !isRecord(message) ||
    message.role !== "user" ||
    message.display === false ||
    message.excludeFromContext === true ||
    (message.provenance !== undefined &&
      (!isRecord(message.provenance) || message.provenance.kind !== "external_user")) ||
    !isRecord(full) ||
    full.id !== messageId ||
    full.truncated === true ||
    (legacy
      ? Object.hasOwn(full, "knowledgeMemoryAutomatic") ||
        Object.hasOwn(full, "knowledgeMemoryInstructionsFromInput")
      : full.knowledgeMemoryAutomatic !== true ||
        full.knowledgeMemoryInstructionsFromInput !== true) ||
    JSON.stringify(full.knowledgeMemorySources) !==
      JSON.stringify(metadata.knowledgeMemorySources) ||
    (legacy &&
      !Array.isArray(metadata.knowledgeMemorySources) &&
      (message.idempotencyKey ?? full.idempotencyKey) !== inputKey)
  ) {
    return null;
  }
  const text = messageText(message);
  return text.trim() ? text : null;
}

async function memoryReport(
  host: ScribeReader,
  session: ScribeSession,
  agentId: string,
  history: ScribeHistory,
  visible: boolean,
  restoreInstructions: boolean,
) {
  const finish = async (report: ReturnType<typeof selectMemoryReport>) =>
    restoreInstructions && report.memoryInstructions === null
      ? {
          ...report,
          memoryInstructions: await readMemoryInstructions(
            host,
            session,
            agentId,
            history,
            report.memoryInput,
          ),
        }
      : report;
  const first = selectMemoryReport(session, history, visible, Boolean(history.olderCursor));
  if (!first.needsOlder || !history.olderCursor) {
    return finish(first);
  }
  const older = await readHistory(host, session, agentId, history.olderCursor);
  if (!older) {
    return finish(selectMemoryReport(session, history, visible, false));
  }
  return finish(
    selectMemoryReport(
      session,
      {
        ...history,
        olderCursor: older.olderCursor,
        continuation:
          history.continuation &&
          older.continuation &&
          history.continuation.sourceRunIds.includes(older.continuation.runId)
            ? {
                ...history.continuation,
                sourceRunIds: [
                  ...history.continuation.sourceRunIds,
                  ...older.continuation.sourceRunIds,
                ],
              }
            : (history.continuation ?? older.continuation),
        messages: [...(older.messages ?? []), ...(history.messages ?? [])],
      },
      visible,
      false,
    ),
  );
}

function selectMemoryReport(
  session: ScribeSession,
  history: ScribeHistory,
  visible: boolean,
  canReadOlder: boolean,
) {
  const key = setupIdempotencyKey("memory", session.key, "");
  const messages = history.messages ?? [];
  const turnKey = messageRunId;
  const importOwner = memoryImportRunOwner(session, history);
  const isImport = (message: unknown) => {
    const runId = turnKey(message);
    return runId === undefined ? undefined : Boolean(importOwner(runId));
  };
  const lastPrompt = messages[lastSent(messages)];
  const lastRun = session.activeRunIds?.length ? undefined : session.lastRunId;
  const inLastRun = (at?: number) =>
    at !== undefined && session.startedAt !== undefined ? at >= session.startedAt : undefined;
  const isPrompt = (sent: unknown, at?: number) => {
    const tagged = isImport(sent);
    if (tagged !== undefined || sent === undefined) {
      return tagged;
    }
    if (lastRun && sent === lastPrompt && inLastRun(at) !== false) {
      return Boolean(importOwner(lastRun));
    }
    const text = messageText(sent).trim();
    if (
      /^Run the Knowledge scribe "Learn from Memory" once, in this conversation\. [^\n]+\n\n/.test(
        text,
      )
    ) {
      return true;
    }
    return !history.olderCursor && sent === messages.find(isUser) && text === "Import from Memory"
      ? true
      : undefined;
  };
  const reportOwner = (reply: unknown) =>
    turnKey(reply) ??
    (!canReadOlder && lastPrompt === undefined && inLastRun(messageTime(reply)) === true
      ? lastRun
      : undefined);
  let unconfirmed = false;
  const answers = (sent: unknown, reply: unknown) => {
    const owner = reportOwner(reply);
    const belongs =
      (owner ? Boolean(importOwner(owner)) : undefined) ??
      (sent === undefined ? canReadOlder : isPrompt(sent, messageTime(reply)));
    unconfirmed ||= belongs === undefined;
    return belongs === true;
  };
  const latest = messages.findLastIndex((message) => isUser(message) && isPrompt(message));
  let setup = messages[latest];
  let selectedAt = messageTime(setup);
  for (const input of history.pendingInputs?.items ?? []) {
    if (
      input.runId?.startsWith(key) &&
      isUser(input.message) &&
      ["queued", "interrupted", "cancelled"].includes(input.state) &&
      (setup === undefined || (selectedAt !== undefined && input.acceptedAt > selectedAt))
    ) {
      setup = input.message;
      selectedAt = input.acceptedAt;
    }
  }
  const metadata = isRecord(setup) ? setup["__openclaw"] : undefined;
  const retainedSources = isRecord(metadata) ? metadata.knowledgeMemorySources : undefined;
  const memorySources = previousMemorySources(retainedSources);
  const retiredOnly =
    Array.isArray(retainedSources) &&
    retainedSources.length > 0 &&
    retainedSources.every((source) => source === "dreams");
  const answer = {
    memorySources,
    ...(setup !== undefined &&
    !(
      (memorySources.length || retiredOnly) &&
      isRecord(metadata) &&
      metadata.knowledgeMemoryAutomatic === true &&
      !Object.hasOwn(metadata, "knowledgeMemoryInstructionsFromInput")
    )
      ? {
          memoryInstructions: null,
          memoryInput: setup,
        }
      : {}),
    ...parseScribeResult(messages, { answers }),
  };
  const { index, result } = answer;
  if (!result) {
    return {
      ...answer,
      state: memoryImportState(session, history),
      needsOlder: canReadOlder && (visible || !unconfirmed),
    };
  }
  const at = messageTime(messages[index]);
  const stoppedRetry = history.pendingInputs?.items.some(
    (item) =>
      item.state === "cancelled" &&
      (!item.endCause || item.endCause === "user-stop") &&
      item.runId?.startsWith(key) &&
      at !== undefined &&
      item.acceptedAt > at,
  );
  const current = index > latest && !stoppedRetry && !unconfirmed ? result : undefined;
  const inWindow = inLastRun(at);
  const owner = reportOwner(answer.reply);
  const prompt = isPrompt(answer.prompt, at) ? answer.prompt : undefined;
  if (!owner && !prompt) {
    const state = memoryImportState(session, history);
    const matched = memoryImportState(session, history, current, inWindow ?? true);
    const mayHideReport = state.status === "available" && !importOwner(lastRun);
    const needsOlder =
      canReadOlder && (visible || mayHideReport || isOn(matched.status) !== isOn(state.status));
    return { ...answer, result: undefined, state, needsOlder };
  }
  const needsOlder =
    canReadOlder &&
    answer.prompt === undefined &&
    visible &&
    Boolean(session.sessionId) &&
    at !== undefined &&
    verifiesSaves(result);
  const sent = turnKey(prompt);
  const source = owner ?? sent;
  const fromThisTurn = source ? source === lastRun : (inWindow ?? prompt !== undefined);
  const state = memoryImportState(session, history, current, fromThisTurn);
  return {
    ...answer,
    prompt: owner && sent && owner !== sent ? undefined : prompt,
    state,
    needsOlder,
  };
}

const messageTime = (message: unknown) =>
  isRecord(message) && typeof message.timestamp === "number" ? message.timestamp : undefined;

async function findSavedRecords(
  feature: Page["feature"],
  sessionKey: string | undefined,
  sessionId: string | undefined,
  since: number | undefined,
  until: number | undefined,
): Promise<ScribeSnapshot["savedRecords"]> {
  if (!sessionKey || !sessionId || since === undefined || until === undefined || since > until) {
    return undefined;
  }
  const writes = await feature
    .invoke("session_activity", { sessionKey, sessionId, filter: "write", limit: 50 })
    .catch(() => undefined);
  if (!writes) {
    return undefined;
  }
  const inRun = writes.items.filter(({ at }) => {
    const time = Date.parse(at);
    return time >= since && time <= until;
  });
  if (!inRun.length && writes.nextBefore !== null) {
    return undefined;
  }
  return {
    count: new Set(inRun.map((item) => item.id)).size,
    kind: inRun.every((item) => item.kind === "claim") ? "claims" : "records",
    morePossible: writes.nextBefore !== null,
  };
}

export async function loadScribes(
  host: ScribeReader,
  agentId: string,
  target?: Pick<Page, "s" | "feature"> | "count",
  previous?: readonly ScribeSnapshot[],
): Promise<ScribeSnapshot[]> {
  const { jobs } = await findJobs(host, agentId);
  const view = target === "count" ? undefined : target;
  return Promise.all(
    SCRIBES.map(async (scribe) => {
      const keyed = jobs.get(scribeDeclarationKey(scribe.id)) ?? [];
      const unchanged = !keyed.length && previous?.find((row) => row.scribe === scribe && !row.job);
      if (unchanged) {
        return unchanged;
      }
      const { session, job } = await pairScribe(host, agentId, scribe, keyed);
      const detail = view?.s.scribe === scribe.id;
      const needsOutcome = target !== "count" && (!view?.s.scribe || detail);
      const chat =
        session && (!job || needsOutcome) ? await readHistory(host, session, agentId) : undefined;
      const messages = chat?.messages ?? [];
      const feature = needsOutcome ? view?.feature : undefined;
      const imported =
        scribe.id === "memory" && session && !session.archived && !job
          ? await memoryReport(
              host,
              session,
              agentId,
              chat ?? {},
              Boolean(feature),
              target !== "count",
            )
          : undefined;
      const answer = imported ?? parseScribeResult(messages);
      const sentIndex = lastSent(messages);
      let current = answer.index > sentIndex ? answer.result : undefined;
      const settledAt = needsOutcome ? job?.state.lastRunAtMs : undefined;
      const loaded =
        job && (detail || (session && settledAt !== undefined))
          ? await loadRuns(host, job, agentId, detail, session, messages).catch(() => undefined)
          : undefined;
      const { latest, runs } = loaded ?? {};
      const skipped = (latest?.status ?? job?.state.lastRunStatus) === "skipped";
      const duration = job?.state.lastDurationMs;
      const fallback =
        job && !latest && !skipped && settledAt !== undefined && duration !== undefined
          ? parseScribeResult(messages, {
              run: { start: settledAt, end: settledAt + duration, sharedJobId: job.id },
            })
          : undefined;
      const result = job ? (latest?.report ?? fallback?.result) : answer.result;
      const turn = loaded?.latestTurn ?? fallback;
      const dedicated = isCronRunSessionKey(latest?.sessionKey);
      if (settledAt !== undefined) {
        const replyAt = messageTime(answer.reply);
        const manualAt = replyAt ?? messageTime(answer.prompt);
        const outcomeAt =
          turn?.until ??
          (replyAt === undefined && dedicated
            ? settledAt
            : (latest?.ts ?? settledAt + (duration ?? 0)));
        const superseded =
          manualAt === undefined
            ? Boolean(skipped || latest || fallback?.result)
            : manualAt <= outcomeAt;
        current = superseded ? result : answer.result;
      }
      const snapshot: ScribeSnapshot = {
        scribe,
        ...(imported?.state ?? {
          status: deriveStatus({
            latest,
            session,
            job,
            result: current,
            setupSent: sentIndex >= 0,
          }),
        }),
        runs,
        lastRun: latest,
        jobs: keyed,
      };
      Object.assign(snapshot, session && { session }, job && { job }, result && { result });
      if (scribe.id === "memory" && session) {
        snapshot.memorySources = imported?.memorySources ?? [];
        if (imported?.memoryInstructions !== undefined) {
          snapshot.memoryInstructions = imported.memoryInstructions;
        }
      }
      if (feature && verifiesSaves(result)) {
        const bounds = dedicated ? { since: latest?.runAtMs, until: latest?.ts } : turn;
        snapshot.savedRecords = await findSavedRecords(
          feature,
          latest ? latest.sessionKey : session?.key,
          latest ? latest.sessionId : session?.sessionId,
          job ? bounds?.since : messageTime(answer.prompt),
          job ? bounds?.until : messageTime(answer.reply),
        );
      }
      if (job?.payload?.message !== undefined) {
        snapshot.runMessage = checkRunMessage(scribe.id, job.payload.message, job.schedule);
      }
      return snapshot;
    }),
  );
}

async function loadRuns(
  host: ScribeReader,
  job: ScribeJob,
  agentId: string,
  detail: boolean,
  session: ScribeSession | undefined,
  messages: readonly unknown[],
) {
  const result = await host.request<{ entries?: ScribeRun[] }>("cron.runs", {
    agentId,
    scope: "job",
    id: job.id,
    limit: 10,
    sortDir: "desc",
    view: "summary",
  });
  const runs = result?.entries ?? [];
  const at = job.state.lastRunAtMs;
  const latest = at === undefined ? undefined : runs.find((run) => run.runAtMs === at);
  if (latest && !latest.status) {
    latest.status =
      job.state.lastRunStatus ?? ((job.state.consecutiveErrors ?? 0) > 0 ? "error" : undefined);
  }
  let latestTurn: ReturnType<typeof parseScribeResult> | undefined;
  await Promise.all(
    (detail ? runs : latest ? [latest] : []).map(async (run) => {
      if (!expectsReport(run)) {
        return;
      }
      run.report = statusFromText(run.summary ?? "");
      if (!run.sessionKey || run.runAtMs === undefined) {
        return;
      }
      const execution = {
        start: run.runAtMs,
        end: run.ts,
        sharedJobId: isCronRunSessionKey(run.sessionKey) ? undefined : job.id,
      };
      let turn =
        run.sessionKey === session?.key
          ? parseScribeResult(messages, { run: execution })
          : undefined;
      const seen = new Set<string>();
      let cursor: string | undefined;
      while (!turn || turn.index < 0) {
        const page = await host
          .request<{ messages?: unknown[]; nextCursor?: string }>("cron.history", {
            id: job.id,
            runId: run.runId,
            runAtMs: run.runAtMs,
            limit: 100,
            ...(cursor && { cursor }),
          })
          .catch(() => undefined);
        const retained = page?.messages ?? [];
        turn = parseScribeResult(retained, { run: execution });
        cursor = page?.nextCursor;
        if (
          !cursor ||
          seen.has(cursor) ||
          (messageTime(retained[0]) ?? Infinity) < execution.start
        ) {
          break;
        }
        seen.add(cursor);
      }
      run.report = turn.result ?? run.report;
      if (run === latest) {
        latestTurn = turn;
      }
    }),
  );
  return { runs, latest, latestTurn };
}

async function conversationCount(host: ScribeReader, agentId: string, archived: boolean) {
  const result = await host.request<{ totalCount?: number; count?: number; nextOffset?: unknown }>(
    "sessions.list",
    {
      agentId,
      archived,
      limit: 1,
      excludeCron: true,
      excludeSubagents: true,
      excludeSystem: true,
      excludeDock: true,
    },
  );
  if (typeof result?.totalCount === "number") {
    return result.totalCount;
  }
  return result?.count === 0 ? 0 : undefined;
}

async function channelAccount(host: ScribeReader, channel: string) {
  const result = await host
    .request<{
      channelAccounts?: Record<string, unknown[]>;
      channelDefaultAccountId?: Record<string, string>;
    }>("channels.status", { channel })
    .catch(() => undefined);
  if (!result) {
    return undefined;
  }
  const defaultId = result.channelDefaultAccountId?.[channel];
  const account = (result.channelAccounts?.[channel] ?? []).find(
    (row) => isRecord(row) && row.accountId === defaultId,
  );
  if (!isRecord(account)) {
    return { ready: false };
  }
  const tokens: AccountTokens = {};
  for (const [key, status] of [
    ["bot", account.botTokenStatus],
    ["user", account.userTokenStatus],
  ] as const) {
    if (typeof status === "string") {
      tokens[key] = status === "available";
    }
  }
  return {
    ready: account.enabled !== false && account.configured === true && account.running === true,
    tokens,
  };
}

async function pluginReadiness(
  host: ScribeReader,
  plugin: ScribePlugin,
): Promise<{ readiness?: PluginReadiness; tokens?: AccountTokens }> {
  const result = await host
    .request<{
      plugin?: { installed?: boolean; enabled?: boolean };
      mcpAuth?: { state?: string }[];
    }>("plugins.inspect", { pluginId: plugin.id })
    .catch((error: unknown) =>
      isRecord(error) && error.gatewayCode === "INVALID_REQUEST" ? null : undefined,
    );
  if (result === undefined) {
    return {};
  }
  if (!result?.plugin?.installed) {
    return { readiness: "missing" };
  }
  if (!result.plugin.enabled) {
    return { readiness: "disabled" };
  }
  if (!(result.mcpAuth ?? []).every((server) => server.state === "authorized")) {
    return { readiness: "needs-sign-in" };
  }
  if (!plugin.channel) {
    return { readiness: "ready" };
  }
  const account = await channelAccount(host, plugin.channel.id);
  if (!account) {
    return {};
  }
  return {
    readiness: account.ready ? "ready" : "needs-sign-in",
    ...(account.tokens && Object.keys(account.tokens).length && { tokens: account.tokens }),
  };
}

const scribePlugins = () =>
  SCRIBES.flatMap((scribe) => scribe.plugin ?? []).filter(
    (plugin, i, all) => all.findIndex((other) => other.id === plugin.id) === i,
  );

async function detectPlugins(host: ScribeReader) {
  const plugins = scribePlugins();
  const states = await Promise.all(plugins.map((plugin) => pluginReadiness(host, plugin)));
  const readiness: Record<string, PluginReadiness> = {};
  const tokens: Record<string, AccountTokens> = {};
  plugins.forEach((plugin, i) => {
    const state = states[i]!;
    if (state.readiness !== undefined) {
      readiness[plugin.id] = state.readiness;
    }
    if (state.tokens) {
      tokens[plugin.id] = state.tokens;
    }
  });
  return { readiness, tokens };
}

export async function detectSources(host: ScribeReader, agentId: string): Promise<ScribeDetection> {
  const [active, archived, files, plugins] = await Promise.allSettled([
    conversationCount(host, agentId, false),
    conversationCount(host, agentId, true),
    host.request<{ files?: unknown[] }>("agents.files.list", { agentId }),
    detectPlugins(host),
  ]);
  const detection: ScribeDetection = {};
  if (active.status === "fulfilled" && active.value !== undefined) {
    detection.activeConversations = active.value;
  }
  if (archived.status === "fulfilled" && archived.value !== undefined) {
    detection.archivedConversations = archived.value;
  }
  if (files.status === "fulfilled") {
    const memory = (files.value?.files ?? []).find(
      (file) => isRecord(file) && file.name === "MEMORY.md",
    );
    if (isRecord(memory)) {
      detection.memoryFile =
        memory.missing === true
          ? null
          : typeof memory.size === "number"
            ? { size: memory.size }
            : {};
    }
  }
  if (plugins.status === "fulfilled") {
    const { readiness, tokens } = plugins.value;
    if (Object.keys(readiness).length) {
      detection.plugins = readiness;
    }
    if (Object.keys(tokens).length) {
      detection.tokens = tokens;
    }
  }
  return detection;
}
