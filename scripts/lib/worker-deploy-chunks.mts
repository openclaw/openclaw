import { createHash } from "node:crypto";
import type { UserConfig } from "tsdown";

type OutputOptions = Exclude<NonNullable<UserConfig["outputOptions"]>, Function>;
type CodeSplitting = Exclude<OutputOptions["codeSplitting"], boolean | undefined>;

export function createWorkerDeployCodeSplitting(): CodeSplitting {
  const startupRoot =
    /(?:^|[\\/])src[\\/]worker[\\/](?:worker-deploy-entry|(?:embedded-agent|inference-stream)\.runtime)\.ts$/u;
  return {
    groups: [
      {
        debugName: "worker-lazy",
        name: (id, context) => {
          const info = context.getModuleInfo(id);
          if (!info?.dynamicImporters.length) {
            return null;
          }
          // Required dynamic targets with the same callers can share a chunk.
          // Keep that chunk separate from its callers so imports remain effective.
          if (!startupRoot.test(id)) {
            const seen = new Set<string>();
            const pending = [...info.importers];
            for (const importer of pending) {
              if (seen.has(importer)) {
                continue;
              }
              seen.add(importer);
              if (startupRoot.test(importer)) {
                return `worker-required-${createHash("sha256")
                  .update(
                    JSON.stringify(
                      info.dynamicImporters.toSorted((left, right) =>
                        left < right ? -1 : left > right ? 1 : 0,
                      ),
                    ),
                  )
                  .digest("hex")}`;
              }
              pending.push(...(context.getModuleInfo(importer)?.importers ?? []));
            }
          }
          return `worker-lazy-${createHash("sha256").update(id).digest("hex")}`;
        },
        includeDependenciesRecursively: false,
      },
      {
        name: "worker-bootstrap",
        test: /(?:^|[\\/])src[\\/]worker[\\/]worker-deploy-entry\.ts$/u,
      },
      {
        name: "worker-turn",
        test: /(?:^|[\\/])src[\\/]worker[\\/](?:embedded-agent|inference-stream)\.runtime\.ts$/u,
      },
    ],
  };
}
