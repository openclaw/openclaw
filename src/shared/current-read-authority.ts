export type CurrentReadAuthority = {
  assertCurrent?: () => void;
  withCurrent?: <T>(consume: () => T) => Promise<Awaited<T>>;
};

export function canPauseRead(authority: CurrentReadAuthority | undefined): boolean {
  return !authority?.withCurrent || authority.assertCurrent !== undefined;
}

export async function withCurrentReadAuthority<T>(
  authority: CurrentReadAuthority | undefined,
  consume: () => T,
): Promise<Awaited<T>> {
  const read = () => {
    authority?.assertCurrent?.();
    return consume();
  };
  return await (authority?.withCurrent ? authority.withCurrent(read) : read());
}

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
