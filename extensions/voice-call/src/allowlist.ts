export function normalizePhoneNumber(input?: string): string {
  return input?.replace(/\D/g, "") ?? "";
}

export function isAllowlistedCaller(
  normalizedFrom: string,
  allowFrom: string[] | undefined,
): boolean {
  if (!normalizedFrom) {
    return false;
  }
  return (allowFrom ?? []).some((num) => normalizePhoneNumber(num) === normalizedFrom);
}
