import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import { isRuntimeToolAllowed } from "../../agents/tool-policy-match.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveCronJobConfigRevision } from "../config-revision.js";
import type { CronRunLogEntry } from "../run-log-types.js";
import type { CronJob, CronStoredJob } from "../types.js";

export type CronReviewOffer = NonNullable<NonNullable<CronJob["state"]["review"]>["offer"]>;

/** A successful automation run, still holding its authority for a follow-up review. */
export type CronCompletedRun = {
  job: CronStoredJob;
  cfg: OpenClawConfig;
  agentId: string;
  /** The automation's chat, which holds the finished run's transcript. */
  agentSessionKey: string;
  /** Key the run history records this run under. */
  runSessionKey: string;
  provider?: string;
  authProfileId?: string;
  operatorAuthority: AdmittedRunOperatorAuthority | undefined;
  release: () => void;
};

/** One background review per agent per day. */
export const CRON_REVIEW_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Runs a definition needs before a review can judge it. */
export const CRON_REVIEW_MIN_RUNS = 5;
const BRIEF_RUNS = 10;
const BRIEF_SUMMARY_CHARS = 400;

export function isCronReviewCandidate(job: CronStoredJob): boolean {
  return (
    job.enabled &&
    (job.schedule.kind === "every" || job.schedule.kind === "cron") &&
    job.payload.kind === "agentTurn" &&
    !job.state.review?.offer &&
    job.state.review?.configRevision !== resolveCronJobConfigRevision(job)
  );
}

export function cronAgentReviewedRecently(
  jobs: readonly Pick<CronStoredJob, "state">[],
  nowMs: number,
): boolean {
  return jobs.some(
    (job) =>
      job.state.review !== undefined &&
      nowMs - job.state.review.reviewedAtMs < CRON_REVIEW_INTERVAL_MS,
  );
}

function describeSchedule(job: CronStoredJob): string {
  const { schedule } = job;
  if (schedule.kind === "cron") {
    return `cron "${schedule.expr}"${schedule.tz ? ` (${schedule.tz})` : ""}`;
  }
  if (schedule.kind === "every") {
    return `every ${Math.round(schedule.everyMs / 60_000)} minutes`;
  }
  return schedule.kind;
}

function describeRun(entry: CronRunLogEntry): string {
  const at = new Date(entry.runAtMs ?? entry.ts).toISOString();
  const tokens = entry.usage?.total_tokens;
  const text = (entry.summary ?? entry.error ?? "").replace(/\s+/g, " ").trim();
  return [
    `- ${at} ${entry.status ?? "unknown"}`,
    tokens ? `, ${Math.round(tokens)} tokens` : "",
    text ? `: ${text.slice(0, BRIEF_SUMMARY_CHARS)}` : "",
  ].join("");
}

export function buildCronReviewPrompt(
  job: CronStoredJob,
  runs: readonly CronRunLogEntry[],
): string {
  if (job.payload.kind !== "agentTurn") {
    throw new TypeError("Only agent-turn automations can be reviewed.");
  }
  const { toolsAllow, message } = job.payload;
  const canScript = isRuntimeToolAllowed("exec", toolsAllow);
  return [
    `Background review of the automation "${job.name}". Nobody reads this conversation; only your final reply is used, and the user decides whether to apply it.`,
    "",
    "Above is the automation's latest run. Its definition:",
    `- Schedule: ${describeSchedule(job)}`,
    `- Tools: ${toolsAllow ? toolsAllow.join(", ") : "all of the agent's tools"}`,
    "- Instructions:",
    "<instructions>",
    message,
    "</instructions>",
    "",
    "Recent runs, newest first:",
    ...runs.slice(0, BRIEF_RUNS).map(describeRun),
    "",
    "Work out whether this automation could run better. Use your tools to check whatever you need: read the files it uses, and check a script's commands before offering it, but only with commands that just read. Never repeat a step that sends, writes, posts, deletes or changes anything, even if the run did it. Don't change the automation or anything it depends on, and don't message anyone.",
    "",
    "Then choose one:",
    ...(canScript
      ? [
          '- "script": every run does the same mechanical steps and needs no judgment. Write a JavaScript script that replaces the model. It can only call `await exec({ command })`, which resolves to `{ status, exitCode, aggregated }`. It returns `{ notify }` with the text to deliver when there is something to report, or `{}` to stay quiet. It may also return `state` (JSON, read back next run as `trigger.state`). It should throw when a command fails.',
        ]
      : []),
    '- "prompt": the work needs a model, but the runs show the instructions cause misses, wasted work or noise. Write the complete improved instructions; keep everything that already works.',
    '- "none": it already runs well, or you are not confident a change would be better.',
    "",
    "Reply with only one JSON object:",
    ...(canScript ? ['{"kind":"script","script":"...","reason":"..."}'] : []),
    '{"kind":"prompt","message":"...","reason":"..."}',
    '{"kind":"none","reason":"..."}',
    "`reason` is one short sentence telling the user what changes and why.",
  ].join("\n");
}

function lastJsonObject(text: string): unknown {
  const fenced = /```(?:json)?\s*(\{[\s\S]*\})\s*```/.exec(text)?.[1];
  const candidate = fenced ?? text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  try {
    return JSON.parse(candidate);
  } catch {
    return undefined;
  }
}

export type CronReviewChoice = "none" | "script" | "prompt" | "script-refused" | "unreadable";

/** Reads the review's final reply: what it chose, and the offer when it is usable. */
export function parseCronReviewReply(
  text: string,
  job: CronStoredJob,
  acceptsScript: (script: string) => boolean,
): { choice: CronReviewChoice; offer?: CronReviewOffer } {
  const reply = lastJsonObject(text);
  if (!isRecord(reply) || job.payload.kind !== "agentTurn") {
    return { choice: "unreadable" };
  }
  const { kind, script, message } = reply;
  if (kind === "none") {
    return { choice: "none" };
  }
  const reason = typeof reply.reason === "string" ? reply.reason.trim() : "";
  if (kind === "script" && reason && typeof script === "string" && script.trim()) {
    return acceptsScript(script.trim())
      ? { choice: "script", offer: { kind, script: script.trim(), reason } }
      : { choice: "script-refused" };
  }
  if (kind === "prompt" && reason && typeof message === "string" && message.trim()) {
    return message.trim() === job.payload.message.trim()
      ? { choice: "none" }
      : { choice: "prompt", offer: { kind, message: message.trim(), reason } };
  }
  return { choice: "unreadable" };
}
