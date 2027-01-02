export function isRetiredFetchInterceptionError(error: unknown): boolean {
  return error instanceof Error && error.message.includes("Invalid InterceptionId");
}

export async function settleInterception(
  target: {
    send: (
      method: "Fetch.continueRequest" | "Fetch.failRequest",
      params: { requestId: string; errorReason?: "Failed" | "Aborted" | "BlockedByClient" },
    ) => Promise<unknown>;
  },
  method: "Fetch.continueRequest" | "Fetch.failRequest",
  params: { requestId: string; errorReason?: "Failed" | "Aborted" | "BlockedByClient" },
): Promise<void> {
  try {
    await target.send(method, params);
  } catch (error) {
    if (!isRetiredFetchInterceptionError(error)) {
      throw error;
    }
  }
}
