export function hasValidNodeHostResources(stats: {
  memoryFreeBytes: number;
  memoryTotalBytes: number;
  diskTotalBytes?: number;
  diskAvailableBytes?: number;
  diskAvailableWithPurgeableBytes?: number;
}): boolean {
  const withPurgeable = stats.diskAvailableWithPurgeableBytes;
  return (
    (withPurgeable === undefined ||
      (stats.diskTotalBytes !== undefined &&
        stats.diskAvailableBytes !== undefined &&
        withPurgeable >= stats.diskAvailableBytes &&
        withPurgeable <= stats.diskTotalBytes)) &&
    stats.memoryFreeBytes <= stats.memoryTotalBytes &&
    (stats.diskTotalBytes === undefined
      ? stats.diskAvailableBytes === undefined
      : stats.diskAvailableBytes !== undefined && stats.diskAvailableBytes <= stats.diskTotalBytes)
  );
}

export function hasValidSessionExecAction(value: {
  action?: string;
  argv?: readonly unknown[];
  processId?: string;
  input?: string;
  timeoutMs?: number;
}): boolean {
  const action = value.action ?? "run";
  return action === "run"
    ? value.argv !== undefined && value.processId === undefined
    : action === "start"
      ? value.argv !== undefined && value.processId !== undefined
      : value.processId !== undefined &&
        value.argv === undefined &&
        value.input === undefined &&
        value.timeoutMs === undefined;
}
