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
          // A dynamic target also needed statically by startup can join its owner's chunk.
          // Keep the actual turn roots and optional imports separate.
          if (!startupRoot.test(id)) {
            const seen = new Set<string>();
            const pending = [...info.importers];
            for (const importer of pending) {
              if (seen.has(importer)) {
                continue;
              }
              seen.add(importer);
              if (startupRoot.test(importer)) {
                return null;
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
