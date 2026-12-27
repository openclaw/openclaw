import { raceWithTimeout } from "../../packages/retry/src/index.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import {
  isPendingChatRecovery,
  markPendingChatRecovery,
} from "../infra/operator-authority-error.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { normalizeSessionKeyPreservingOpaquePeerIds } from "../sessions/session-key-utils.js";
import {
  AgentDatabaseAdmissionError,
  assertAgentDatabaseAdmitted,
  readAgentDatabaseAdmissionRefusal,
} from "./agent-database-admission.js";
import type {
  AgentDatabasePreparation,
  AgentInputRecoveryAdmission,
} from "./agent-database-preparation-context.js";
import type { PendingAgentDatabaseRecovery } from "./agent-database-startup.types.js";

export function createAgentDatabaseStartupObservation(
  pendingAgents: ReadonlyMap<string, PendingAgentDatabaseRecovery>,
  lifetime: AbortSignal,
): AgentDatabasePreparation {
  const inputs = new Map<string, AgentInputRecoveryAdmission>();
  const completed = new WeakSet<AgentInputRecoveryAdmission>();
  const retireWhenComplete = (key: string, recovery: AgentInputRecoveryAdmission) => {
    const retire = async () => {
      completed.add(recovery);
      const deferred = recovery.deferred;
      if (deferred?.pending?.size) {
        await Promise.allSettled(deferred.pending);
      }
      if (!deferred?.size && !deferred?.pending?.size && inputs.get(key) === recovery) {
        inputs.delete(key);
      }
    };
    void recovery.completion.then(retire, retire);
  };
  return {
    get hasPendingAgents() {
      return pendingAgents.size > 0 || inputs.size > 0;
    },
    registerInputRecovery(agentId, recovery) {
      const key = normalizeAgentId(agentId);
      inputs.set(key, recovery);
      retireWhenComplete(key, recovery);
    },
    isAgentInputRecoveryPending(agentId, sessionKey) {
      const key = normalizeAgentId(agentId);
      const recovery = inputs.get(key);
      if (sessionKey === undefined) {
        return recovery !== undefined;
      }
      return (
        pendingAgents.has(key) ||
        (recovery !== undefined &&
          (!completed.has(recovery) || recovery.deferred?.get(sessionKey)?.settled !== undefined))
      );
    },
    waitForAgentPreparation(agentId, options = {}) {
      const key = normalizeAgentId(agentId);
      const pending = pendingAgents.get(key);
      if (!pending && !options.forInput) {
        return undefined;
      }
      const signal = options.signal ? AbortSignal.any([lifetime, options.signal]) : lifetime;
      const waitForInputs = (): Promise<void> | undefined => {
        const recovery = options.forInput ? inputs.get(key) : undefined;
        const sessionKey = options.sessionKey
          ? normalizeSessionKeyPreservingOpaquePeerIds(options.sessionKey)
          : undefined;
        const selected = sessionKey ? recovery?.sessions.get(sessionKey) : recovery?.completion;
        if (selected && sessionKey && !signal.aborted) {
          recovery?.prioritize?.(sessionKey);
        }
        return selected && recovery
          ? racePromiseWithAbortSignal(
              selected === recovery.completion
                ? selected
                : Promise.race([selected, recovery.completion]),
              signal,
            ).then(async () => {
              const resume = sessionKey ? recovery.deferred?.get(sessionKey) : undefined;
              if (sessionKey && resume) {
                const replay = resume().then(
                  () => retireWhenComplete(key, recovery),
                  (error: unknown) => {
                    if (resume.settled && recovery.deferred?.get(sessionKey) === resume) {
                      markPendingChatRecovery(error);
                    }
                    throw error;
                  },
                );
                try {
                  await racePromiseWithAbortSignal(replay, signal);
                } catch (error) {
                  if (!resume.settled || !options.waitForAccess || !isPendingChatRecovery(error)) {
                    throw error;
                  }
                  await racePromiseWithAbortSignal(resume.settled, signal);
                  await waitForInputs();
                }
              }
            })
          : undefined;
      };
      if (!pending || readAgentDatabaseAdmissionRefusal(agentId, options) !== pending.refusal) {
        return waitForInputs();
      }
      if (!options.forWrite) {
        const readiness =
          options.forWrite === false && !options.forInput ? pending.readReady : pending.completion;
        return readiness && racePromiseWithAbortSignal(readiness, signal).then(waitForInputs);
      }
      return raceWithTimeout(
        pending.completion,
        resolveTimeoutMs("state.agent-database-startup-observation.agent-preparation", 1_000),
        () => {
          throw new AgentDatabaseAdmissionError({
            ...pending.refusal,
            repairHint:
              "Agent database verification and preparation in progress. Retry the request shortly.",
          });
        },
        { signal, ref: false },
      ).then(() => {
        assertAgentDatabaseAdmitted(agentId, options);
        return waitForInputs();
      });
    },
  };
}

export function recoveryTiming(recovery: PendingAgentDatabaseRecovery, now = performance.now()) {
  return {
    elapsedMs: Math.round(now - recovery.startedAt),
    phaseDurationsMs: {
      ...recovery.phaseDurationsMs,
      [recovery.phase]: Math.round(
        (recovery.phaseDurationsMs[recovery.phase] ?? 0) + now - recovery.phaseStartedAt,
      ),
    },
  };
}

export function startAgentDatabasePreparationProgress(
  pending: ReadonlyMap<string, PendingAgentDatabaseRecovery>,
  publishingAgentId: () => string | undefined,
) {
  const timer = setInterval(() => {
    const now = performance.now();
    for (const [agentId, recovery] of pending) {
      createSubsystemLogger("state/agent-admission").warn(
        "agent database startup preparation still running",
        {
          agentId,
          phase: recovery.phase,
          elapsedMs: Math.round(now - recovery.startedAt),
          phaseElapsedMs: Math.round(now - recovery.phaseStartedAt),
          ...(recovery.phase === "publication-wait"
            ? { publishingAgentId: publishingAgentId() }
            : {}),
        },
      );
    }
  }, 60_000);
  timer.unref();
  return timer;
}
