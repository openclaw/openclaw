const losses = new WeakSet<object>();

export function markMcpOAuthAuthorizationLoss<T extends Error>(error: T): T {
  losses.add(error);
  return error;
}

export function isMarkedMcpOAuthAuthorizationLoss(error: unknown): boolean {
  return typeof error === "object" && error !== null && losses.has(error);
}
