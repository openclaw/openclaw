import { observeSessionControllerProtectionReleases } from "../../sessions/session-controller.lifecycle.js";
import { registerOpenClawAgentDatabaseAsyncResource } from "../../state/openclaw-agent-db-resources.js";
import {
  captureOpenClawDatabaseMaintenanceResource,
  getOpenClawDatabaseMaintenanceScope,
} from "../../state/openclaw-state-db-async-lifecycle.js";

/** Keep all aliases and protection subscriptions under the same maintenance owner. */
export function createSessionEntryMaintenanceRegistrations(params: {
  agentId: string;
  retire: () => void;
  close: () => Promise<void>;
  onProtectionReleased: () => void;
}) {
  const scope = getOpenClawDatabaseMaintenanceScope();
  const storePaths = new Set<string>();
  const databasePaths = new Set<string>();
  const releases: Array<() => void> = [];
  let maintenanceResource:
    | ReturnType<typeof captureOpenClawDatabaseMaintenanceResource>
    | undefined;
  const add = (release: () => void) => {
    releases.push(release);
  };
  const registerDatabasePath = (path: string) => {
    if (databasePaths.has(path)) {
      return;
    }
    const release = registerOpenClawAgentDatabaseAsyncResource({
      agentId: params.agentId,
      path,
      revoke: params.retire,
      close: params.close,
    });
    add(release);
    if (scope) {
      maintenanceResource ??= captureOpenClawDatabaseMaintenanceResource(release, scope);
    }
    databasePaths.add(path);
  };
  return {
    storePaths,
    add,
    close: () => releases.forEach((release) => release()),
    registerDatabasePath,
    hasDatabasePath: (path: string) => databasePaths.has(path),
    registerPaths(this: void, databasePath: string, storePath: string) {
      registerDatabasePath(databasePath);
      if (!storePaths.has(storePath)) {
        add(observeSessionControllerProtectionReleases(storePath, params.onProtectionReleased));
        storePaths.add(storePath);
      }
    },
    get maintenanceResource() {
      return maintenanceResource;
    },
  };
}
