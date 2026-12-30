import { afterEach } from "vitest";

/**
 * Production waits a fixed five seconds for native authority. Timeout cases shorten it
 * through `ms`; `onEnter` fires when a request reads the bound, which is the moment it
 * enters the wait, so a test can publish authority while the request is provably waiting.
 */
export const nativeAuthorityWait: { ms?: number; onEnter?: () => void } = {};

afterEach(() => {
  nativeAuthorityWait.ms = undefined;
  nativeAuthorityWait.onEnter = undefined;
});

/** Override only the wait bound; callers retain the real request module exports. */
export function createNativeAuthorityWaitBound(resolveProductionBound: () => number): () => number {
  return () => {
    nativeAuthorityWait.onEnter?.();
    return nativeAuthorityWait.ms ?? resolveProductionBound();
  };
}
