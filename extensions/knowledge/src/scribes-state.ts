/** Gateway reads that find each scribe's conversation and automation, and the state derived from them. */
import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { isCronRunSessionKey } from "openclaw/plugin-sdk/session-key-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { Page } from "./page-context.js";
import {
  checkRunMessage,
  SCRIBE_SESSION_TARGET,
  SCRIBES,
  scribeDeclarationKey,
  scribeLabel,
  type RunMessageCheck,
  type ScribeDefinition,
  type ScribePlugin,
} from "./scribes-catalog.js";

export type ScribeStatus =
  | "available"
  | "starting"
  | "on"
  | "attention"
  | "paused"
  | "failing"
  | "done"
  | "missing";

/** The session row fields the Scribes view reads. */
type ScribeSession = {
  key: string;
  sessionId?: string;
  displayName?: string;
  agentId?: string;
  archived?: boolean;
  createdAt?: number;
  model?: string;
  status?: string;
};

/** The cron job fields the Scribes view reads and patches. */
export type ScribeJob = {
  id: string;
  declarationKey?: string;
  agentId?: string;
  enabled: boolean;
  configRevision?: string;
  sessionTarget?: string;
  /** The conversation that created the automation; a `current` job runs as its child. */
  sessionKey?: string;
  schedule: { kind: string; expr?: string; tz?: string; everyMs?: number; at?: string };
  failureAlert?: false | { after?: number };
  /**
   * Whose authority its runs use: `trusted` for an automation an administrator wrote, `account`
   * for one an agent turn created, which can't read channels on a schedule.
   */
  scheduledToolPolicy?: { mode?: string };
  /** The run message is the prompt each scheduled run receives; other fields are run options. */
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

/** One cron run history entry, as cron.runs returns it. */
export type ScribeRun = {
  report?: ScribeResult;
  ts: number;
  runAtMs?: number;
  status?: "ok" | "error" | "skipped";
  completionStatus?: "succeeded" | "failed" | "unknown";
  summary?: string;
  error?: string;
  durationMs?: number;
  model?: string;
  usage?: { total_tokens?: number };
  /** The run's id; `cron.history` reads its transcript by it, after its session is cleaned up. */
  runId?: string;
  /** The session the run executed in; a `current` job runs each time in a new one. */
  sessionKey?: string;
  sessionId?: string;
};

/** The `Scribe status: <state> — <sentence>` line every scribe turn ends with. */
type ScribeResult = {
  state: "on" | "done" | "failed" | "needs-attention";
  summary: string;
};

/** Everything the list and detail show for one scribe. */
export type ScribeSnapshot = {
  scribe: ScribeDefinition;
  status: ScribeStatus;
  runs?: ScribeRun[];
  lastRun?: ScribeRun;
  session?: ScribeSession;
  /** The automation shown: the one in the scribe's conversation, or another when none is. */
  job?: ScribeJob;
  /** Every automation of this agent with the scribe's declaration key, `job` included. */
  jobs: ScribeJob[];
  /** The last run's status line: a scheduled or Run now run, or a once run's answer. */
  result?: ScribeResult;
  savedRecords?: { count: number; kind: "claims" | "records"; morePossible: boolean };
  /** How the automation's run message compares with the one Knowledge generates now. */
  runMessage?: RunMessageCheck;
};

/**
 * Whether a plugin a scribe needs can be used: not installed, turned off, installed but not
 * signed in to its service (for a channel plugin: no configured, running default account), or
 * ready.
 */
export type PluginReadiness = "missing" | "disabled" | "needs-sign-in" | "ready";

/** Readiness of the plugin `scribe` needs; undefined when it needs none or it was not read. */
export const neededPluginState = (
  scribe: ScribeDefinition,
  detection: ScribeDetection,
): PluginReadiness | undefined => scribe.plugin && detection.plugins?.[scribe.plugin.id];

/** Cheap facts for the Available rows. Absent fields could not be read. */
export type ScribeDetection = {
  activeConversations?: number;
  archivedConversations?: number;
  /** MEMORY.md in the agent workspace: null when it does not exist. */
  memoryFile?: { size?: number } | null;
  /** Readiness of the plugins scribes need, by plugin id. */
  plugins?: Record<string, PluginReadiness>;
  /**
   * Which tokens a channel plugin's default account has usable, by plugin id. A field the
   * account did not report is absent, and so is a plugin that could not be read.
   */
  tokens?: Record<string, AccountTokens>;
};

/** Whether a channel account has a usable bot token and user token. */
type AccountTokens = { bot?: boolean; user?: boolean };

/** The Gateway access scribe reads need: the page host's authenticated request. */
type ScribeReader = Pick<ControlUiHost, "request">;

/** Plain text of one transcript message: string content or its text parts. */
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

// One status line: optional Markdown emphasis, the state, then an optional dash and sentence.
const STATUS_LINE =
  /^scribe status\s*:\s*(on|done|failed|needs[ -]attention)\b\s*(?:[—–:-]+\s*)?(.*)$/i;

/**
 * Read the last status on its own line or after a sentence, keeping the full summary.
 * Strip Markdown at the edges so names like `America/Los_Angeles` survive.
 */
function statusFromText(text: string): ScribeResult | undefined {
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
  run?: { start: number; end: number; sharedJobId?: string },
) {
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
      return { result, index };
    }
    if (result && (run || !source)) {
      const sent = messages[lastSent(messages.slice(0, index))];
      return { result, index, since: messageTime(sent), until };
    }
  }
  return { result: undefined, index: -1 };
}

// Position of the newest message sent to the scribe: a start, an earlier setup or a run.
const lastSent = (messages: readonly unknown[]) =>
  messages.findLastIndex((message) => isRecord(message) && message.role === "user");

export const schedulerFailed = (run: ScribeRun) =>
  run.status === "error" || run.completionStatus === "failed";

export const runFailed = (run: ScribeRun) => schedulerFailed(run) || run.report?.state === "failed";

/** Session run states that mean its last turn stopped before it could answer. */
const ENDED_WITHOUT_RESULT = new Set(["failed", "interrupted", "killed", "timeout"]);

/**
 * Derive one scribe's state.
 * - No live conversation: Available, or Missing when its automation still exists.
 * - With an automation: Paused, Failing or On from the scheduler state.
 * - Without one: Done / Failing from the last result line, Available when an ongoing scribe was
 *   turned off or the setup never reached the conversation, Starting until the conversation
 *   answers its setup, and Failing when that turn stopped without an answer.
 */
function deriveStatus(input: {
  latest?: ScribeRun;
  session?: ScribeSession;
  job?: ScribeJob;
  result?: ScribeResult;
  /** The conversation received a message: the page's start prompt at least. */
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
    // A current failed answer (a run, or an earlier setup turn) outranks a healthy-looking job.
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
    // No message: the start never reached the conversation (its send failed), so it can be
    // started again there. A start turn that ended without a status line needs a new start.
    if (!setupSent) {
      return "available";
    }
    return session.status && ENDED_WITHOUT_RESULT.has(session.status) ? "failing" : "starting";
  }
  // A one-time run that needs attention is started again, like a failed one.
  return result.state === "done" ? "done" : result.state === "on" ? "available" : "failing";
}

/** Sessions shown as this scribe's conversation (by display name), archived ones included. */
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

/**
 * The conversation a scribe automation belongs to: the session a `session:<key>` job runs in, or
 * the conversation a `current` job runs as a child of.
 */
export function jobConversationKey(job: ScribeJob) {
  if (job.sessionTarget?.startsWith(SESSION_TARGET)) {
    return job.sessionTarget.slice(SESSION_TARGET.length);
  }
  return job.sessionTarget === SCRIBE_SESSION_TARGET ? job.sessionKey : undefined;
}

/** The sessions the scribe's automations target, by exact key; deleted ones are left out. */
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

/**
 * Pair a scribe with its conversation and automation.
 * - With automations: the conversation is the one a job targets, read by its session key, so a
 *   renamed conversation stays paired. None left means it was deleted; the job stays (Missing).
 * - Without: no key is recorded, so the conversation is the newest unarchived session with the
 *   scribe's title, or an archived one.
 */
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

/** All of this agent's scribe automations, grouped by declarationKey. */
async function findJobs(host: ScribeReader, agentId: string) {
  const jobs = new Map<string, ScribeJob[]>();
  // A bounded walk: scribe jobs are a handful among the agent's automations.
  for (let offset: number | null = 0, page = 0; offset !== null && page < 10; page++) {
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
  return jobs;
}

/** Recent messages of a scribe conversation; empty when the transcript can't be read. */
async function readMessages(host: ScribeReader, session: ScribeSession, agentId: string) {
  const history = await host
    .request<{ messages?: unknown[] }>("chat.history", {
      sessionKey: session.key,
      agentId,
      limit: 100,
    })
    .catch(() => undefined);
  return history?.messages ?? [];
}

// When a message was written, when the transcript records it.
const messageTime = (message: unknown) =>
  isRecord(message) && typeof message.timestamp === "number" ? message.timestamp : undefined;

const reportsCompletion = (result?: ScribeResult) =>
  result?.state === "done" || result?.state === "on";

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
  // Only currently visible, published record writes are returned. A bounded page may omit
  // a write recovered later, so it proves a lower bound, never an exact zero when truncated.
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

/** Load every scribe's conversation, automation and last status line for one agent. */
export async function loadScribes(
  host: ScribeReader,
  agentId: string,
  feature?: Page["feature"],
  detailId?: string,
): Promise<ScribeSnapshot[]> {
  const jobs = await findJobs(host, agentId);
  return Promise.all(
    SCRIBES.map(async (scribe) => {
      const keyed = jobs.get(scribeDeclarationKey(scribe.id)) ?? [];
      const { session, job } = await pairScribe(host, agentId, scribe, keyed);
      const messages = session ? await readMessages(host, session, agentId) : [];
      const answer = parseScribeResult(messages);
      const sentIndex = lastSent(messages);
      // A status line older than the latest message sent answers an earlier turn.
      let current = answer.index > sentIndex ? answer.result : undefined;
      const detail = scribe.id === detailId;
      const settledAt = job?.state.lastRunAtMs;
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
              start: settledAt,
              end: settledAt + duration,
              sharedJobId: job.id,
            })
          : undefined;
      const reply = job ? fallback : answer;
      const result = latest?.report ?? reply?.result;
      if (settledAt !== undefined && (skipped || latest || fallback?.result)) {
        const sentAt = messageTime(messages[sentIndex]);
        if (sentAt === undefined || sentAt <= settledAt) {
          current = result;
        }
      }
      const snapshot: ScribeSnapshot = {
        scribe,
        status: deriveStatus({ latest, session, job, result: current, setupSent: sentIndex >= 0 }),
        runs,
        lastRun: latest,
        jobs: keyed,
      };
      Object.assign(snapshot, session && { session }, job && { job }, result && { result });
      if (feature && reportsCompletion(result)) {
        const bounds = latest ? loaded?.bounds : reply;
        snapshot.savedRecords = await findSavedRecords(
          feature,
          latest ? latest.sessionKey : session?.key,
          latest ? latest.sessionId : session?.sessionId,
          bounds?.since,
          bounds?.until,
        );
      }
      if (job?.payload?.message !== undefined) {
        snapshot.runMessage = checkRunMessage(scribe.id, job.payload.message, job.schedule);
      }
      return snapshot;
    }),
  );
}

/** Recent runs of a scribe's automation, newest first. */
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
  let bounds: { since?: number; until?: number } | undefined;
  await Promise.all(
    (detail ? runs : latest ? [latest] : []).map(async (run) => {
      if (run.status === "skipped") {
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
      if (run === latest && !execution.sharedJobId) {
        bounds = { since: execution.start, until: execution.end };
      }
      const needsTurn = run === latest && execution.sharedJobId && Boolean(run.sessionId);
      if (run.report && (!needsTurn || !reportsCompletion(run.report))) {
        return;
      }
      let turn =
        run.sessionKey === session?.key ? parseScribeResult(messages, execution) : undefined;
      if (!turn || turn.index < 0) {
        const history = await host
          .request<{ messages?: unknown[] }>("cron.history", {
            id: job.id,
            runId: run.runId,
            runAtMs: run.runAtMs,
            limit: 20,
          })
          .catch(() => undefined);
        turn = parseScribeResult(history?.messages ?? [], execution);
      }
      run.report ??= turn.result;
      if (needsTurn) {
        bounds = turn;
      }
    }),
  );
  return { runs, latest, bounds };
}

// Total rows of one sessions.list query; undefined when the Gateway did not count them.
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

/**
 * The default account of a channel from channels.status: ready when it is configured, enabled and
 * running, and which of its bot and user tokens are usable (a token the account does not report
 * is left out).
 * Undefined when channels.status can't be read.
 */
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

/**
 * Readiness of one plugin from plugins.inspect, and for a channel plugin from its default
 * account in channels.status, with which tokens that account has. A plugin the Gateway
 * does not know is rejected as an invalid request; any other failure is left unknown (undefined).
 */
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
  // Every MCP server the plugin declares must be signed in; one without sign-in has no entries.
  if (!(result.mcpAuth ?? []).every((server) => server.state === "authorized")) {
    return { readiness: "needs-sign-in" };
  }
  if (!plugin.channel) {
    return { readiness: "ready" };
  }
  // A channel plugin reads through its account: installed and on is not enough.
  const account = await channelAccount(host, plugin.channel.id);
  if (!account) {
    return {};
  }
  return {
    readiness: account.ready ? "ready" : "needs-sign-in",
    ...(account.tokens && Object.keys(account.tokens).length && { tokens: account.tokens }),
  };
}

// The plugins scribes need, once each.
const scribePlugins = () =>
  SCRIBES.flatMap((scribe) => scribe.plugin ?? []).filter(
    (plugin, i, all) => all.findIndex((other) => other.id === plugin.id) === i,
  );

// Readiness and account tokens by plugin id, leaving out what could not be read.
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

/** Facts the Available rows can show honestly. Failed reads leave their fields out. */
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
