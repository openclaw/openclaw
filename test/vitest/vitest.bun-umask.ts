import { getEnvironmentData, setEnvironmentData } from "node:worker_threads";
import { resolveGlobalSingleton } from "../../src/shared/global-singleton.ts";

const UMASK_KEY = "openclaw.vitestBunUmask";

resolveGlobalSingleton(Symbol.for(UMASK_KEY), () => {
  if (!process.versions.bun) {
    return;
  }
  const native = process.umask.bind(process);
  const inherited: unknown = getEnvironmentData(UMASK_KEY);
  let current = typeof inherited === "number" ? inherited : native();
  setEnvironmentData(UMASK_KEY, current);
  process.umask = (mask?: string | number) => {
    if (mask === undefined) {
      return current;
    }
    const previous = native(mask);
    current = native(mask);
    return previous;
  };
});
