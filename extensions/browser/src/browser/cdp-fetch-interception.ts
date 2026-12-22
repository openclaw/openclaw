export function isRetiredFetchInterceptionError(error: unknown): boolean {
  return error instanceof Error && error.message.includes("Invalid InterceptionId");
}
