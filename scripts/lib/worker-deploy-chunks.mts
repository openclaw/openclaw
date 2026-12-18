import { createHash } from "node:crypto";
import type { TsdownPlugin, UserConfig } from "tsdown";

type OutputOptions = Exclude<NonNullable<UserConfig["outputOptions"]>, Function>;
type CodeSplitting = Exclude<OutputOptions["codeSplitting"], boolean | undefined>;

export function createWorkerDeployChunking(): {
  codeSplitting: CodeSplitting;
  plugin: TsdownPlugin;
} {
  const requiredGroups: Array<{ bootstrap: boolean; sqlite: boolean; members: Set<string> }> = [];
  const startupRoot =
    /(?:^|[\\/])src[\\/]worker[\\/](?:worker-deploy-entry|(?:embedded-agent|inference-stream)\.runtime)\.ts$/u;
  const sqlite = new Set<string>();
  const bootstrap = new Set<string>();
  const turn = new Set<string>();
  return {
    plugin: {
      name: "openclaw:worker-startup-chunks",
      buildStart() {
        requiredGroups.length = 0;
        sqlite.clear();
        bootstrap.clear();
        turn.clear();
      },
      buildEnd(error) {
        if (error) {
          return;
        }
        for (const id of this.getModuleIds()) {
          if (id.endsWith("worker-deploy-sqlite-store.ts")) {
            sqlite.add(id);
          }
          if (startupRoot.test(id)) {
            (id.endsWith("worker-deploy-entry.ts") ? bootstrap : turn).add(id);
          }
        }
        for (const roots of [sqlite, bootstrap, turn]) {
          for (const id of roots) {
            for (const dep of this.getModuleInfo(id)?.importedIds ?? []) {
              roots.add(dep);
            }
          }
        }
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
            if (!startupRoot.test(id)) {
              const atSqlite = sqlite.has(id);
              const atBootstrap = bootstrap.has(id);
              if (atBootstrap || turn.has(id)) {
                let groupIndex = requiredGroups.findIndex((group) => {
                  if (group.sqlite !== atSqlite || group.bootstrap !== atBootstrap) {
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
                  requiredGroups.push({
                    sqlite: atSqlite,
                    bootstrap: atBootstrap,
                    members: new Set(),
                  });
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
          name: "sqlite-schema",
          test: /(?:^|[\\/])src[\\/]state[\\/]openclaw-state-db\.ts$/u,
          includeDependenciesRecursively: false,
        },
        {
          name: "sqlite-backend",
          test: /(?:^|[\\/])src[\\/]state[\\/]openclaw-state\.worker\.ts$/u,
          includeDependenciesRecursively: false,
        },
        {
          debugName: "sqlite-shared",
          name: (id) => {
            if (!sqlite.has(id)) {
              return null;
            }
            if (bootstrap.has(id)) {
              return "sqlite-shared-bootstrap";
            }
            return turn.has(id) ? "sqlite-shared-turn" : null;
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
    },
  };
}
