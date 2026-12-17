import os from "node:os";
import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { DatabasePortProvider } from "./port-descriptor.js";

export const statePortProvider: DatabasePortProvider = {
  id: "state",
  minimumPostgresVersion: 16,
  async loadDescriptor(_owner, version) {
    const { loadStatePortDescriptor } = await import("./state-port-descriptor.js");
    return loadStatePortDescriptor(version);
  },
  matchesSqlite: (tables) =>
    ["schema_meta", "config_machine_state", "audit_events"].every((table) => tables.has(table)),
  resolveRoots(context) {
    return [
      ...resolveStatePortRoots(context),
      ...context.plugins.plugins.flatMap((plugin) =>
        (plugin.backupResources ?? [])
          .filter((resource) => resource.scope === "state" && resource.databaseFamily === "state")
          .map((resource) => path.join(context.stateDir, resource.relativePath)),
      ),
    ];
  },
};

export function resolveStatePortRoots(
  context: Pick<Parameters<DatabasePortProvider["resolveRoots"]>[0], "config" | "stateDir" | "env">,
): string[] {
  const roots = [context.stateDir, path.join(context.stateDir, "voice-calls")];
  for (const id of ["voice-call", "@openclaw/voice-call"]) {
    const store = asOptionalRecord(context.config.plugins?.entries?.[id]?.config)?.store;
    if (typeof store === "string" && store.trim()) {
      roots.push(
        path.resolve(
          store.trim().replace(/^~(?=$|[\\/])/, () => context.env.HOME?.trim() || os.homedir()),
        ),
      );
    }
  }
  return [...new Set(roots.map((root) => path.resolve(root, "state", "openclaw.sqlite")))];
}
