import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { t } from "./i18n/index.js";
import type { Page } from "./page-context.js";
import {
  checkRunMessage,
  defaultOptions,
  rescheduledRunMessage,
  runPrompt,
  SCRIBE_SESSION_TARGET,
  scribeAutomationName,
  scribeById,
  setupPrompt,
  scribeDeclarationKey,
  scribeLabel,
  scribeSetup,
  setupIdempotencyKey,
  type ScribeSetup,
} from "./scribes-catalog.js";
import {
  hasScribeSetup,
  jobConversationKey,
  memoryReport,
  statusFromText,
  type ScribeJob,
  type ScribeSnapshot,
} from "./scribes-state.js";
import { storeOf } from "./store-entries.js";

type ScribeHost = Pick<ControlUiHost, "request" | "sessions">;

export class ScribeActionError extends Error {}

class MissingScribeTools extends ScribeActionError {}

class MemoryImportError extends ScribeActionError {
  override name = "MemoryImportError";
}

async function conversation(host: ScribeHost, snapshot: ScribeSnapshot, agentId: string) {
  const existing = snapshot.session;
  if (existing) {
    if (existing.archived) {
      await host.request("sessions.patch", {
        key: existing.key,
        agentId,
        archived: false,
        ...(existing.sessionId ? { expectedSessionId: existing.sessionId } : {}),
      });
    }
    return existing.key;
  }
  const key = await host.sessions.create({
    agentId,
    displayName: scribeLabel(snapshot.scribe),
    surface: "plugin-dock",
  });
  if (!key) {
    throw new ScribeActionError(t("knowledge.scribes.sessionNotCreated"));
  }
  snapshot.session = { key, displayName: scribeLabel(snapshot.scribe) };
  return key;
}

const isTurnCreated = (job: ScribeJob) => job.scheduledToolPolicy?.mode === "account";

export const needsUpgrade = (snapshot: ScribeSnapshot) =>
  snapshot.status !== "missing" && replacesTurnCreated(snapshot);

export const replacesTurnCreated = (snapshot: ScribeSnapshot) => snapshot.jobs.some(isTurnCreated);

type Declaration = {
  schedule: ScribeJob["schedule"];
  runMessage: string;
  saved?: ReturnType<typeof savedOptions>;
  enabled?: boolean;
};

async function declareScribe(
  host: ScribeHost,
  snapshot: ScribeSnapshot,
  agentId: string,
  declaration: Declaration,
): Promise<ScribeJob | undefined> {
  const { scribe } = snapshot;
  const sessionKey = await conversation(host, snapshot, agentId);
  const keep = snapshot.jobs.find(
    (job) => !isTurnCreated(job) && jobConversationKey(job) === sessionKey,
  );
  const replaced = snapshot.jobs.filter((job) => job !== keep);
  for (const job of replaced) {
    await turnOffScribe(host, job);
  }
  const enabled = declaration.enabled ?? keep?.enabled ?? !replaced.some((job) => !job.enabled);
  const definition = {
    name: scribeAutomationName(scribe),
    sessionKey,
    sessionTarget: SCRIBE_SESSION_TARGET,
    enabled,
    schedule: declaration.schedule,
  };
  const result = keep
    ? await host.request("cron.update", {
        id: keep.id,
        patch: { ...definition, payload: { kind: "agentTurn", message: declaration.runMessage } },
        ...(keep.configRevision ? { expectedConfigRevision: keep.configRevision } : {}),
      })
    : await host.request("cron.add", {
        delivery: { mode: "none" },
        failureAlert: { after: 2 },
        ...declaration.saved?.job,
        ...definition,
        agentId,
        declarationKey: scribeDeclarationKey(scribe.id),
        payload: {
          toolsAllow: ["*"],
          ...declaration.saved?.payload,
          kind: "agentTurn",
          message: declaration.runMessage,
        },
      });
  const job = isRecord(result) && isRecord(result.job) ? result.job : result;
  // SAFETY: both answer with the written job.
  return isRecord(job) && typeof job.id === "string" ? (job as ScribeJob) : undefined;
}

export async function scheduleDefaultConsolidation(host: ControlUiHost, base: Page["base"]) {
  if (!host.connection.canAdmin) {
    return;
  }
  const id = "claim-consolidation";
  const scribe = scribeById(id)!;
  const snapshot = await base.invoke("stores_snapshot", { includeRecordCounts: false });
  const agent = snapshot.defaultAgent;
  if (!agent) {
    return;
  }
  const store = storeOf(snapshot, agent);
  if (!store || (await hasScribeSetup(host, agent, scribe, store.members))) {
    return;
  }
  const status = await base.invoke("status", {});
  if (!status.writesEnabled || status.agent !== agent) {
    return;
  }
  const { missing } = await base.invoke("scribe_preflight", { agent, scribe: id });
  if (missing.length) {
    return;
  }
  const displayName = scribeLabel(scribe);
  const { key } = await host.request<{ key: string }>("sessions.create", {
    agentId: agent,
    displayName,
    surface: "plugin-dock",
    idempotencyKey: `${scribeDeclarationKey(id)}:default:${agent}`,
  });
  const options = defaultOptions(id);
  const setup = scribeSetup(id, "ongoing", options);
  await declareScribe(
    host,
    { scribe, status: "available", jobs: [], session: { key, displayName } },
    agent,
    {
      schedule: { kind: "cron", expr: options.schedule, tz: setup.timezone },
      runMessage: runPrompt(setup),
      saved: { job: {}, payload: { toolsAllow: ["skills_read", "knowledge_*"] } },
    },
  );
}

function isFailedInputCompletion(value: unknown) {
  return value === "failure" || value === "timeout" || value === "cancellation";
}

type MemoryImportIntent = {
  id: string;
  agents: string[];
  rollback?: string;
  sessions?: Record<string, string>;
};

export async function importAgentMemories(host: ControlUiHost, base: Page["base"]) {
  const { intent } = await host.request<{ intent?: MemoryImportIntent | null }>(
    "memory.knowledgeImport.state",
    { operation: "read" },
  );
  if (intent === null) {
    return;
  }
  if (!intent || intent.rollback) {
    throw new ScribeActionError(t("knowledge.scribes.actionFailed"));
  }
  const { agents } = await base.invoke("stores_snapshot", { includeRecordCounts: false });
  const failure = (id: string, reason: "importStore" | "importTools" | "importIncomplete") => {
    const row = host.agents.rows.find((entry) => entry.id === id);
    const agent = [row?.identity?.name, row?.name, agents.find((entry) => entry.id === id)?.name]
      .map((name) => name?.trim())
      .find((name) => name && name !== id);
    return new MemoryImportError(
      t(`knowledge.scribes.${reason}${agent ? "" : "Unnamed"}`, { agent: agent ?? "" }),
    );
  };
  const unsupported = intent.agents.find((id) => !agents.find((agent) => agent.id === id)?.binding);
  if (unsupported) {
    throw failure(unsupported, "importStore");
  }
  if (!agents.length) {
    throw new ScribeActionError(t("knowledge.scribes.actionFailed"));
  }
  const scribe = scribeById("memory")!;
  const setup = scribeSetup("memory", "once", defaultOptions("memory"));
  const text = setupPrompt(setup);
  for (const id of intent.agents) {
    const incomplete = () => failure(id, "importIncomplete");
    try {
      const key = `agent:${id}:dashboard:knowledge-memory-switch-${intent.id}`;
      let sessionId =
        intent.sessions && Object.hasOwn(intent.sessions, id) ? intent.sessions[id] : undefined;
      if (sessionId !== undefined && (typeof sessionId !== "string" || !sessionId)) {
        throw new ScribeActionError(t("knowledge.scribes.actionFailed"));
      }
      if (!sessionId) {
        const created = await host.request<{ key: string; sessionId: string }>("sessions.create", {
          key,
          agentId: id,
          displayName: scribeLabel(scribe),
          surface: "plugin-dock",
          idempotencyKey: `knowledge:memory-switch:${intent.id}:${id}`,
        });
        const bound = await host.request<{ intent?: MemoryImportIntent | null }>(
          "memory.knowledgeImport.state",
          { operation: "session", id: intent.id, agentId: id, sessionId: created.sessionId },
        );
        if (
          bound.intent?.id !== intent.id ||
          bound.intent.rollback ||
          !bound.intent.sessions ||
          !Object.hasOwn(bound.intent.sessions, id) ||
          bound.intent.sessions[id] !== created.sessionId
        ) {
          throw new ScribeActionError(t("knowledge.scribes.actionFailed"));
        }
        sessionId = created.sessionId;
      }
      const session = { key, sessionId };
      const snapshot: ScribeSnapshot = { scribe, jobs: [], status: "available", session };
      const runId = setupIdempotencyKey("memory", session.key, intent.id);
      const receiptHistory = await host.request<{
        sessionId?: string;
        inputReceipts: { runId: string; cancelled?: boolean }[];
      }>("chat.history", { sessionKey: session.key, agentId: id, limit: 1, inputRunIds: [runId] });
      if (!Array.isArray(receiptHistory.inputReceipts)) {
        throw new ScribeActionError(t("knowledge.scribes.actionFailed"));
      }
      if (receiptHistory.sessionId !== session.sessionId) {
        throw incomplete();
      }
      const accepted = receiptHistory.inputReceipts.find((receipt) => receipt.runId === runId);
      if (accepted?.cancelled) {
        throw incomplete();
      }
      if (!accepted) {
        await startScribe(host, base, snapshot, id, setup, text, intent.id);
      }
      while (true) {
        const result = await host.request<{
          status: string;
          endedAt?: number;
          pendingError?: boolean;
          terminalReply?: { text?: string };
        }>("agent.wait", { runId, timeoutMs: 15000 });
        if (result.status === "pending" || result.pendingError) {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 1000);
          });
          continue;
        }
        const replayed = result.status === "timeout" && result.endedAt === undefined;
        if (replayed) {
          const replay = await sendScribeOnce(
            host,
            snapshot,
            session.key,
            id,
            setup,
            text,
            intent.id,
          );
          if (replay.status !== "ok") {
            continue;
          }
          if (isFailedInputCompletion(replay.inputCompletion)) {
            throw incomplete();
          }
          if (replay.inputCompletion !== "success") {
            continue;
          }
        } else if (result.status !== "ok") {
          throw incomplete();
        }
        let report = statusFromText(result.terminalReply?.text ?? "");
        if (replayed || !result.terminalReply) {
          const history = await host.request<
            Parameters<typeof memoryReport>[3] & {
              sessionInfo?: ScribeSnapshot["session"] & { hasActiveRun?: boolean };
            }
          >("chat.history", { sessionKey: session.key, agentId: id, limit: 100 });
          const current = history.sessionInfo;
          if (
            replayed &&
            (!current ||
              current.sessionId !== session.sessionId ||
              current.hasActiveRun !== false ||
              history.inFlightRun)
          ) {
            continue;
          }
          report = (await memoryReport(host, session, id, history, true, runId)).result;
          if (!report && (!Array.isArray(history.messages) || history.olderCursor)) {
            throw new ScribeActionError(t("knowledge.scribes.actionFailed"));
          }
        }
        if (report?.state !== "done") {
          throw incomplete();
        }
        break;
      }
    } catch (error) {
      if (error instanceof MissingScribeTools) {
        throw failure(id, "importTools");
      }
      if (
        isRecord(error) &&
        (error.gatewayCode === "INVALID_REQUEST" ||
          error.gatewayCode === "FORBIDDEN" ||
          (isRecord(error.details) &&
            (error.details.reason === "chat-input-failed" ||
              isFailedInputCompletion(error.details.inputCompletion))))
      ) {
        throw incomplete();
      }
      throw error;
    }
  }
}

function sendScribeOnce(
  host: ScribeHost,
  snapshot: ScribeSnapshot,
  sessionKey: string,
  agentId: string,
  setup: ScribeSetup,
  text: string,
  attempt: string,
) {
  const scope =
    setup.scribe === "memory" && "sources" in setup.options
      ? { kind: "memory", sources: setup.options.sources }
      : setup.scribe;
  return host.request<{
    runId: string;
    status?: string;
    inputCompletion?: "success" | "failure" | "timeout" | "cancellation";
  }>("chat.send", {
    sessionKey,
    agentId,
    ...(setup.scribe === "memory" && snapshot.session?.sessionId
      ? { expectedSessionId: snapshot.session.sessionId }
      : {}),
    message: text,
    ...(setup.scribe === "conversations" || setup.scribe === "memory"
      ? { toolBindings: { knowledge_scribe: scope } }
      : {}),
    idempotencyKey: setupIdempotencyKey(snapshot.scribe.id, sessionKey, attempt),
  });
}

export async function startScribe(
  host: ScribeHost,
  base: Page["base"],
  snapshot: ScribeSnapshot,
  agentId: string,
  setup: ScribeSetup,
  text: string,
  attempt: string,
) {
  if (snapshot.scribe.requiredTools) {
    const { missing } = await base.invoke("scribe_preflight", {
      agent: agentId,
      scribe: snapshot.scribe.id,
    });
    if (missing.length) {
      throw new MissingScribeTools(
        t("knowledge.scribes.missingTools", { tools: missing.join(", ") }),
      );
    }
  }
  if (setup.mode === "once") {
    const sessionKey = await conversation(host, snapshot, agentId);
    return sendScribeOnce(host, snapshot, sessionKey, agentId, setup, text, attempt);
  }
  const expr = "schedule" in setup.options ? setup.options.schedule : undefined;
  if (!expr) {
    throw new ScribeActionError(t("knowledge.scribes.scheduleRequired"));
  }
  const job = await declareScribe(host, snapshot, agentId, {
    schedule: { kind: "cron", expr, tz: setup.timezone },
    runMessage: text,
  });
  if (job?.enabled) {
    try {
      await runScribeNow(host, job);
    } catch {
      throw new ScribeActionError(t("knowledge.scribeDialog.firstRunFailed"));
    }
  }
  return undefined;
}

function keptRunMessage(snapshot: ScribeSnapshot, job: ScribeJob) {
  const message = job.payload?.message;
  if (message === undefined) {
    const { scribe } = snapshot;
    return runPrompt(scribeSetup(scribe.id, "ongoing", defaultOptions(scribe.id), job.schedule.tz));
  }
  const check = checkRunMessage(snapshot.scribe.id, message, job.schedule);
  return check.state === "outdated" ? check.current : message;
}

export async function repairScribe(
  host: ScribeHost,
  snapshot: ScribeSnapshot,
  job: ScribeJob,
  agentId: string,
) {
  if (snapshot.status === "missing" && snapshot.session?.archived && !isTurnCreated(job)) {
    await conversation(host, snapshot, agentId);
    if (!job.enabled) {
      await setScribePaused(host, job, false);
    }
    return;
  }
  await declareScribe(host, snapshot, agentId, {
    schedule: job.schedule,
    runMessage: keptRunMessage(snapshot, job),
    saved: savedOptions(job),
    enabled: true,
  });
}

const DECLARED_PAYLOAD = new Set(["kind", "message", "toolsAllowIsDefault"]);

function savedOptions(job: ScribeJob) {
  const payload: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(job.payload ?? {})) {
    const generatedTools = field === "toolsAllow" && job.payload?.toolsAllowIsDefault === true;
    if (!DECLARED_PAYLOAD.has(field) && !generatedTools && value !== undefined) {
      payload[field] = value;
    }
  }
  const saved: Record<string, unknown> = {};
  for (const field of [
    "activeHours",
    "pacing",
    "idleOnly",
    "trigger",
    "delivery",
    "failureAlert",
  ] as const) {
    if (job[field] !== undefined) {
      saved[field] = job[field];
    }
  }
  return { payload, job: saved };
}

const RUN_REFUSALS = new Set(["stopped", "disabled", "ownerless", "invalid-spec"]);

export async function runScribeNow(host: ScribeHost, job: ScribeJob) {
  const answer = await host.request("cron.run", { id: job.id, mode: "force" });
  if (
    isRecord(answer) &&
    (answer.enqueued === true || answer.ran === true || answer.reason === "already-running")
  ) {
    return;
  }
  const reason = isRecord(answer) && typeof answer.reason === "string" ? answer.reason : "";
  throw new ScribeActionError(
    t(
      RUN_REFUSALS.has(reason)
        ? `knowledge.scribes.refusals.${reason}`
        : "knowledge.scribes.refusals.other",
    ),
  );
}

export const setScribePaused = (host: ScribeHost, job: ScribeJob, paused: boolean) =>
  host.request("cron.update", {
    id: job.id,
    patch: { enabled: !paused },
    ...(job.configRevision ? { expectedConfigRevision: job.configRevision } : {}),
  });

export function needsUpdate(snapshot: ScribeSnapshot) {
  const { job, runMessage } = snapshot;
  if (!job || !snapshot.session || snapshot.status === "missing" || job.state.runningAtMs) {
    return false;
  }
  if (!snapshot.jobs.every((entry) => entry.payload?.kind === "agentTurn")) {
    return false;
  }
  if (snapshot.jobs.some(isTurnCreated)) {
    return false;
  }
  return (
    snapshot.jobs.length > 1 ||
    (Boolean(job.sessionKey) && job.sessionTarget === `session:${job.sessionKey}`) ||
    runMessage?.state === "outdated"
  );
}

export async function updateScribe(
  host: ScribeHost,
  snapshot: ScribeSnapshot,
  job: ScribeJob,
  agentId: string,
  change: { runMessage?: string; schedule?: ScribeJob["schedule"] } = {},
) {
  const { schedule } = change;
  const saved = job.payload?.message;
  const runMessage =
    change.runMessage ??
    (schedule && saved
      ? rescheduledRunMessage(snapshot.scribe.id, saved, job.schedule, schedule)
      : keptRunMessage(snapshot, job));
  await declareScribe(host, snapshot, agentId, {
    schedule: schedule ?? job.schedule,
    runMessage,
    saved: savedOptions(job),
  });
}

export const turnOffScribe = (host: ScribeHost, job: ScribeJob) =>
  host.request("cron.remove", {
    id: job.id,
    ...(job.configRevision ? { expectedConfigRevision: job.configRevision } : {}),
  });
