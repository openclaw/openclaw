export function readGatewaySubagentNotice(details: Record<string, unknown>) {
  const { queuedResultCount, earlierResultCount } = details;
  if (typeof queuedResultCount !== "number") {
    return undefined;
  }
  return formatPendingSubagentNotice({
    queuedResultCount,
    earlierResultCount: typeof earlierResultCount === "number" ? earlierResultCount : 0,
  });
}

export function formatPendingSubagentNotice({
  queuedResultCount,
  earlierResultCount = 0,
}: {
  queuedResultCount: number;
  earlierResultCount?: number;
}) {
  const earlier = earlierResultCount ? `, ${earlierResultCount} from earlier runs` : "";
  const guidance = queuedResultCount
    ? "When ready, use sessions_yield or end this turn instead of polling to receive queued results."
    : "Check delivery status instead of polling.";
  return `Subagent results: ${queuedResultCount} queued${earlier}. ${guidance}`;
}
