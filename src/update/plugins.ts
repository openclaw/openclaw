import { preparePostCorePluginConfig } from "../cli/update-cli/update-command-config.js";
import { createPostCorePluginUpdateResult } from "../cli/update-cli/update-command-plugins-internals.js";
import { updatePluginsAfterCoreUpdate } from "../cli/update-cli/update-command-plugins.js";
import { resolveOpenClawPackageRoot } from "../infra/openclaw-root.js";
import type { UpdateChannel } from "../infra/update-channels.js";
import { pluginIndexWriteLeaseOptions } from "../plugins/plugin-lifecycle-lease-identity.js";
import { withPluginLifecycleLease } from "../plugins/plugin-lifecycle-lease.js";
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
  const root = await resolveOpenClawPackageRoot({ moduleUrl: import.meta.url });
  if (!root) {
    throw new Error("This release's package root was not found.");
  }
  const signal = getAsyncWorkSignal();
  return await withCommandProcessScope(async (stop) => {
    bootInput?.once("end", stop).resume();
    try {
      return await withPluginLifecycleLease(pluginIndexWriteLeaseOptions, async () =>
        updatePluginsAfterCoreUpdate({
          ...opts,
          root,
          assertCurrent: () => signal?.throwIfAborted(),
          ...(await preparePostCorePluginConfig({ requestedChannel: null })),
          json: true,
          runtime: createNonExitingRuntime(),
        }),
      );
    } finally {
      bootInput?.off("end", stop).pause();
    }
  }, signal);
}
