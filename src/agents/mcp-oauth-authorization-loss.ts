const losses = new WeakMap<object, unknown>();

export function markMcpOAuthAuthorizationLoss<T extends Error>(error: T, source?: unknown): T {
  losses.set(error, source);
  return error;
}

export function isMarkedMcpOAuthAuthorizationLoss(error: unknown): boolean {
  return typeof error === "object" && error !== null && losses.has(error);
}

export function readMcpOAuthAuthorizationLossSource(error: object): unknown {
  return losses.get(error);
}
