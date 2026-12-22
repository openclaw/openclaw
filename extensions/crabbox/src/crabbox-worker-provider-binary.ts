import { toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";
import { resolveCrabboxBinary } from "./crabbox-binary.js";
import { ensureManagedCrabboxBinary, type CrabboxBinary } from "./crabbox-managed-binary.js";

export function createCrabboxWorkerBinaryResolver(dependencies: {
  openclawRoot: string;
  signal: AbortSignal;
  warn: (message: string) => void;
}) {
  const pathEnv = process.env.PATH;
  const binaries = new Map<string, Promise<CrabboxBinary>>();
  const reportedFallbacks = new Set<string>();
  let defaultCandidate: string | undefined;
  const discoverDefault = () =>
    (defaultCandidate ??= resolveCrabboxBinary({
      openclawRoot: dependencies.openclawRoot,
      pathEnv,
    }));
  return {
    async resolve(this: void, explicit?: string, signal?: AbortSignal): Promise<CrabboxBinary> {
      signal?.throwIfAborted();
      const candidate = explicit ?? discoverDefault();
      let resolution = binaries.get(candidate);
      if (!resolution) {
        dependencies.signal.throwIfAborted();
        resolution = ensureManagedCrabboxBinary({
          binary: candidate,
          ...(explicit ? { fallbackBinary: discoverDefault() } : {}),
          signal: dependencies.signal,
        })
          .then((resolved) => {
            dependencies.signal.throwIfAborted();
            return resolved;
          })
          .catch((error: unknown) => {
            binaries.delete(candidate);
            throw error;
          });
        binaries.set(candidate, resolution);
      }
      const resolved = await racePromiseWithAbortSignal(resolution, signal, ({ reason }) =>
        toErrorObject(reason, "Crabbox acquisition aborted"),
      );
      signal?.throwIfAborted();
      if (explicit && resolved.rejected && !reportedFallbacks.has(candidate)) {
        reportedFallbacks.add(candidate);
        dependencies.warn(resolved.rejected);
      }
      return resolved;
    },
    async settle() {
      await Promise.allSettled(binaries.values());
    },
  };
}
