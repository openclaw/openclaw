import type { DiagnosticEmbeddedRunOwner } from "../../../logging/diagnostic-run-activity.js";
import { tail } from "../../bash-process-output.js";
import { awaitRunJobs } from "../../bash-tools.process.js";
import { resolveLiveToolResultMaxChars } from "../../tool-result-limits.js";

type RunJobResultsMessage = { customType: string; display: false; content: string };

/** Each job's tail shares one live tool-result budget; its exit status is at the end, so it survives. */
export function renderRunJobResults(
  jobs: ReadonlyArray<{ text: string; details: { sessionId: string; name: string } }>,
  contextWindowTokens = Number.POSITIVE_INFINITY,
): string {
  const share = Math.floor(resolveLiveToolResultMaxChars({ contextWindowTokens }) / jobs.length);
  return [
    "Background commands you started finished before this run ended:",
    ...jobs.map(({ text, details: { sessionId, name } }) => {
      const header = `[${sessionId}: ${name}]`;
      if (header.length + 1 + text.length <= share) {
        return `${header}\n${text}`;
      }
      const omitted = `[earlier output omitted; process log ${sessionId} has the rest]`;
      return `${header}\n${omitted}\n${tail(text, Math.max(0, share - header.length - omitted.length - 2))}`;
    }),
  ].join("\n\n");
}

/** A one-shot run cannot finish while a finite job it started runs: the model gets each result first. */
export async function deliverRunJobResults(params: {
  scopeKey: string | undefined;
  signal: AbortSignal;
  watchdogAttempt: DiagnosticEmbeddedRunOwner["watchdogAttempt"];
  contextWindowTokens?: number;
  send: (message: RunJobResultsMessage) => Promise<void>;
}): Promise<boolean> {
  const jobs = await awaitRunJobs(params.scopeKey, params);
  if (jobs.length === 0) {
    return false;
  }
  await params.send({
    customType: "openclaw.run-job-results",
    display: false,
    content: renderRunJobResults(jobs, params.contextWindowTokens),
  });
  for (const job of jobs) {
    job.acknowledge();
  }
  return true;
}
