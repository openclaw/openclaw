export type CurrentReadAuthority = {
  assertCurrent?: () => void;
  withCurrent?: <T>(consume: () => T) => Promise<Awaited<T>>;
};

let syncOnlyAuthorityDepth = 0;

export function canYieldCurrentReadAuthority(): boolean {
  return syncOnlyAuthorityDepth === 0;
}

/** Begin private preparation in the same synchronous frame as the refreshed authority. */
export async function withCurrentReadAuthority<T>(
  authority: CurrentReadAuthority | undefined,
  consume: () => T,
): Promise<Awaited<T>> {
  const syncOnly = Boolean(authority?.withCurrent && !authority.assertCurrent);
  const read = () => {
    authority?.assertCurrent?.();
    if (!syncOnly) {
      return consume();
    }
    syncOnlyAuthorityDepth += 1;
    try {
      return consume();
    } finally {
      syncOnlyAuthorityDepth -= 1;
    }
  };
  return await (authority?.withCurrent ? authority.withCurrent(read) : read());
}

/** Keep the first failure while joining every preparation already started by the caller. */
export async function settleCurrentReadPreparations<T extends readonly unknown[]>(
  preparations: T,
): Promise<{ -readonly [P in keyof T]: Awaited<T[P]> }> {
  try {
    return await Promise.all(preparations);
  } catch (error) {
    await Promise.allSettled(preparations);
    throw error;
  }
}
