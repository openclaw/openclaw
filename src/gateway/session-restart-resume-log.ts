import { createSubsystemLogger } from "../logging/subsystem.js";

const log = createSubsystemLogger("gateway/restart-resume");

type RestartResult = { outcome: string; pendingShellCalls?: number };

function logStartupOutcome(agentId: string, sessionKey: string, entry: RestartResult) {
  const { outcome: result, pendingShellCalls } = entry;
  const outcome = result === "resumed" || result === "parked" ? result : "skipped";
  const reason = result === "resumed" ? undefined : result === "parked" ? "yield-waiting" : result;
  log.info(
    `startup restart resume outcome: ${JSON.stringify({ agentId, sessionKey, outcome, reason, pendingShellCalls })}`,
  );
}

export function createRestartResumeSummary(phase: "shutdown" | "startup") {
  const agents = new Map<string, Map<string, RestartResult>>();
  let published = false;
  return {
    record(agentId: string, sessionKey: string, outcome: string, pendingShellCalls?: number) {
      let sessions = agents.get(agentId);
      if (!sessions) {
        sessions = new Map();
        agents.set(agentId, sessions);
      }
      const result = { outcome, pendingShellCalls: pendingShellCalls || undefined };
      sessions.set(sessionKey, result);
      if (phase === "startup" && outcome !== "resume-incomplete") {
        logStartupOutcome(agentId, sessionKey, result);
      }
    },
    publish() {
      if (published) {
        return;
      }
      published = true;
      const success = phase === "shutdown" ? "marked" : "resumed";
      const counts = [...agents].map(([agentId, sessions]) => {
        const reasons: Record<string, number> = {};
        let pendingShellCalls = 0;
        for (const [sessionKey, result] of sessions) {
          const { outcome } = result;
          pendingShellCalls += result.pendingShellCalls ?? 0;
          if (phase === "startup" && outcome === "resume-incomplete") {
            logStartupOutcome(agentId, sessionKey, result);
          }
          reasons[outcome] = (reasons[outcome] ?? 0) + 1;
        }
        const completed = reasons[success] ?? 0;
        delete reasons[success];
        const parked = reasons.parked ?? 0;
        return {
          agentId,
          [success]: completed,
          parked: phase === "startup" ? parked : undefined,
          skipped: sessions.size - completed - parked,
          reasons,
          pendingShellCalls: phase === "startup" ? pendingShellCalls || undefined : undefined,
        };
      });
      log.info(`${phase} restart resume: ${JSON.stringify(counts)}`);
    },
  };
}
