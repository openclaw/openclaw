export function startGooglePlanObserver(options: {
  origin: string;
  refreshToken: string;
  fetchImpl?: typeof fetch;
}): Promise<{ origin: string; readEvents: () => string[]; close: () => Promise<void> }>;

export function summarizeGooglePlanWireEvents(events: readonly string[]): {
  refreshRequests: number;
  planTurns: number;
  unexpectedRequests: number;
};
