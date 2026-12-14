import type { DiagnosticEmbeddedRunOwner } from "../../../logging/diagnostic-run-activity.js";
import { awaitRunJobs } from "../../bash-tools.process.js";

type RunJobResultsMessage = { customType: string; display: false; content: string };

/** A one-shot run cannot finish while a finite job it started runs: the model gets each result first. */
export async function deliverRunJobResults(params: {
  scopeKey: string | undefined;
  signal: AbortSignal;
  watchdogAttempt: DiagnosticEmbeddedRunOwner["watchdogAttempt"];
  send: (message: RunJobResultsMessage) => Promise<void>;
}): Promise<boolean> {
  const jobs = await awaitRunJobs(params.scopeKey, params);
  if (jobs.length === 0) {
    return false;
  }
  await params.send({
    customType: "openclaw.run-job-results",
    display: false,
    content: [
      "Background commands you started finished before this run ended:",
      ...jobs.map(({ text, details }) => `[${details.sessionId}: ${details.name}]\n${text}`),
    ].join("\n\n"),
  });
  for (const job of jobs) {
    job.acknowledge();
  }
  return true;
}
