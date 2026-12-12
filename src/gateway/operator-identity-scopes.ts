import type { OperatorScope } from "./operator-scopes.js";

export function matchesVerifiedIdentity(identity: string, verifiedIdentity: string): boolean {
  return (
    identity === verifiedIdentity ||
    (identity.includes("@") &&
      verifiedIdentity.includes("@") &&
      identity.toLowerCase() === verifiedIdentity.toLowerCase())
  );
}

/** Shared lookup for verified login grants; role policy still caps the result. */
export function resolveIdentityOperatorScopes(
  verifiedIdentity: string,
  identityScopes: Record<string, OperatorScope[]> | undefined,
): OperatorScope[] {
  const exact = identityScopes?.[verifiedIdentity];
  if (exact !== undefined || !verifiedIdentity.includes("@")) {
    return exact ?? [];
  }
  return (
    Object.entries(identityScopes ?? {}).find(([identity]) =>
      matchesVerifiedIdentity(identity, verifiedIdentity),
    )?.[1] ?? []
  );
}
