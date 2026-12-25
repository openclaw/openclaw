export function readGatewaySubagentNotice(details: Record<string, unknown>) {
  const { pendingResultCount, queuedResultCount, earlierResultCount, stalledResultCount } = details;
  if (typeof pendingResultCount !== "number" || typeof queuedResultCount !== "number") {
    return undefined;
  }
  return formatPendingSubagentNotice({
    pendingResultCount,
    queuedResultCount,
    earlierResultCount: typeof earlierResultCount === "number" ? earlierResultCount : 0,
    stalledResultCount: typeof stalledResultCount === "number" ? stalledResultCount : 0,
  });
}

export function formatPendingSubagentNotice({
  pendingResultCount,
  queuedResultCount,
  stalledResultCount = 0,
  earlierResultCount = 0,
}: {
  pendingResultCount: number;
  queuedResultCount: number;
  stalledResultCount?: number;
  earlierResultCount?: number;
}) {
  const counts = [`${queuedResultCount} queued`];
  if (stalledResultCount) {
    counts.push(`${stalledResultCount} failed or suspended`);
  }
  if (earlierResultCount) {
    counts.push(`${earlierResultCount} from earlier runs`);
  }
  const unconfirmed =
    pendingResultCount - queuedResultCount - stalledResultCount - earlierResultCount;
  if (unconfirmed) {
    counts.push(`${unconfirmed} with unknown delivery status`);
  }
  const guidance = queuedResultCount
    ? "When ready, use sessions_yield or end this turn instead of polling to receive queued results."
    : "Check delivery status instead of polling.";
  return `Subagent results: ${counts.join(", ")}. ${guidance}`;
}
