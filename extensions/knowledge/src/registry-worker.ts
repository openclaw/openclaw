import type { SqliteWorkerBackend } from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { usePluginFilesLocation, type PluginFilesLocation } from "./plugin-files.js";
import type { RegistryOperations } from "./registry-host.js";
import { StoreRegistry, type RegistrySnapshot } from "./store-registry.js";

export function createSqliteWorkerBackend(input: {
  files: PluginFilesLocation;
  stateRoot: string;
}): SqliteWorkerBackend<RegistryOperations> {
  usePluginFilesLocation(input.files);
  const registry = new StoreRegistry(input.stateRoot);
  const published = (snapshot: RegistrySnapshot) => ({ value: snapshot, snapshot });
  return {
    execute(command) {
      switch (command.type) {
        case "snapshot":
          return published(registry.snapshot(...command.input));
        case "provision":
          return published(registry.provision(...command.input));
        case "adopt":
          return published(registry.adopt(...command.input));
        case "reconcile":
          return published(registry.reconcile(...command.input));
        case "begin":
          return published(registry.begin(...command.input));
        case "settle":
          return published(registry.settle(...command.input));
        case "label":
          return published(registry.label(...command.input));
        case "grant": {
          const value = registry.grant(...command.input);
          return { value, snapshot: value.snapshot };
        }
        case "operation":
          return { value: registry.operation(...command.input) };
        case "maintenance":
          return { value: registry.maintenance(...command.input) };
      }
      throw new Error("Unknown Knowledge registry operation");
    },
    close: () => registry.close(),
  };
}
