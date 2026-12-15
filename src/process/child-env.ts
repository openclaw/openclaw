export function stripGatewayAllocatorEnv(env: NodeJS.ProcessEnv): void {
  delete env.MALLOC_CONF;
  if (env.LD_PRELOAD !== undefined) {
    const preloads = env.LD_PRELOAD.split(/[\s:]+/u).filter(
      (library) => library && !/(?:^|\/)libjemalloc\.so(?:\.\d+)*$/u.test(library),
    );
    if (preloads.length > 0) {
      env.LD_PRELOAD = preloads.join(":");
    } else {
      delete env.LD_PRELOAD;
    }
  }
}
