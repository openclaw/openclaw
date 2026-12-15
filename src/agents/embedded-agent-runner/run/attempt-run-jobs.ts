import type { DiagnosticEmbeddedRunOwner } from "../../../logging/diagnostic-run-activity.js";
import { getGlobalHookRunner } from "../../../plugins/hook-runner-global.js";
import { getFinishedSession } from "../../bash-process-registry.js";
import { awaitRunJobs } from "../../bash-tools.process.js";
import { runAgentHarnessBeforeMessageWriteHook } from "../../harness/hook-helpers.js";
import type { AgentMessage } from "../../runtime/index.js";
import { resolveLiveToolResultMaxChars } from "../../tool-result-limits.js";
import {
  estimateToolResultTextChars,
  sliceToolResultTextTailToBudget,
} from "../tool-result-text-budget.js";

const INTRO = "Background commands you started finished before this run ended:";
const SEPARATOR = "\n\n";
const TRUNCATED = "[delivery truncated to fit]\n";

type RunJob = { id: string; output: string; status: string };

const chars = (text: string) => estimateToolResultTextChars(text);
const fixedChars = (job: RunJob) =>
  chars(`[${job.id}]`) + chars(job.status) + chars("\n") + 2 * chars(SEPARATOR);

/** Jobs whose header and complete status fit one live tool-result budget; always at least the first. */
function fitJobs(jobs: RunJob[], maxChars: number): RunJob[] {
  let used = chars(INTRO);
  const fitted: RunJob[] = [];
  for (const job of jobs) {
    used += fixedChars(job);
    if (fitted.length > 0 && used > maxChars) {
      break;
    }
    fitted.push(job);
  }
  return fitted;
}

/** Headers and statuses are reserved first; output tails share the rest of the budget. */
function renderRunJobResults(jobs: RunJob[], maxChars: number): string {
  let remaining = maxChars - chars(INTRO) - jobs.reduce((sum, job) => sum + fixedChars(job), 0);
  const blocks = jobs.map((job, index) => {
    const share = Math.max(0, Math.floor(remaining / (jobs.length - index)));
    let output = job.output;
    if (chars(output) > share) {
      const note = getFinishedSession(job.id)
        ? `[earlier output omitted; use process log ${job.id} to inspect it]\n`
        : "[earlier output omitted; it is no longer available]\n";
      output =
        chars(note) <= share
          ? note + sliceToolResultTextTailToBudget(job.output, share - chars(note))
          : sliceToolResultTextTailToBudget(job.output, share);
    }
    remaining -= chars(output);
    return `[${job.id}]\n${output}${SEPARATOR}${job.status}`;
  });
  return [INTRO, ...blocks].join(SEPARATOR);
}

function fitText(text: string, maxChars: number): string {
  return chars(text) <= maxChars
    ? text
    : TRUNCATED + sliceToolResultTextTailToBudget(text, maxChars - chars(TRUNCATED));
}

function messageText(message: AgentMessage): string | undefined {
  const content: unknown = "content" in message ? message.content : undefined;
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

/**
 * The complete delivery (ids, statuses and output) goes through the same persistence hooks as a collected
 * process result. A blocked write returns undefined: nothing is queued or stored.
 */
function applyWritePolicy(
  content: string,
  ctx: { agentId?: string; sessionKey?: string },
): string | undefined {
  const toolCallId = "run-job-results";
  let message: AgentMessage = {
    role: "toolResult",
    toolCallId,
    toolName: "process",
    content: [{ type: "text", text: content }],
    isError: false,
    timestamp: Date.now(),
  };
  const hookRunner = getGlobalHookRunner();
  if (hookRunner?.hasHooks("tool_result_persist")) {
    message =
      hookRunner.runToolResultPersist(
        { toolName: "process", toolCallId, message, isSynthetic: true },
        { ...ctx, toolName: "process", toolCallId },
      )?.message ?? message;
  }
  const written = runAgentHarnessBeforeMessageWriteHook({ ...ctx, message });
  return written ? messageText(written) : undefined;
}

/**
 * A one-shot run cannot finish while a finite job it started runs: the model gets each result first. Only jobs
 * whose complete written block fits a delivery are acknowledged (a lone oversized job is truncated with a
 * marker); the rest stay pending for the next continuation.
 */
export async function deliverRunJobResults(params: {
  scopeKey: string;
  signal: AbortSignal;
  watchdogAttempt: DiagnosticEmbeddedRunOwner["watchdogAttempt"];
  contextWindowTokens: () => number;
  hookContext: { agentId?: string; sessionKey?: string };
  send: (message: { customType: string; display: false; content: string }) => Promise<void>;
}): Promise<boolean> {
  const collected = await awaitRunJobs(params.scopeKey, params);
  if (params.signal.aborted || collected.length === 0) {
    return false;
  }
  const maxChars = resolveLiveToolResultMaxChars({
    contextWindowTokens: params.contextWindowTokens(),
  });
  const fitted = fitJobs(
    collected.map(({ details, output, status }) => ({ id: details.sessionId, output, status })),
    maxChars,
  );
  let count = fitted.length;
  let content: string | undefined;
  for (; ; count--) {
    content = applyWritePolicy(
      fitText(renderRunJobResults(fitted.slice(0, count), maxChars), maxChars),
      params.hookContext,
    );
    if (content === undefined) {
      return false;
    }
    if (count === 1 || chars(content) <= maxChars) {
      break;
    }
  }
  await params.send({
    customType: "openclaw.run-job-results",
    display: false,
    content: fitText(content, maxChars),
  });
  for (const job of collected.slice(0, count)) {
    job.acknowledge();
  }
  return true;
}
