import { createSubsystemLogger } from "../logging/subsystem.js";

const log = createSubsystemLogger("gateway/restart-resume");

function logStartupOutcome(agentId: string, sessionKey: string, result: string) {
  const outcome = result === "resumed" || result === "parked" ? result : "skipped";
  const reason = result === "resumed" ? undefined : result === "parked" ? "yield-waiting" : result;
  log.info(
    `startup restart resume outcome: ${JSON.stringify({ agentId, sessionKey, outcome, reason })}`,
  );
}

/** Count unique sessions, including candidates that never reached the writer. */
export function createRestartResumeSummary(phase: "shutdown" | "startup") {
  const agents = new Map<string, Map<string, string>>();
  let published = false;
  return {
    record(agentId: string, sessionKey: string, outcome: string) {
      let sessions = agents.get(agentId);
      if (!sessions) {
        sessions = new Map();
        agents.set(agentId, sessions);
      }
      sessions.set(sessionKey, outcome);
      if (phase === "startup" && outcome !== "resume-incomplete") {
        logStartupOutcome(agentId, sessionKey, outcome);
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
        for (const [sessionKey, outcome] of sessions) {
          if (phase === "startup" && outcome === "resume-incomplete") {
            logStartupOutcome(agentId, sessionKey, outcome);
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
        };
      });
      log.info(`${phase} restart resume: ${JSON.stringify(counts)}`);
    },
  };
}
