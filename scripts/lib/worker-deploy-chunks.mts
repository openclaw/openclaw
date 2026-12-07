import { createHash } from "node:crypto";
import type { TsdownPlugin, UserConfig } from "tsdown";

type OutputOptions = Exclude<NonNullable<UserConfig["outputOptions"]>, Function>;
type CodeSplitting = Exclude<OutputOptions["codeSplitting"], boolean | undefined>;

export function createWorkerDeployChunking(): {
  codeSplitting: CodeSplitting;
  plugin: TsdownPlugin;
} {
  const requiredGroups: Array<{ phase: number; members: Set<string> }> = [];
  const startupRoot =
    /(?:^|[\\/])src[\\/]worker[\\/](?:worker-deploy-entry|worker-command\.runtime|(?:embedded-agent|inference-stream)\.runtime)\.ts$/u;
  return {
    plugin: {
      name: "openclaw:worker-startup-chunks",
      buildStart() {
        requiredGroups.length = 0;
      },
    },
    codeSplitting: {
      groups: [
        {
          debugName: "worker-lazy",
          name: (id, context) => {
            const info = context.getModuleInfo(id);
            if (!info?.dynamicImporters.length) {
              return null;
            }
            // Share files only within a startup phase, without collapsing dynamic edges.
            // Turn-only code must stay out of hello.
            if (!startupRoot.test(id)) {
              const seen = new Set<string>();
              const pending = [...info.importers];
              let required = false;
              let phase = 2;
              for (const importer of pending) {
                if (seen.has(importer)) {
                  continue;
                }
                seen.add(importer);
                if (startupRoot.test(importer)) {
                  required = true;
                  phase = Math.min(
                    phase,
                    importer.endsWith("worker-deploy-entry.ts")
                      ? 0
                      : importer.endsWith("worker-command.runtime.ts")
                        ? 1
                        : 2,
                  );
                  continue;
                }
                pending.push(...(context.getModuleInfo(importer)?.importers ?? []));
              }
              if (required) {
                let groupIndex = requiredGroups.findIndex((group) => {
                  if (group.phase !== phase) {
                    return false;
                  }
                  for (const member of group.members) {
                    if (
                      info.dynamicImporters.includes(member) ||
                      context.getModuleInfo(member)?.dynamicImporters.includes(id)
                    ) {
                      return false;
                    }
                  }
                  return true;
                });
                if (groupIndex < 0) {
                  groupIndex = requiredGroups.length;
                  requiredGroups.push({ phase, members: new Set() });
                }
                requiredGroups[groupIndex]!.members.add(id);
                return `worker-required-${groupIndex}`;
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
          name: "worker-command",
          test: /(?:^|[\\/])src[\\/]worker[\\/]worker-command\.runtime\.ts$/u,
        },
        {
          name: "worker-turn",
          test: /(?:^|[\\/])src[\\/]worker[\\/](?:embedded-agent|inference-stream)\.runtime\.ts$/u,
        },
      ],
    },
  };
}
