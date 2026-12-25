import type { SessionsCompanionStateResult } from "../../packages/gateway-protocol/src/schema/sessions.js";
import { resolveSessionAgentId } from "../agents/agent-scope.js";
import { resolveSessionModelRef } from "../agents/session-model-ref.js";
import { selectBySessionId } from "../config/sessions/session-entry-view.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { GatewayScheduler } from "../infra/gateway-scheduler.js";
import { onSessionIdentityMutation } from "../sessions/session-lifecycle-events.js";
import { createSessionCompanionAskRuntime } from "./session-companion-ask.js";
import {
  sessionCompanionScopePrefix,
  sessionCompanionThreadKey,
  type SessionCompanionThread,
} from "./session-companion-state.js";
import { onGatewaySessionReset } from "./session-reset-notifications.js";

type SessionCompanionTarget = { sessionKey: string; agentId: string; ownerId: string };

export type SessionCompanionService = {
  ask: ReturnType<typeof createSessionCompanionAskRuntime>["ask"];
  state: (
    target: SessionCompanionTarget & { entry?: SessionEntry },
  ) => SessionsCompanionStateResult;
  reset: (target: SessionCompanionTarget & { cancelAskId?: string }) => boolean;
  dispose: () => void;
};

const SESSION_COMPANION_IDLE_TTL_MS = 2 * 60 * 60_000;
const SESSION_COMPANION_SWEEP_INTERVAL_MS = 10 * 60_000;

export function createSessionCompanion(deps: {
  getConfig: () => OpenClawConfig;
  scheduler: GatewayScheduler;
}): SessionCompanionService {
  const { scheduler } = deps;
  const threads = new Map<string, SessionCompanionThread>();
  const askRuntime = createSessionCompanionAskRuntime({
    getConfig: deps.getConfig,
    now: () => scheduler.now(),
    threads,
  });

  const revokeSession = (sessionKey: string, agentId: string, deletedSessionId?: string) => {
    const prefix = sessionCompanionScopePrefix(sessionKey, agentId);
    for (const key of new Set([...threads.keys(), ...askRuntime.activeKeys()])) {
      if (
        key.startsWith(prefix) &&
        (!deletedSessionId || selectBySessionId(threads.get(key), deletedSessionId))
      ) {
        askRuntime.cancel(key, "revoked");
        threads.delete(key);
      }
    }
  };

  const sweepJob = scheduler.schedule({
    id: "session-companion-sweep",
    atMs: scheduler.now() + SESSION_COMPANION_SWEEP_INTERVAL_MS,
    everyMs: SESSION_COMPANION_SWEEP_INTERVAL_MS,
    phase: "maintenance",
    run: () => {
      const cutoff = scheduler.now() - SESSION_COMPANION_IDLE_TTL_MS;
      const running = new Set(askRuntime.activeKeys());
      for (const [key, thread] of threads) {
        if (!running.has(key) && thread.lastUsedAt <= cutoff) {
          threads.delete(key);
        }
      }
    },
  });
  const unsubscribeReset = onGatewaySessionReset((sessionKey, suppliedAgentId) => {
    let agentId = suppliedAgentId;
    try {
      agentId ??= resolveSessionAgentId({ sessionKey, config: deps.getConfig() });
    } catch {
      return;
    }
    revokeSession(sessionKey, agentId);
  });
  const unsubscribeIdentity = onSessionIdentityMutation((mutation) => {
    const previousSessionId = mutation.kind === "delete" ? mutation.previous.sessionId : undefined;
    if (!previousSessionId) {
      return;
    }
    for (const sessionKey of mutation.previous.sessionKeys) {
      revokeSession(sessionKey, mutation.agentId, previousSessionId);
    }
  });

  return {
    ask: askRuntime.ask,
    state(target) {
      const agentId = target.agentId.trim();
      const thread = threads.get(
        sessionCompanionThreadKey(target.sessionKey.trim(), agentId, target.ownerId),
      );
      const model = resolveSessionModelRef(deps.getConfig(), target.entry, agentId);
      const defaults = model ? { defaultModel: `${model.provider}/${model.model}` } : {};
      // Reset and delete clear the thread; the next ask restarts it if the session was replaced.
      if (!thread) {
        return { exchanges: [], ...defaults };
      }
      thread.lastUsedAt = scheduler.now();
      return {
        exchanges: thread.exchanges.map(({ question, answer, ts }) => ({ question, answer, ts })),
        ...defaults,
      };
    },
    reset(target) {
      const sessionKey = target.sessionKey.trim();
      const agentId = target.agentId.trim();
      if (sessionKey && agentId) {
        const key = sessionCompanionThreadKey(sessionKey, agentId, target.ownerId);
        if (target.cancelAskId) {
          return askRuntime.cancel(key, "stopped", target.cancelAskId);
        }
        askRuntime.cancel(key, "explicit-reset");
        threads.delete(key);
      }
      return true;
    },
    dispose() {
      sweepJob.cancel();
      unsubscribeReset();
      unsubscribeIdentity();
      askRuntime.dispose();
      threads.clear();
    },
  };
}
