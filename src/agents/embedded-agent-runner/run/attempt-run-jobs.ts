import type { DiagnosticEmbeddedRunOwner } from "../../../logging/diagnostic-run-activity.js";
import { getGlobalHookRunner } from "../../../plugins/hook-runner-global.js";
import {
  forgetEvictedRunJobs,
  getFinishedSession,
  listEvictedRunJobs,
} from "../../bash-process-registry.js";
import { awaitRunJobs, renderFinishedProcessStatus } from "../../bash-tools.process.js";
import { runAgentHarnessBeforeMessageWriteHook } from "../../harness/hook-helpers.js";
import type { AgentMessage } from "../../runtime/index.js";
import { resolveLiveToolResultMaxChars } from "../../tool-result-limits.js";
import {
  estimateToolResultTextChars,
  sliceToolResultTextTailToBudget,
} from "../tool-result-text-budget.js";

const INTRO = "Background commands you started finished before this run ended:";
const SEPARATOR = "\n\n";

type RunJobMessage = { customType: string; display: false; content: string };
type RunJob = { id: string; output: string; status: string };

const chars = (parts: string[]) =>
  parts.reduce((sum, part) => sum + estimateToolResultTextChars(part), 0);

/**
 * One live tool-result budget covers the whole delivery. The intro, separators, `[id]` headers, eviction records
 * and every exit status are reserved first; output tails share the rest.
 */
function renderRunJobResults(params: {
  jobs: RunJob[];
  evicted: Array<{ id: string; status: string }>;
  maxChars: number;
}): string {
  const evicted = params.evicted.map(
    ({ id, status }) => `[${id}] evicted from process history before collection. ${status}`,
  );
  const fixed = [
    INTRO,
    ...evicted,
    ...params.jobs.flatMap(({ id, status }) => [`[${id}]`, status]),
  ];
  const jobs = params.jobs.length;
  let remaining =
    params.maxChars -
    chars(fixed) -
    chars(Array(evicted.length + 2 * jobs).fill(SEPARATOR)) -
    chars(Array(jobs).fill("\n"));
  const blocks = params.jobs.map((job, index) => {
    const share = Math.max(0, Math.floor(remaining / (jobs - index)));
    let output = job.output;
    if (estimateToolResultTextChars(output) > share) {
      const note = getFinishedSession(job.id)
        ? `[earlier output omitted; use process log ${job.id} to inspect it]\n`
        : "[earlier output omitted; it is no longer available]\n";
      const noteChars = estimateToolResultTextChars(note);
      output =
        noteChars <= share
          ? note + sliceToolResultTextTailToBudget(job.output, share - noteChars)
          : sliceToolResultTextTailToBudget(job.output, share);
    }
    remaining -= estimateToolResultTextChars(output);
    return `[${job.id}]\n${output}${SEPARATOR}${job.status}`;
  });
  return [INTRO, ...evicted, ...blocks].join(SEPARATOR);
}

const WITHHELD_OUTPUT = "[output withheld by a message write policy]";

function messageText(message: AgentMessage | undefined): string | undefined {
  const content: unknown = message && "content" in message ? message.content : undefined;
  if (typeof content === "string") {
    return content;
  }
  return Array.isArray(content)
    ? content
        .flatMap((block: { type?: unknown; text?: unknown }) =>
          block.type === "text" && typeof block.text === "string" ? [block.text] : [],
        )
        .join("\n")
    : undefined;
}

/** Job output reaches the transcript under the same persistence hooks as a collected process result. */
function persistJobOutput(
  id: string,
  output: string,
  ctx: { agentId?: string; sessionKey?: string },
): string {
  const hookRunner = getGlobalHookRunner();
  const toolCallId = `run-job:${id}`;
  let message: AgentMessage = {
    role: "toolResult",
    toolCallId,
    toolName: "process",
    content: [{ type: "text", text: output }],
    isError: false,
    timestamp: Date.now(),
  };
  if (hookRunner?.hasHooks("tool_result_persist")) {
    message =
      hookRunner.runToolResultPersist(
        { toolName: "process", toolCallId, message, isSynthetic: true },
        { ...ctx, toolName: "process", toolCallId },
      )?.message ?? message;
  }
  return (
    messageText(runAgentHarnessBeforeMessageWriteHook({ ...ctx, message }) ?? undefined) ??
    WITHHELD_OUTPUT
  );
}

/** A one-shot run cannot finish while a finite job it started runs: the model gets each result first. */
export async function deliverRunJobResults(params: {
  scopeKey: string;
  signal: AbortSignal;
  watchdogAttempt: DiagnosticEmbeddedRunOwner["watchdogAttempt"];
  contextWindowTokens: () => number;
  hookContext: { agentId?: string; sessionKey?: string };
  send: (message: RunJobMessage) => Promise<void>;
}): Promise<boolean> {
  const collected = await awaitRunJobs(params.scopeKey, {
    ...params,
    wait: listEvictedRunJobs(params.scopeKey).length === 0,
  });
  const evicted = listEvictedRunJobs(params.scopeKey);
  if (params.signal.aborted || (collected.length === 0 && evicted.length === 0)) {
    return false;
  }
  const content = renderRunJobResults({
    jobs: collected.map(({ details, output, status }) => ({
      id: details.sessionId,
      output: persistJobOutput(details.sessionId, output, params.hookContext),
      status,
    })),
    evicted: evicted.map((job) => ({ id: job.id, status: renderFinishedProcessStatus(job) })),
    maxChars: resolveLiveToolResultMaxChars({ contextWindowTokens: params.contextWindowTokens() }),
  });
  await params.send({ customType: "openclaw.run-job-results", display: false, content });
  forgetEvictedRunJobs(params.scopeKey, evicted.length);
  for (const job of collected) {
    job.acknowledge();
  }
  return true;
}
