import { truncateWithMarker } from "@openclaw/normalization-core/utf16-slice";
export { normalizeOptionalAgentId } from "../../routing/session-key.js";

export function normalizeRequiredName(raw: unknown) {
  if (typeof raw !== "string") {
    throw new Error("automation name is required");
  }
  const name = raw.trim();
  if (!name) {
    throw new Error("automation name is required");
  }
  return name;
}

function truncateText(input: string, maxLen: number) {
  return truncateWithMarker(input, maxLen, { marker: "…", reserve: 1, trimEnd: true });
}

export function inferCronJobName(job: {
  schedule?: { kind?: unknown; everyMs?: unknown; expr?: unknown };
  payload?: { kind?: unknown; text?: unknown; message?: unknown; argv?: unknown };
}) {
  const text =
    job?.payload?.kind === "systemEvent" && typeof job.payload.text === "string"
      ? job.payload.text
      : job?.payload?.kind === "agentTurn" && typeof job.payload.message === "string"
        ? job.payload.message
        : job?.payload?.kind === "command" && Array.isArray(job.payload.argv)
          ? job.payload.argv.join(" ")
          : "";
  const firstLine =
    text
      .split("\n")
      .map((l) => l.trim())
      .find(Boolean) ?? "";
  if (firstLine) {
    return truncateText(firstLine, 60);
  }

  const kind = typeof job?.schedule?.kind === "string" ? job.schedule.kind : "";
  if (kind === "cron" && typeof job?.schedule?.expr === "string") {
    return `Cron: ${truncateText(job.schedule.expr, 52)}`;
  }
  if (kind === "every" && typeof job?.schedule?.everyMs === "number") {
    return `Every: ${job.schedule.everyMs}ms`;
  }
  if (kind === "at") {
    return "One-shot";
  }
  return "Automation";
}
