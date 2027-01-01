import { isDeepStrictEqual } from "node:util";
import { isSameSessionOccurrence } from "../config/sessions/session-archive-undo.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { tryResolveCronJobEffectiveAgentId } from "./agent-id.js";
import { resolveCronAgentSessionKey } from "./isolated-agent/session-key.js";
import type { CronServiceContract } from "./service-contract.js";
import { resolveCronSessionTargetSessionKey } from "./session-target.js";
import type { CronStoredJob } from "./types.js";

type CronJobSessionBinding = Pick<
  CronStoredJob,
  "id" | "agentId" | "sessionKey" | "sessionTarget" | "sourceConversation"
>;

type PreparedBinding = Omit<CronJobSessionBinding, "sourceConversation"> & {
  sourceSessionKey: string | undefined;
  defaultAgentId: string | undefined;
  mainKey: string | undefined;
  scope: NonNullable<OpenClawConfig["session"]>["scope"];
  bindings: ReadonlyMap<string, string>;
};
const preparedBindings = new WeakMap<CronJobSessionBinding, PreparedBinding[]>();

export function resolveCronJobSessionBindings(
  job: CronJobSessionBinding,
  opts: { cfg: OpenClawConfig; defaultAgentId?: string },
): ReadonlyMap<string, string> {
  const mainKey = opts.cfg.session?.mainKey;
  const scope = opts.cfg.session?.scope;
  const sourceSessionKey = job.sourceConversation?.sessionKey;
  const prepared = preparedBindings.get(job);
  for (const entry of prepared ?? []) {
    if (
      entry.id === job.id &&
      entry.agentId === job.agentId &&
      entry.sessionKey === job.sessionKey &&
      entry.sessionTarget === job.sessionTarget &&
      entry.sourceSessionKey === sourceSessionKey &&
      entry.defaultAgentId === opts.defaultAgentId &&
      entry.mainKey === mainKey &&
      entry.scope === scope
    ) {
      return entry.bindings;
    }
  }
  const bindings = new Map<string, string>();
  const entry: PreparedBinding = {
    id: job.id,
    agentId: job.agentId,
    sessionKey: job.sessionKey,
    sessionTarget: job.sessionTarget,
    sourceSessionKey,
    defaultAgentId: opts.defaultAgentId,
    mainKey,
    scope,
    bindings,
  };
  if (prepared) {
    if (prepared.length === 4) {
      prepared.shift();
    }
    prepared.push(entry);
  } else {
    preparedBindings.set(job, [entry]);
  }
  const agentId = tryResolveCronJobEffectiveAgentId(job, opts.defaultAgentId);
  if (!agentId) {
    return bindings;
  }
  const add = (sessionKey: string | undefined) => {
    const trimmed = sessionKey?.trim();
    if (!trimmed) {
      return;
    }
    const key =
      scope === "global" && trimmed === "global"
        ? trimmed
        : resolveCronAgentSessionKey({
            sessionKey: trimmed,
            agentId,
            mainKey,
            cfg: opts.cfg,
          });
    bindings.set(key, parseAgentSessionKey(key)?.agentId ?? agentId);
  };
  try {
    if (job.sessionTarget === "main") {
      add("main");
    } else if (job.sessionTarget === "isolated" || job.sessionTarget === "current") {
      add(`cron:${job.id}`);
    } else {
      add(resolveCronSessionTargetSessionKey(job.sessionTarget));
    }
    add(job.sessionKey);
    add(job.sourceConversation?.sessionKey);
  } catch {
    bindings.clear();
  }
  return bindings;
}

export type CronSessionLifecycleTarget = {
  sessionId: string;
  lifecycleRevision?: string;
  agentId: string;
};

export function matchesAutomationCreator(
  source: CronStoredJob["sourceConversation"],
  sessionKey: string,
  session: Pick<CronSessionLifecycleTarget, "sessionId" | "lifecycleRevision"> | undefined,
) {
  return Boolean(
    source &&
    session &&
    source.sessionKey === sessionKey &&
    source.sessionId &&
    isSameSessionOccurrence(source, session),
  );
}

export async function disableCronJobsBoundToSessions(params: {
  cron: Pick<CronServiceContract, "list" | "updateWithPrecondition" | "getDefaultAgentId">;
  cfg: OpenClawConfig;
  sessions: ReadonlyMap<string, CronSessionLifecycleTarget>;
  action?: "archive" | "delete";
  prepareGuard: (sessionKey: string) => Promise<() => void>;
}): Promise<{
  paused: number;
  retired?: number;
  failures?: { enabled: number; disabled: number; unknown: number };
}> {
  let paused = 0;
  let retired = 0;
  const read = (): Promise<CronStoredJob[]> => params.cron.list({ includeDisabled: true });
  const plan = (job: CronStoredJob) => {
    if (job.state?.retiredAtMs !== undefined || (!job.enabled && job.lifetime !== "temporary")) {
      return undefined;
    }
    const bindings = resolveCronJobSessionBindings(job, {
      cfg: params.cfg,
      defaultAgentId: params.cron.getDefaultAgentId(),
    });
    const source = job.sourceConversation;
    const creator = source && params.sessions.get(source.sessionKey);
    if (
      job.lifetime === "temporary" &&
      source &&
      creator &&
      matchesAutomationCreator(source, source.sessionKey, creator) &&
      bindings.get(source.sessionKey) === creator.agentId
    ) {
      return { retire: true, keys: [source.sessionKey] };
    }
    const keys =
      params.action !== "delete" && job.enabled
        ? [...bindings].flatMap(([key, agentId]) =>
            params.sessions.get(key)?.agentId === agentId ? [key] : [],
          )
        : [];
    return keys.length ? { retire: false, keys } : undefined;
  };
  const apply = async (id: string, change: NonNullable<ReturnType<typeof plan>>) => {
    const guards: Array<() => void> = [];
    for (const key of change.keys) {
      guards.push(await params.prepareGuard(key));
    }
    const commitGuard = () => guards.forEach((check) => check());
    commitGuard();
    await params.cron.updateWithPrecondition(
      id,
      { enabled: false },
      (current) => {
        if (!isDeepStrictEqual(plan(current), change)) {
          throw new Error("cron job binding changed concurrently");
        }
      },
      { commitGuard, ...(change.retire ? { retireTemporary: true } : {}) },
    );
    if (change.retire) {
      retired++;
    } else {
      paused++;
    }
  };
  let jobs = await read().catch(read);
  let pending = new Set(jobs.filter(plan).map((job) => job.id));
  const failures = { enabled: 0, disabled: 0, unknown: 0 };
  for (let round = 0; ; round++) {
    const retry = round < 2;
    const unsettled = new Set<string>();
    for (const job of jobs) {
      if (!pending.has(job.id)) {
        continue;
      }
      const change = plan(job);
      if (change && retry) {
        await apply(job.id, change).catch(() => unsettled.add(job.id));
      } else if (change) {
        failures[job.enabled ? "enabled" : "disabled"]++;
      } else if (job.state?.retiredAtMs !== undefined) {
        retired++;
      } else if (!job.enabled) {
        paused++;
      } else if (params.action === "delete") {
        failures.enabled++;
      }
    }
    const counts = { paused, ...(retired ? { retired } : {}) };
    if (!unsettled.size) {
      return failures.enabled || failures.disabled ? { ...counts, failures } : counts;
    }
    pending = unsettled;
    const latest = await read()
      .catch(read)
      .catch(() => undefined);
    if (!latest) {
      return { ...counts, failures: { ...failures, unknown: pending.size } };
    }
    jobs = latest;
  }
}
