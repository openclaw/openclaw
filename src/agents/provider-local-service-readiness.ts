const READINESS_HEADERS = Symbol.for("openclaw.providerLocalServiceReadinessHeaders");
type ReadinessHeaders = () => Promise<HeadersInit | undefined>;

export function attachProviderLocalServiceReadinessHeaders<T extends object>(
  target: T,
  resolve: ReadinessHeaders,
): T {
  return { ...target, [READINESS_HEADERS]: resolve };
}

function hasReadinessHeaders(target: object): target is { [READINESS_HEADERS]: ReadinessHeaders } {
  return READINESS_HEADERS in target && typeof target[READINESS_HEADERS] === "function";
}

export function getProviderLocalServiceReadinessHeaders(
  target: object,
): ReadinessHeaders | undefined {
  return hasReadinessHeaders(target) ? target[READINESS_HEADERS] : undefined;
}
