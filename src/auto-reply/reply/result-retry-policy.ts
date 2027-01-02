export const endsResultRetries = (reason: unknown): boolean =>
  reason === "billing" || reason === "auth_permanent";
