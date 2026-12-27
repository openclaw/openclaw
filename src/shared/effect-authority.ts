export function captureEffectAuthority() {
  return {
    active: false,
    run<T>(run: () => T): T {
      return run();
    },
    async initiate<T>(effect: () => T | Promise<T>): Promise<T> {
      return effect();
    },
  };
}

export function withEffectAuthority<T>(
  authority: ReturnType<typeof captureEffectAuthority> | undefined,
  run: () => T,
): T {
  return authority ? authority.run(run) : run();
}
