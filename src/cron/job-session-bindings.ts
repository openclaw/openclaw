import { isDeepStrictEqual } from "node:util";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { tryResolveCronJobEffectiveAgentId } from "./agent-id.js";
import { resolveCronAgentSessionKey } from "./isolated-agent/session-key.js";
import type { CronServiceContract } from "./service-contract.js";
import { resolveCronSessionTargetSessionKey } from "./session-target.js";
import type { CronJob, CronStoredJob } from "./types.js";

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

class CronJobBindingStaleError extends Error {
  constructor() {
    super("cron job binding changed concurrently");
  }
}

export async function disableCronJobsBoundToSessions(params: {
  cron: Pick<CronServiceContract, "list" | "updateWithPrecondition" | "getDefaultAgentId">;
  cfg: OpenClawConfig;
  sessionKeys: readonly string[];
  prepareGuard: (sessionKey: string) => Promise<() => void>;
}) {
  const targetKeys = new Set(params.sessionKeys.map((key) => key.trim()).filter(Boolean));
  let paused = 0;
  let skipped = 0;
  const pending = new Map<string, CronStoredJob>();
  if (targetKeys.size === 0) {
    return { paused, skipped };
  }
  const jobs = await params.cron.list();
  const defaultAgentId = params.cron.getDefaultAgentId();
  const matchingSessionKeys = (job: CronJobSessionBinding & Pick<CronJob, "enabled">) => {
    if (!job.enabled) {
      return [];
    }
    const boundKeys = resolveCronJobSessionBindings(job, {
      cfg: params.cfg,
      defaultAgentId,
    });
    return [...boundKeys.keys()].filter((sessionKey) => targetKeys.has(sessionKey));
  };
  const pause = async (job: CronStoredJob) => {
    const keys = matchingSessionKeys(job);
    try {
      const guards: Array<() => void> = [];
      for (const key of keys) {
        guards.push(await params.prepareGuard(key));
      }
      const commitGuard = () => guards.forEach((guard) => guard());
      commitGuard();
      await params.cron.updateWithPrecondition(
        job.id,
        { enabled: false },
        (current) => {
          if (!isDeepStrictEqual(current, job)) {
            throw new CronJobBindingStaleError();
          }
        },
        { commitGuard },
      );
      paused++;
      pending.delete(job.id);
    } catch (error) {
      if (error instanceof CronJobBindingStaleError) {
        skipped++;
        pending.delete(job.id);
      } else {
        pending.set(job.id, job);
      }
    }
  };
  const candidates = jobs
    .filter((job) => matchingSessionKeys(job).length)
    .map((job) => structuredClone(job));
  for (const job of candidates) {
    await pause(job);
  }
  for (const retry of [true, false]) {
    if (!pending.size) {
      break;
    }
    const current: CronStoredJob[] = await params.cron
      .list({ includeDisabled: true })
      .catch(() => []);
    let retried = false;
    const failures = { enabled: 0, disabled: 0, unknown: pending.size };
    for (const job of current) {
      const original = pending.get(job.id);
      if (!original) {
        continue;
      }
      if (
        !job.enabled &&
        job.createdAtMs === original.createdAtMs &&
        isDeepStrictEqual(job.sourceConversation, original.sourceConversation)
      ) {
        paused++;
        pending.delete(job.id);
      } else if (retry && isDeepStrictEqual(job, original)) {
        retried = true;
        await pause(original);
      } else {
        failures[job.enabled ? "enabled" : "disabled"]++;
      }
      failures.unknown--;
    }
    if (!retried && pending.size) {
      return { paused, skipped, failures };
    }
  }
  return { paused, skipped };
}
