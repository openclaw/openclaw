import {
  logMessageDispatchCompleted,
  logMessageDispatchStarted,
} from "../../logging/diagnostic.js";
import { createDiagnosticMessageLifecycle } from "../../logging/message-lifecycle.js";
import type { PreparedCronRunContext } from "./run-prepare.js";

type CronMessageSessionRef = { sessionId: string; sessionKey: string };

export function startCronRunMessageDiagnostics(
  enabled: boolean,
  context: Pick<PreparedCronRunContext, "runSessionId" | "runSessionKey" | "agentId">,
  startedAtMs: number,
) {
  const lifecycle = createDiagnosticMessageLifecycle({
    enabled,
    sessionId: context.runSessionId,
    sessionKey: context.runSessionKey,
    agentId: context.agentId,
    channel: "cron",
    source: "cron-isolated",
    startedAtMs,
    trackSessionState: true,
  });
  lifecycle.markProcessing();
  if (enabled) {
    logMessageDispatchStarted({
      sessionId: context.runSessionId,
      sessionKey: context.runSessionKey,
      channel: "cron",
      source: "cron-isolated",
    });
  }
  return {
    finish(
      session: CronMessageSessionRef,
      outcome: "completed" | "error",
      details: { error?: string; userPrompt?: string; finalResponse?: string },
    ) {
      if (enabled) {
        logMessageDispatchCompleted({
          ...session,
          channel: "cron",
          source: "cron-isolated",
          durationMs: Date.now() - startedAtMs,
          outcome,
          error: details.error,
        });
      }
      lifecycle.markIdle(undefined, session);
      lifecycle.markProcessed(outcome, { ...session, ...details });
    },
  };
}
