import {
  captureSessionEventTargetForHost,
  enqueueSessionEventForHost,
} from "../auto-reply/reply/session-event-handoff.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { readSessionEntrySummariesInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { restartResumeSkipReason } from "../config/sessions/session-run-lifecycle-projection.js";
import type {
  GatewayScheduledJob,
  GatewayScheduler,
  GatewaySchedulerScope,
} from "../infra/gateway-scheduler.js";
import { withPluginRuntimeGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
/**
 * Fires the one automatic resume recorded by `src/sessions/rate-limit-resume.ts`.
 *
 * Arming is process-local (GatewayScheduler, id `cli-resume:<sessionKey>`, earliest wins);
 * the durable record on the session entry is the source of truth and is re-armed at startup,
 * following the session-delivery-queue runtime. Firing re-admits the interrupted turn through
 * the restart-resume primitives with the requester's recorded operator authority; it never
 * runs under any other principal.
 */
import { parseAgentSessionKey } from "../routing/session-key.js";
import {
  cancelRateLimitResume,
  claimRateLimitResume,
  type RateLimitResumeRecord,
} from "../sessions/rate-limit-resume.js";
import { recordGatewaySessionRunFailure } from "../sessions/session-run-error.js";
import { OperatorRefusalError } from "./operator-refusal.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { discoverRestartSessionStores } from "./session-restart-resume-discovery.js";
import { acceptRestartResumeReceipt } from "./session-restart-resume-failure.js";
import { buildRateLimitResumeText } from "./session-restart-resume-prompt.js";
import { prepareSessionSystemTurnAuthority } from "./session-sharing-authorization-async.js";

class ResumeRefusal extends Error {}

type Log = { warn: (message: string) => void };
type ResumeTarget = {
  agentId: string;
  sessionKey: string;
  storePath: string;
  env?: NodeJS.ProcessEnv;
};

type ActiveRuntime = {
  scheduler: GatewaySchedulerScope;
  context: GatewayRequestContext;
  log: Log;
  jobs: Map<string, GatewayScheduledJob>;
  targets: Map<string, ResumeTarget>;
};
let runtime: ActiveRuntime | undefined;

/** A record is only promised when this Gateway process can fire it. */
export const isRateLimitResumeRuntimeActive = () => runtime !== undefined;

export const rateLimitResumeSchedulerId = (sessionKey: string) => `cli-resume:${sessionKey}`;

export function startRateLimitResumeRuntime(params: {
  scheduler: GatewayScheduler;
  context: GatewayRequestContext;
  log: Log;
}): () => Promise<void> {
  runtime?.scheduler.beginClose();
  const active: ActiveRuntime = {
    scheduler: params.scheduler.scope(),
    context: params.context,
    log: params.log,
    jobs: new Map(),
    targets: new Map(),
  };
  runtime = active;
  return async () => {
    if (runtime === active) {
      runtime = undefined;
    }
    await active.scheduler.stop();
  };
}

/** Arm (or lower) the wake for one session. No-op without a running Gateway runtime. */
export function armRateLimitResume(
  target: ResumeTarget,
  record: Pick<RateLimitResumeRecord, "dueAtMs">,
): boolean {
  const active = runtime;
  if (!active) {
    return false;
  }
  active.targets.set(target.sessionKey, target);
  active.jobs.set(
    target.sessionKey,
    active.scheduler.schedule({
      id: rateLimitResumeSchedulerId(target.sessionKey),
      atMs: record.dueAtMs,
      mode: "earliest",
      run: () => fireRateLimitResume(active, target),
    }),
  );
  return true;
}

/** Drop the armed wake; the persisted record is removed by `cancelRateLimitResume`. */
export function disarmRateLimitResume(sessionKey: string): void {
  runtime?.jobs.get(sessionKey)?.cancel();
  runtime?.jobs.delete(sessionKey);
}

/** Cancel record and wake together: a new user message or a model/account change. */
export async function cancelRateLimitResumeForSession(target: ResumeTarget): Promise<void> {
  disarmRateLimitResume(target.sessionKey);
  await cancelRateLimitResume(target);
}

/** Re-arm every persisted, unattempted record after startup; overdue records fire promptly. */
export async function rearmPersistedRateLimitResumes(): Promise<number> {
  const active = runtime;
  if (!active) {
    return 0;
  }
  const signal = active.scheduler.signal;
  const targets = await discoverRestartSessionStores({
    context: active.context,
    signal,
    log: active.log,
  });
  let armed = 0;
  for (const store of targets) {
    const rows = await readSessionEntrySummariesInWorker(store);
    for (const { sessionKey, entry } of rows) {
      const record = entry.rateLimitResume;
      if (!record || record.attempted) {
        continue;
      }
      const agentId = parseAgentSessionKey(sessionKey)?.agentId ?? store.agentId;
      if (
        armRateLimitResume(
          {
            agentId,
            sessionKey,
            storePath: store.storePath,
            ...(store.env ? { env: store.env } : {}),
          },
          record,
        )
      ) {
        armed += 1;
      }
    }
  }
  return armed;
}

async function postUnresumableNotice(
  target: ResumeTarget,
  entry: { sessionId: string; lifecycleRevision?: string; activeWriterRunId?: string },
  record: { turnId: string },
  notice: string,
  signal: AbortSignal,
): Promise<void> {
  await recordGatewaySessionRunFailure({
    target: {
      ...target,
      sessionId: entry.sessionId,
      expectedOwner: {
        lifecycleRevision: entry.lifecycleRevision,
        activeWriterRunId: entry.activeWriterRunId,
      },
    },
    runId: `rate-limit-resume:${record.turnId}`,
    error: "rate limit reset",
    notice,
    assertCommitAllowed: () => signal.throwIfAborted(),
  });
}

async function fireRateLimitResume(active: ActiveRuntime, target: ResumeTarget): Promise<void> {
  if (runtime !== active) {
    return;
  }
  const { context, log } = active;
  const signal = active.scheduler.signal;
  const { sessionKey, agentId } = target;
  active.jobs.delete(sessionKey);
  const now = active.scheduler.now();
  const claim = await claimRateLimitResume(target, now);
  if (!claim) {
    // Gone, already attempted, or lowered/raised since this wake was armed: follow the record.
    const current = await readSessionEntryReadOnlyInWorker({
      ...target,
      readConsistency: "latest",
    });
    const record = current?.rateLimitResume;
    if (record && !record.attempted && record.dueAtMs > now) {
      armRateLimitResume(target, record);
    }
    return;
  }
  const { record, sessionId } = claim;
  const entry = await readSessionEntryReadOnlyInWorker({ ...target, readConsistency: "latest" });
  if (!entry || entry.sessionId !== sessionId) {
    return;
  }
  const skip = restartResumeSkipReason(sessionKey, entry);
  if (skip) {
    log.warn(`Skipped rate-limit resume for ${sessionKey}: ${skip}`);
    return;
  }
  const source = record.operatorSource;
  let authority: Awaited<ReturnType<typeof prepareSessionSystemTurnAuthority>> | undefined;
  try {
    if (!source || source.kind === "unavailable") {
      // Never run the turn under a different principal than the one that asked for it.
      throw new ResumeRefusal("your original authorization was not recorded.");
    }
    if (entry.pendingWorktree || entry.pendingProjectGitUrl !== undefined) {
      // Restart resume prepares the workspace itself; this path deliberately does not.
      throw new ResumeRefusal("its workspace is still being prepared.");
    }
    authority = await prepareSessionSystemTurnAuthority({
      context,
      agentId,
      sessionKey,
      storePath: target.storePath,
      ...(target.env ? { env: target.env } : {}),
      sessionId: entry.sessionId,
      preserveRecordedSource: true,
      operatorSource: source,
      assertCurrent: () => signal.throwIfAborted(),
    });
    const captured = await captureSessionEventTargetForHost(agentId, sessionKey, {
      operatorAuthority: authority?.authority,
      assertCurrent: () => signal.throwIfAborted(),
    });
    if (captured.sessionId !== entry.sessionId) {
      throw new ResumeRefusal("the session changed in the meantime.");
    }
    const receipt = withPluginRuntimeGatewayContextResolver(context.resolveGatewayContext, () =>
      enqueueSessionEventForHost(buildRateLimitResumeText(record.turnId), {
        agentId,
        sessionKey,
        source: "restart",
        sourceRunId: record.turnId,
        expectedTarget: captured,
        abortSignal: signal,
      }),
    );
    const accepted = acceptRestartResumeReceipt(receipt, sessionKey, authority, log);
    authority = undefined;
    await accepted;
  } catch (error) {
    signal.throwIfAborted();
    // Only host-authored text reaches the chat; internal error details stay in the log.
    const notice =
      error instanceof OperatorRefusalError
        ? `The rate limit has reset. ${error.message}`
        : `The rate limit has reset, but your request was not resumed automatically: ${
            error instanceof ResumeRefusal
              ? error.message
              : "your original authorization could not be restored."
          } Send a message to retry.`;
    log.warn(`Rate-limit resume for ${sessionKey} not admitted: ${String(error)}`);
    try {
      await postUnresumableNotice(target, entry, record, notice, signal);
    } catch (noticeError) {
      signal.throwIfAborted();
      log.warn(`Rate-limit resume notice for ${sessionKey} failed: ${String(noticeError)}`);
    }
  } finally {
    authority?.release();
  }
}
