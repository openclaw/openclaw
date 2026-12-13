import type { getDefaultAiTransportHost } from "./host.js";

export type SessionResourceOwner = ReturnType<typeof getDefaultAiTransportHost>;

export type SessionResourceCleanup = (sessionId?: string, owner?: SessionResourceOwner) => void;

const sessionResourceCleanups = new Set<SessionResourceCleanup>();
const sessionResourceOwnerIds = new WeakMap<SessionResourceOwner, number>();
let nextSessionResourceOwnerId = 1;

export function getSessionResourceOwnerId(owner: SessionResourceOwner): number {
  const existing = sessionResourceOwnerIds.get(owner);
  if (existing !== undefined) {
    return existing;
  }
  const id = nextSessionResourceOwnerId++;
  sessionResourceOwnerIds.set(owner, id);
  return id;
}

export function registerSessionResourceCleanup(cleanup: SessionResourceCleanup): () => void {
  sessionResourceCleanups.add(cleanup);
  return () => {
    sessionResourceCleanups.delete(cleanup);
  };
}

export function cleanupSessionResources(sessionId?: string, owner?: SessionResourceOwner): void {
  const errors: unknown[] = [];
  for (const cleanup of sessionResourceCleanups) {
    try {
      cleanup(sessionId, owner);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, "Failed to cleanup session resources");
  }
}

declare const providerStateBrand: unique symbol;

export type ProviderStateScope = {
  readonly sessionId: string;
  readonly [providerStateBrand]: true;
};

export const PROVIDER_STATE_SCOPE: unique symbol = Symbol("providerStateScope");
export const PROVIDER_STATE_SOURCE: unique symbol = Symbol("providerStateSource");

export function claimConversationProviderState(sessionId: string): ProviderStateScope {
  // SAFETY: the brand is type-only; it keeps a plain session id from standing in for a scope.
  return { sessionId } as ProviderStateScope;
}
