export type PreparedModelRuntimeStartupStatus = Readonly<{
  degraded: boolean;
  pendingAgents: readonly string[];
  stage?: string;
}>;

let startupStatus: PreparedModelRuntimeStartupStatus | undefined;

export function getPreparedModelRuntimeStartupStatus():
  | PreparedModelRuntimeStartupStatus
  | undefined {
  return startupStatus;
}

export function setPreparedModelRuntimeStartupStatus(
  value: PreparedModelRuntimeStartupStatus | undefined,
): void {
  startupStatus = value;
}
