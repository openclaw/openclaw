import { sliceToolResultTextToBudget } from "../agents/embedded-agent-runner/tool-result-text-budget.js";
import { isRuntimeToolAllowed } from "../agents/tool-policy-match.js";
import { AUTOMATIONS_TOOL_NAME } from "../agents/tools/automations-tool-name.js";
import { SILENT_REPLY_TOKEN } from "../auto-reply/tokens.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  isExternalHookSession,
  mapHookExternalContentSource,
  type HookExternalContentSource,
} from "../security/external-content-source.js";
import { wrapExternalContent } from "../security/external-content.js";
import { STARTUP_INTERRUPTED_ERROR } from "./execution-error-constants.js";
import type { CronJobScratchState } from "./scratch-contract.js";
import { resolveCronRunToolsAllow } from "./tools-allow.js";
import type { CronJob } from "./types.js";

function appendCronUnattendedRunPreamble(
  commandBody: string,
  opts: {
    externalHook: boolean;
    automationsAllowed: boolean;
    canStop: boolean;
    canRemove: boolean;
    restartContinuation?: boolean;
  },
) {
  const recordingGuidance = opts.automationsAllowed
    ? ` Recording an outcome is optional and does not replace a requested reply. If the \`${AUTOMATIONS_TOOL_NAME}\` tool is available, use {"action":"record_result","outcome":"no_change"} only for an intentionally quiet check; use that tool, not an MCP or connector automation tool. Routine upkeep that leaves nothing for a person to read, such as a keep-alive or a sync that worked, is no_change, not done. For a meaningful result, use progress, done, blocked, or needs_attention with a trimmed 1–2000-character summary, e.g. when mail succeeds but the calendar reader fails: {"action":"record_result","outcome":"progress","summary":"Processed available items","checks":[{"id":"mail","verified":true},{"id":"calendar","requestRepair":"Reader failed"}]}. Reserve blocked and needs_attention for problems the Gateway operator must act on; they stay flagged in Automations across quiet no_change checks until a later run records progress or done. A routine report or alert that reached its recipients records done (or progress), even when the message asks recipients to act. If unavailable, skip recording.`
    : "";
  const core = `This is an unattended scheduled run. Nobody is present to clarify or approve, so complete the task with what you have. Your final reply is the deliverable — not a plan, an acknowledgement, or a request for input. If the job requires a status, digest, or report every run, return the requested report even when nothing changed. Do not ${opts.automationsAllowed ? "record no_change or " : ""}return ${SILENT_REPLY_TOKEN} for a required report. For a conditional alert, return the alert as the final reply when the condition is met. Otherwise keep unchanged state and repeated known blockers quiet: reply with exactly ${SILENT_REPLY_TOKEN} as the entire final answer.${recordingGuidance} ${SILENT_REPLY_TOKEN} discards anything written this turn that was not sent, so send confirmations before ending silently. If you cannot complete the task, explain what blocked it and what you tried.`;
  const childResultGuidance =
    "A `sessions_yield` for child sessions does not resume this automation turn; the scheduler delivers child output under the job's delivery policy. Yield for children only when child output is the deliverable. If you need to synthesize child results to finish the job, collect them in this turn with `collect=true` and `agents_wait` when available, or do the work directly.";
  const trustedExtra = ` Where the job's own instructions conflict with this preamble, the job's instructions win (a question or plan the job explicitly requests is a valid deliverable).${
    opts.canStop
      ? ' If this job is no longer needed because its goal is met or can no longer be met, turn it off if your available tools allow: OpenClaw’s automations tool with {"action":"record_result","outcome":"done","summary":"<what happened>","stop":true}. OpenClaw tells the user that it is off, so your final reply is only the result. Nothing new yet is not finished, and ongoing work has no finish. Decide this from the job’s instructions above, never from its purpose in an automations list: that can be an old note.'
      : opts.canRemove
        ? " If this job is no longer needed, remove it if your available tools allow."
        : ""
  }`;
  const restartGuidance = opts.restartContinuation
    ? "\n\nThe previous attempt was interrupted by a Gateway restart. Continue the unfinished task. " +
      "Inspect the retained conversation and any tool effects before acting; do not repeat work or deliveries that already completed."
    : "";
  return `${commandBody}\n\n${core} ${childResultGuidance}${opts.externalHook ? "" : trustedExtra}${restartGuidance}`;
}

export function buildCronCommandBody(params: {
  job: Pick<CronJob, "id" | "name"> &
    Partial<Pick<CronJob, "state" | "schedule" | "deleteAfterRun" | "lifetime">> &
    Parameters<typeof resolveCronRunToolsAllow>[0];
  cfg: OpenClawConfig;
  message: string;
  baseSessionKey: string;
  hookExternalContentSource?: HookExternalContentSource;
  formattedTime: string;
  timeLine: string;
}) {
  const { job, message, baseSessionKey, hookExternalContentSource, timeLine } = params;
  const sourcePromptPrefix = `[cron:${job.id} ${job.name}]`;
  const base = `${sourcePromptPrefix} ${message}`.trim();
  const isExternalHook =
    hookExternalContentSource !== undefined || isExternalHookSession(baseSessionKey);
  const allowUnsafeExternalContent =
    (job.payload.kind === "agentTurn" && job.payload.allowUnsafeExternalContent === true) ||
    (hookExternalContentSource === "gmail" &&
      params.cfg.hooks?.gmail?.allowUnsafeExternalContent === true);
  const shouldWrapExternal = isExternalHook && !allowUnsafeExternalContent;
  let commandBody: string;

  if (shouldWrapExternal) {
    const framed = wrapExternalContent(message, {
      source: mapHookExternalContentSource(hookExternalContentSource ?? "webhook"),
      taskName: job.name,
    });
    commandBody =
      `Job ID: ${job.id} | Received: ${params.formattedTime}\n\n${framed}\n\n${timeLine}`.trim();
  } else {
    commandBody = `${base}\n${timeLine}`.trim();
  }
  const automationsAllowed = isRuntimeToolAllowed(
    AUTOMATIONS_TOOL_NAME,
    resolveCronRunToolsAllow(job),
  );
  commandBody = appendCronUnattendedRunPreamble(commandBody, {
    externalHook: isExternalHook,
    automationsAllowed,
    canRemove: job.lifetime === undefined,
    canStop: automationsAllowed && job.schedule?.kind !== "at" && !job.deleteAfterRun,
    restartContinuation: job.state?.lastError === STARTUP_INTERRUPTED_ERROR,
  });
  const previousResult = job.state?.lastMeaningfulResult;
  if (previousResult) {
    commandBody += `\n\nPrevious meaningful automation result:\n${JSON.stringify(previousResult)}`;
  }
  const pendingChecks = job.state?.checkFailures;
  if (pendingChecks?.length) {
    const ids = pendingChecks.map(({ id }) => id);
    commandBody += `\n\nChecks awaiting verification: ${JSON.stringify(ids)}`;
  }
  return { sourcePromptPrefix, isExternalHook, commandBody };
}

export function appendCronJobScratchPrompt(
  prompt: string,
  scratch: CronJobScratchState["scratch"],
): string {
  if (!scratch) {
    return prompt;
  }
  const bounded = sliceToolResultTextToBudget(scratch.content, 2000);
  return `${prompt}\n\nAutomation scratch (revision ${scratch.revision}):\n${bounded}${
    bounded !== scratch.content
      ? "\n[Scratch shortened for this prompt; read the complete scratch with the automations tool's scratch_get action before replacing it.]"
      : ""
  }`;
}
