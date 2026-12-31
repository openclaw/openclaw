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
  "id" | "agentId" | "sessionKey" | "sessionTarget" | "sourceConversation" | "outliveConversation"
>;

type PreparedBinding = Omit<CronJobSessionBinding, "sourceConversation" | "outliveConversation"> & {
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
  const sourceSessionKey = job.outliveConversation ? undefined : job.sourceConversation?.sessionKey;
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
    add(sourceSessionKey);
  } catch {
    bindings.clear();
  }
  return bindings;
}

class CronJobBindingStaleError extends Error {
  constructor() {
    super("cron job binding changed concurrently");
  }
}

export type CronSessionLifecycleTarget = {
  sessionId: string;
  lifecycleRevision?: string;
  agentId: string;
};

type PendingChange = { job: CronStoredJob; retire: boolean; keys: string[] };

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
}) {
  let paused = 0;
  let retired = 0;
  let skipped = 0;
  const failures = { enabled: 0, disabled: 0, unknown: 0 };
  const jobs: CronStoredJob[] = await params.cron.list({ includeDisabled: true });
  const defaultAgentId = params.cron.getDefaultAgentId();
  const pending = new Map<string, PendingChange>();
  for (const job of jobs) {
    if (job.state?.retiredAtMs !== undefined || (!job.enabled && job.lifetime !== "temporary")) {
      continue;
    }
    const bindings = resolveCronJobSessionBindings(job, { cfg: params.cfg, defaultAgentId });
    const source = job.sourceConversation;
    const creator = source && params.sessions.get(source.sessionKey);
    const retire = Boolean(
      job.lifetime === "temporary" &&
      source &&
      creator &&
      matchesAutomationCreator(source, source.sessionKey, creator) &&
      bindings.get(source.sessionKey) === creator.agentId,
    );
    const keys =
      retire && source
        ? [source.sessionKey]
        : params.action !== "delete" && job.enabled
          ? [...bindings].flatMap(([key, agentId]) => {
              const target = params.sessions.get(key);
              return target?.agentId === agentId ? [key] : [];
            })
          : [];
    if (!keys.length) {
      continue;
    }
    pending.set(job.id, { job: structuredClone(job), retire, keys });
  }
  const apply = async ({ job, retire, keys }: PendingChange) => {
    try {
      const guards: Array<() => void> = [];
      for (const key of keys) {
        guards.push(await params.prepareGuard(key));
      }
      const guard = () => guards.forEach((check) => check());
      guard();
      await params.cron.updateWithPrecondition(
        job.id,
        { enabled: false },
        (current) => {
          if (
            !isDeepStrictEqual(current, job) ||
            params.cron.getDefaultAgentId() !== defaultAgentId
          ) {
            throw new CronJobBindingStaleError();
          }
        },
        { commitGuard: guard, ...(retire ? { retireTemporary: true } : {}) },
      );
      if (retire) {
        retired++;
      } else {
        paused++;
      }
    } catch (error) {
      if (!(error instanceof CronJobBindingStaleError)) {
        return;
      }
      skipped++;
    }
    pending.delete(job.id);
  };
  for (const item of pending.values()) {
    await apply(item);
  }
  const reconcile = async (retry: boolean) => {
    const current: CronStoredJob[] = await params.cron
      .list({ includeDisabled: true })
      .catch(() => []);
    let retried = false;
    for (const job of current) {
      const item = pending.get(job.id);
      if (!item) {
        continue;
      }
      if (
        !job.enabled &&
        (!item.retire || (job.state?.retiredAtMs !== undefined && job.lifetime === "temporary")) &&
        job.createdAtMs === item.job.createdAtMs &&
        isDeepStrictEqual(job.sourceConversation, item.job.sourceConversation)
      ) {
        if (item.retire) {
          retired++;
        } else {
          paused++;
        }
        pending.delete(job.id);
      } else if (retry && isDeepStrictEqual(job, item.job)) {
        retried = true;
        await apply(item);
      }
    }
    if (retried && pending.size) {
      await reconcile(false);
      return;
    }
    failures.unknown = pending.size;
    for (const job of current) {
      if (pending.has(job.id)) {
        failures[job.enabled ? "enabled" : "disabled"]++;
        failures.unknown--;
      }
    }
  };
  if (pending.size) {
    await reconcile(true);
  }
  return {
    paused,
    skipped,
    ...(retired ? { retired } : {}),
    ...(pending.size ? { failures } : {}),
  };
}
