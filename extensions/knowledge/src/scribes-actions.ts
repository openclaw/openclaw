import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { t } from "./i18n/index.js";
import type { Page } from "./page-context.js";
import { readConnectionTools } from "./scribe-suggestions.js";
import {
  DRAFTED_TOOLS,
  checkRunMessage,
  defaultOptions,
  rescheduledRunMessage,
  runPrompt,
  SCRIBE_SESSION_TARGET,
  scribeAutomationName,
  suppliedDescription,
  scribeDeclarationKey,
  scribeLabel,
  ongoingSetup,
  setupIdempotencyKey,
  type ScribeSetup,
} from "./scribes-catalog.js";
import { jobConversationKey, type ScribeJob, type ScribeSnapshot } from "./scribes-state.js";

type ScribeHost = Pick<ControlUiHost, "request" | "sessions">;

export class ScribeActionError extends Error {}

export async function checkScribeActivation(
  ui: Page,
  snapshot: ScribeSnapshot,
  agentId: string,
  job?: ScribeJob,
) {
  const { scribe } = snapshot;
  const draft = scribe.drafted;
  if (job && scribe.unavailable && scribe.id.startsWith("knowledge:")) {
    throw new ScribeActionError(t("knowledge.scribes.suggested.reviewAgain"));
  }
  if (!draft && (job || !scribe.requiredTools)) {
    return;
  }
  const host = ui.s.context.host;
  const unavailable = (tools: string[]) =>
    new ScribeActionError(t("knowledge.scribes.missingTools", { tools: tools.join(", ") }));
  let readsSkills = Boolean(draft?.skills.length);
  let mcpTools = draft?.tools.map((tool) => tool.id) ?? [];
  if (job && draft) {
    const payload: Record<string, unknown> = job.payload ?? {};
    const { toolsAllow, toolsAllowExact, scribeReaders } = payload;
    if (
      toolsAllowExact !== true ||
      !Array.isArray(toolsAllow) ||
      !isRecord(scribeReaders) ||
      !Array.isArray(scribeReaders.skills)
    ) {
      throw new ScribeActionError(t("knowledge.scribes.suggested.reviewAgain"));
    }
    readsSkills = scribeReaders.skills.length > 0;
    const required = [...DRAFTED_TOOLS, ...(readsSkills ? ["skills_read"] : [])];
    const missing = required.filter((name) => !toolsAllow.includes(name));
    if (missing.length) {
      throw unavailable(missing);
    }
    mcpTools = toolsAllow.filter(
      (name): name is string => typeof name === "string" && name.includes("__"),
    );
    if (
      (!readsSkills && !mcpTools.length) ||
      scribeReaders.pluginId !== draft.pluginId ||
      (draft.clawhub &&
        (!isRecord(scribeReaders.clawhub) ||
          draft.clawhub.slug !== scribeReaders.clawhub.slug ||
          draft.clawhub.registry !== scribeReaders.clawhub.registry)) ||
      !scribeReaders.skills.every((name) => draft.skills.some((skill) => skill.name === name))
    ) {
      throw new ScribeActionError(t("knowledge.scribes.suggested.reviewAgain"));
    }
  }
  const preflight = async (sessionKey?: string) => {
    const { missing } = await ui.base.invoke(
      "scribe_preflight",
      { agent: agentId, scribe: draft ? { readsSkills, mcpTools } : scribe.id },
      sessionKey ? { agentId, sessionKey } : undefined,
    );
    if (missing.length) {
      throw unavailable(missing);
    }
    if (sessionKey && mcpTools.length) {
      const current = await readConnectionTools(host, agentId, sessionKey).catch(() => []);
      const available = new Set(
        current.filter((tool) => tool.pluginId === draft?.pluginId).map((tool) => tool.id),
      );
      const absent = mcpTools.filter((name) => !available.has(name));
      if (absent.length) {
        throw unavailable(absent);
      }
    }
  };
  const pendingKey =
    draft &&
    !job &&
    JSON.stringify([
      ui.s.identity,
      agentId,
      scribe.id,
      draft.clawhub?.registry,
      draft.clawhub?.slug,
    ]);
  let sessionKey = draft ? snapshot.session?.key : undefined;
  if (draft && !sessionKey) {
    await preflight();
    const pending = pendingKey && ui.s.pendingScribeSessions?.get(pendingKey);
    if (pending) {
      const { session } = await host.request<{ session?: ScribeSnapshot["session"] }>(
        "sessions.describe",
        { key: pending },
      );
      if (session?.key === pending && !session.archived) {
        snapshot.session = session;
      }
    }
    sessionKey = await ensureScribeConversation(host, snapshot, agentId);
    if (pendingKey) {
      (ui.s.pendingScribeSessions ??= new Map()).set(pendingKey, sessionKey);
    }
  }
  await preflight(sessionKey);
  if (pendingKey) {
    ui.s.pendingScribeSessions?.delete(pendingKey);
  }
}

async function ensureScribeConversation(
  host: ScribeHost,
  snapshot: ScribeSnapshot,
  agentId: string,
) {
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
  toolsAllow?: readonly string[];
};

async function declareScribe(
  host: ScribeHost,
  snapshot: ScribeSnapshot,
  agentId: string,
  declaration: Declaration,
): Promise<ScribeJob | undefined> {
  const { scribe } = snapshot;
  const sessionKey = await ensureScribeConversation(host, snapshot, agentId);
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
    ...(scribe.supplied && {
      description:
        declaration.saved?.description ?? suppliedDescription(scribe.skill, scribe.supplied.plugin),
    }),
    sessionKey,
    sessionTarget: SCRIBE_SESSION_TARGET,
    enabled,
    schedule: declaration.schedule,
  };
  const approvedGrant = declaration.toolsAllow && {
    toolsAllow: declaration.toolsAllow,
    toolsAllowExact: true,
  };
  const result = keep
    ? await host.request("cron.update", {
        id: keep.id,
        patch: {
          ...definition,
          payload: {
            kind: "agentTurn",
            message: declaration.runMessage,
            ...approvedGrant,
          },
        },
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
          ...declaration.saved?.payload,
          ...(!declaration.saved &&
            scribe.drafted && {
              scribeReaders: {
                ...(scribe.drafted.pluginId && { pluginId: scribe.drafted.pluginId }),
                ...(scribe.drafted.clawhub && { clawhub: scribe.drafted.clawhub }),
                skills: scribe.drafted.skills.map((skill) => skill.name),
              },
            }),
          ...(approvedGrant ??
            declaration.saved?.grant ??
            (scribe.supplied
              ? { toolsAllow: scribe.supplied.tools, toolsAllowExact: true }
              : { toolsAllow: ["*"] })),
          kind: "agentTurn",
          message: declaration.runMessage,
        },
      });
  const job = isRecord(result) && isRecord(result.job) ? result.job : result;
  // SAFETY: both answer with the written job.
  return isRecord(job) && typeof job.id === "string" ? (job as ScribeJob) : undefined;
}

export async function startScribe(
  host: ScribeHost,
  snapshot: ScribeSnapshot,
  agentId: string,
  setup: ScribeSetup,
  text: string,
  attempt: string,
) {
  if (setup.mode === "once") {
    const sessionKey = await ensureScribeConversation(host, snapshot, agentId);
    const scope =
      setup.scribe === "memory" && "sources" in setup.options
        ? { kind: "memory", sources: setup.options.sources }
        : setup.scribe;
    await host.request("chat.send", {
      sessionKey,
      agentId,
      message: text,
      ...(setup.scribe === "conversations" || setup.scribe === "memory"
        ? { toolBindings: { knowledge_scribe: scope } }
        : {}),
      ...(setup.scribe === "notion" && { toolBindings: { knowledge_scribe: "source" } }),
      idempotencyKey: setupIdempotencyKey(snapshot.scribe.id, sessionKey, attempt),
    });
    return;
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
}

function keptRunMessage(snapshot: ScribeSnapshot, job: ScribeJob) {
  const message = job.payload?.message;
  if (message === undefined) {
    const { scribe } = snapshot;
    return runPrompt(ongoingSetup(scribe, defaultOptions(scribe), job.schedule.tz));
  }
  const check = checkRunMessage(snapshot.scribe, message, job.schedule);
  return check.state === "outdated" ? check.current : message;
}

export async function repairScribe(
  host: ScribeHost,
  snapshot: ScribeSnapshot,
  job: ScribeJob,
  agentId: string,
) {
  if (snapshot.status === "missing" && snapshot.session?.archived && !isTurnCreated(job)) {
    await ensureScribeConversation(host, snapshot, agentId);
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

function savedOptions(job: ScribeJob, replacement?: string) {
  const savedPayload: Record<string, unknown> = job.payload ?? {};
  const {
    kind: _kind,
    message: _message,
    toolsAllow,
    toolsAllowExact,
    toolsAllowIsDefault,
    ...payload
  } = savedPayload;
  const grant =
    toolsAllow !== undefined && (toolsAllowExact === true || toolsAllowIsDefault !== true)
      ? { toolsAllow, ...(toolsAllowExact === true && { toolsAllowExact }) }
      : undefined;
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
  return {
    grant,
    payload,
    job: saved,
    description: replacement === undefined ? job.description : undefined,
  };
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
  if (
    !job ||
    !snapshot.session ||
    snapshot.scribe.unavailable ||
    snapshot.status === "missing" ||
    job.state.runningAtMs
  ) {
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
  change: {
    runMessage?: string;
    schedule?: ScribeJob["schedule"];
    toolsAllow?: readonly string[];
  } = {},
) {
  const { schedule, toolsAllow } = change;
  const saved = job.payload?.message;
  const runMessage =
    change.runMessage ??
    (schedule && saved
      ? rescheduledRunMessage(snapshot.scribe.id, saved, job.schedule, schedule)
      : keptRunMessage(snapshot, job));
  await declareScribe(host, snapshot, agentId, {
    schedule: schedule ?? job.schedule,
    runMessage,
    saved: savedOptions(job, change.runMessage),
    toolsAllow,
  });
}

export const turnOffScribe = (host: ScribeHost, job: ScribeJob) =>
  host.request("cron.remove", {
    id: job.id,
    ...(job.configRevision ? { expectedConfigRevision: job.configRevision } : {}),
  });
