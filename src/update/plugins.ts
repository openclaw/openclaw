// `openclaw update plugins`: maintenance with this release's code. Prepared updates
// run it after the candidate is serving, before reloading the changed plugins.
import { preparePostCorePluginConfig } from "../cli/update-cli/update-command-config.js";
import { createPostCorePluginUpdateResult } from "../cli/update-cli/update-command-plugins-internals.js";
import { updatePluginsAfterCoreUpdate } from "../cli/update-cli/update-command-plugins.js";
import { resolveOpenClawPackageRoot } from "../infra/openclaw-root.js";
import type { UpdateChannel } from "../infra/update-channels.js";
import { loadInstalledPluginIndexInstallRecords } from "../plugins/installed-plugin-index-records.js";
import { withCommandProcessScope } from "../process/exec-spawn.js";
import { createNonExitingRuntime } from "../runtime.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "../state/openclaw-state-db-contract.js";
import { withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync } from "../state/openclaw-state-db-readonly.js";
import { readStateSchemaContentVersion } from "../state/openclaw-state-db-schema-version.js";
import { readTrial } from "./store.js";

export async function maintainPlugins(
  opts: {
    channel: UpdateChannel;
    timeoutMs: number;
    acceptCapabilities: boolean;
  },
  bootInput?: NodeJS.ReadableStream,
) {
  // Older updaters can invoke the candidate before publishing their trial.
  // Even acquiring the plugin lease would migrate the still-serving store.
  const schemaVersion = await withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync(
    ({ db }) => readStateSchemaContentVersion(db),
  );
  if (schemaVersion !== undefined && schemaVersion < OPENCLAW_STATE_SCHEMA_VERSION) {
    const phase = (await readTrial())?.phase;
    if (phase !== "pending" && phase !== "trial" && phase !== "restoring") {
      return createPostCorePluginUpdateResult({
        status: "warning",
        warnings: [
          {
            reason: "state-schema-older",
            message:
              "Plugin maintenance deferred: the serving state schema is older. The activated build will converge plugins after readiness.",
            guidance: [],
          },
        ],
      });
    }
  }
  const root = await resolveOpenClawPackageRoot({
    moduleUrl: import.meta.url,
    argv1: process.argv[1],
    cwd: process.cwd(),
  });
  if (!root) {
    throw new Error("This release's package root was not found.");
  }
  const signal = getAsyncWorkSignal();
  return await withCommandProcessScope(async (stop) => {
    bootInput?.once("end", stop).resume();
    try {
      return await updatePluginsAfterCoreUpdate({
        ...opts,
        root,
        assertCurrent: () => signal?.throwIfAborted(),
        ...(await preparePostCorePluginConfig({ requestedChannel: null })),
        json: true,
        pluginInstallRecords: await loadInstalledPluginIndexInstallRecords(),
        runtime: createNonExitingRuntime(),
      });
    } finally {
      bootInput?.off("end", stop).pause();
    }
  }, signal);
}
