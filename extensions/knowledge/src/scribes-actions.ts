import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { t } from "./i18n/index.js";
import { agentDisplayName } from "./knowledge-presentation.js";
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
  type MemorySource,
} from "./scribes-catalog.js";
import {
  hasScribeSetup,
  jobConversationKey,
  readMemorySwitchRun,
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

export async function importAgentMemories(host: ControlUiHost, base: Page["base"]) {
  type ImportIntent = {
    id: string;
    agents: string[];
    completed: string[];
    failure?: string;
    plan?: { text: string; displayName: string; sources: MemorySource[] };
  };
  const state = (params: Record<string, unknown>) =>
    host.request<{ intent: ImportIntent | null }>("memory.knowledgeImport.state", params);
  let { intent } = await state({ operation: "read" });
  if (!intent) {
    throw new ScribeActionError(t("knowledge.scribes.actionFailed"));
  }
  if (intent.failure) {
    throw new MemoryImportError(intent.failure);
  }
  const { agents } = await base.invoke("stores_snapshot", { includeRecordCounts: false });
  const displayName = (id: string) => agentDisplayName(id, host.agents.rows) ?? id;
  const unsupported = intent.agents.find((id) => !agents.find((agent) => agent.id === id)?.binding);
  if (unsupported) {
    throw new MemoryImportError(
      t("knowledge.scribes.importStore", { agent: displayName(unsupported) }),
    );
  }
  const scribe = scribeById("memory")!;
  const setup = scribeSetup("memory", "once", defaultOptions("memory"));
  ({ intent } = await state({
    operation: "plan",
    id: intent.id,
    text: setupPrompt(setup),
    displayName: scribeLabel(scribe),
    sources: defaultOptions("memory").sources,
  }));
  if (!intent?.plan) {
    throw new ScribeActionError(t("knowledge.scribes.actionFailed"));
  }
  for (const id of intent.agents) {
    if (intent.completed.includes(id)) {
      continue;
    }
    const incomplete = () =>
      new MemoryImportError(t("knowledge.scribes.importIncomplete", { agent: displayName(id) }));
    try {
      const session = await host.request<{ key: string; sessionId: string }>("sessions.create", {
        agentId: id,
        displayName: intent.plan.displayName,
        surface: "plugin-dock",
        idempotencyKey: `knowledge:memory-switch:${intent.id}:${id}`,
      });
      const runId = setupIdempotencyKey("memory", session.key, intent.id);
      const previous = await readMemorySwitchRun(host, id, session.key, session.sessionId, runId);
      if (["stopped", "failing", "attention"].includes(previous.status) && previous.accepted) {
        throw incomplete();
      }
      if (previous.status !== "done") {
        if (!previous.accepted) {
          await startScribe(
            host,
            base,
            { scribe, jobs: [], status: "available", session },
            id,
            scribeSetup("memory", "once", { sources: intent.plan.sources }),
            intent.plan.text,
            intent.id,
          );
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
          if (result.status === "timeout" && result.endedAt === undefined) {
            continue;
          }
          if (result.status !== "ok") {
            throw incomplete();
          }
          if (statusFromText(result.terminalReply?.text ?? "")?.state !== "done") {
            const recovered = await readMemorySwitchRun(
              host,
              id,
              session.key,
              session.sessionId,
              runId,
            );
            if (recovered.status !== "done") {
              throw incomplete();
            }
          }
          break;
        }
      }
      await state({ operation: "advance", id: intent.id, agentId: id });
    } catch (error) {
      if (error instanceof MissingScribeTools) {
        throw new MemoryImportError(t("knowledge.scribes.importTools", { agent: displayName(id) }));
      }
      if (
        isRecord(error) &&
        (error.gatewayCode === "INVALID_REQUEST" || error.gatewayCode === "FORBIDDEN")
      ) {
        throw incomplete();
      }
      throw error;
    }
  }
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
    const scope =
      setup.scribe === "memory" && "sources" in setup.options
        ? { kind: "memory", sources: setup.options.sources }
        : setup.scribe;
    return host.request<{ runId: string }>("chat.send", {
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
