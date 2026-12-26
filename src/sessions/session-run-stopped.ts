import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { PluginHookRunStoppedEvent } from "../plugins/hook-run-stopped.types.js";
import { getGlobalHookRunner } from "../plugins/hook-runner-global.js";
import { resolveGlobalSet } from "../shared/global-singleton.js";
import { notifyListeners, registerListener } from "../shared/listeners.js";
import type { SessionStopSource } from "./session-controller.stop.js";

const log = createSubsystemLogger("sessions/stop");

type SessionRunStoppedEvent = PluginHookRunStoppedEvent & {
  wholeChat: boolean;
  keptQueued: boolean;
};

type SessionRunStoppedListener = (event: SessionRunStoppedEvent) => void;

const SESSION_RUN_STOPPED_LISTENERS = resolveGlobalSet<SessionRunStoppedListener>(
  Symbol.for("openclaw.sessionRunStoppedListeners"),
  "close-and-restart",
);

export function onSessionRunStopped(listener: SessionRunStoppedListener): () => void {
  return registerListener(SESSION_RUN_STOPPED_LISTENERS, listener);
}

const EXPLICIT_RUN_STOP_SOURCES = new Set<SessionStopSource>([
  "channel-user",
  "client-session",
  "client-run",
]);

export type ExplicitRunStopSource = Extract<
  SessionStopSource,
  "channel-user" | "client-session" | "client-run"
>;

export function isExplicitRunStopSource(
  source: SessionStopSource,
): source is ExplicitRunStopSource {
  return EXPLICIT_RUN_STOP_SOURCES.has(source);
}

export function notifySessionRunStopped(params: {
  source: ExplicitRunStopSource;
  sessions: Iterable<{ agentId?: string; sessionKey?: string }>;
  runIds: Iterable<string>;
  wholeChat?: boolean;
  keptQueued?: boolean;
}): void {
  const sessions = new Map<string, { agentId: string; sessionKey: string }>();
  for (const { agentId, sessionKey } of params.sessions) {
    if (agentId && sessionKey) {
      sessions.set(JSON.stringify([agentId, sessionKey]), { agentId, sessionKey });
    }
  }
  const event: PluginHookRunStoppedEvent = {
    source: params.source === "channel-user" ? "channel" : "client",
    sessions: [...sessions.values()],
    runIds: [...new Set([...params.runIds].map((runId) => runId.trim()).filter(Boolean))],
  };
  const listenerEvent = {
    ...event,
    wholeChat: params.wholeChat ?? params.source !== "client-run",
    keptQueued: params.keptQueued ?? params.source === "client-run",
  };
  notifyListeners(SESSION_RUN_STOPPED_LISTENERS, listenerEvent, (error) => {
    log.warn(`run stopped listener failed: ${formatErrorMessage(error)}`);
  });
  const runner = getGlobalHookRunner();
  if (!runner?.hasHooks("run_stopped")) {
    return;
  }
  void runner
    .runRunStopped(event, event.sessions.length === 1 ? { ...event.sessions[0] } : {})
    .catch((error: unknown) => {
      log.warn(`run_stopped hook failed: ${formatErrorMessage(error)}`);
    });
}
