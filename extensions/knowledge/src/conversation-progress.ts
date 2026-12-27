import { isLearningPrompt } from "./scribes-catalog.js";
import { runFailed, supportsLearning, type ScribeJob, type ScribeRun } from "./scribes-state.js";
export function adaptiveLearning(job: ScribeJob) {
  return supportsLearning(job) && isLearningPrompt(job.payload?.message ?? "");
}
export function learningEstimate() {
  return `Keep caught up runs in the background until the backlog clears, then responds to new messages. Each run uses your model. For example, at $0.04 per chat, 100 chats would cost about $4 and 40 new chats about $1.60 a day. Long chats and later messages can cost more. There is no daily cap. Pause at any time.`;
}

export function conversationProgress(
  job: ScribeJob,
  runs: ScribeRun[],
  latest: ScribeRun | undefined,
  redact: (text: string) => string,
) {
  const error = job.state.lastError ? redact(job.state.lastError) : undefined;
  if (!job.enabled) {
    return error || "Paused by owner";
  }
  const report = latest?.report?.summary ?? latest?.summary ?? "";
  if (error) {
    return `Last error: ${error}`;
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
    if (r.status !== "ok" || r.completionStatus === "unknown" || runFailed(r)) {
      continue;
    }
    const summary = r.report?.summary ?? r.summary ?? "";
    const stats = summary.match(/(\d+) learned,/);
    if (!stats || !r.durationMs) {
      continue;
    }
    const n = Number(stats[1]) + Number(summary.match(/, (\d+) refreshed/)?.[1] ?? 0);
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
      : " · Time unknown";
  const estimate = measured
    ? ` · ~${Math.ceil((tokens / measured) * waiting).toLocaleString(undefined, { notation: "compact", maximumFractionDigits: 1 })} tokens to catch up`
    : " · Tokens unknown";
  return `${waiting} waiting${pace}${estimate}`;
}
