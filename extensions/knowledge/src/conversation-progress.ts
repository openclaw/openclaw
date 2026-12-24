import { KEEP_CAUGHT_UP } from "./scribes-catalog.js";
import type { ScribeJob, ScribeRun } from "./scribes-state.js";

export const supportsLearning = (job: ScribeJob) =>
  job.declarationKey === "knowledge:scribe:conversations" &&
  job.schedule.kind === "cron" &&
  !job.trigger &&
  !job.pacing;

export function adaptiveLearning(job: ScribeJob) {
  const message = job.payload?.message ?? "";
  return (
    supportsLearning(job) &&
    message.includes(`\n- ${KEEP_CAUGHT_UP}\n`) &&
    /\n- Conversations: (?:active only|active and archived), from any time\.\n/.test(message)
  );
}

export function learningEstimate(count?: number) {
  const scale = count === undefined ? "100 chats" : `up to ${count.toLocaleString()} chats`;
  return `Keep caught up runs in the background until the backlog clears, then responds to new messages. Each run uses your model. For example, at $0.04 per chat, ${scale} would cost about $${Math.ceil((count ?? 100) * 0.04)} and 40 new chats about $1.60 a day. Long chats and later messages can cost more. There is no daily cap. Pause at any time.`;
}

export function conversationProgress(job: ScribeJob, runs: ScribeRun[]) {
  if (!job.enabled) {
    return job.state.lastError || "Paused by owner";
  }
  const latest = runs[0];
  const report = latest?.report?.summary ?? latest?.summary ?? "";
  if (job.state.lastError) {
    return `Retry pending: ${job.state.lastError}`;
  }
  if (report.includes("remaining unknown")) {
    return "Inventory changed. Checking again before estimating the backlog.";
  }
  const match = report.match(/(\d+) incomplete, (\d+) remaining/);
  if (!match) {
    return job.state.runningAtMs ? "Checking for pending chats…" : "Waiting for the first batch";
  }
  const waiting = Number(match[1]) + Number(match[2]);
  if (!waiting) {
    return "Caught up at the last check. Watching for new messages.";
  }
  let learned = 0,
    ms = 0,
    tokens = 0,
    measured = 0;
  for (const r of runs) {
    const stats = (r.report?.summary ?? r.summary ?? "").match(/(\d+) learned,/);
    if (!stats || !r.durationMs) {
      continue;
    }
    const n = Number(stats[1]);
    learned += n;
    ms += r.durationMs;
    if (r.usage?.total_tokens) {
      tokens += r.usage.total_tokens;
      measured += n;
    }
  }
  const pace =
    learned && ms
      ? ` · ${Math.round((learned * 3600000) / ms)} chats per active hour · about ${Math.max(1, Math.ceil((waiting * ms) / learned / 60000))} min of work at this rate`
      : " · Estimating speed";
  const estimate = measured
    ? ` · ~${Math.ceil((tokens / measured) * waiting).toLocaleString(undefined, { notation: "compact", maximumFractionDigits: 1 })} tokens to catch up`
    : "";
  return `${waiting} waiting${pace}${estimate}`;
}
