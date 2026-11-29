// `openclaw update plugins`: maintenance with this release's code. Prepared updates
// run it after the candidate is serving, before reloading the changed plugins.
import { addAbortListener } from "node:events";
import { preparePostCorePluginConfig } from "../cli/update-cli/update-command-config.js";
import type { PostCorePluginUpdateResult } from "../cli/update-cli/update-command-plugins-internals.js";
import { updatePluginsAfterCoreUpdate } from "../cli/update-cli/update-command-plugins.js";
import { resolveOpenClawPackageRoot } from "../infra/openclaw-root.js";
import { createProcessSignalBridge } from "../infra/process-signal-bridge.js";
import type { UpdateChannel } from "../infra/update-channels.js";
import { loadInstalledPluginIndexInstallRecords } from "../plugins/installed-plugin-index-records.js";
import { withPluginLifecycleLease } from "../plugins/plugin-lifecycle-lease.js";
import { withCommandProcessScope } from "../process/exec-spawn.js";
import { createNonExitingRuntime } from "../runtime.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";

export async function maintainPlugins(opts: {
  channel: UpdateChannel;
  timeoutMs: number;
  acceptCapabilities: boolean;
}): Promise<PostCorePluginUpdateResult> {
  const root = await resolveOpenClawPackageRoot({
    moduleUrl: import.meta.url,
    argv1: process.argv[1],
    cwd: process.cwd(),
  });
  if (!root) {
    throw new Error("This release's package root was not found.");
  }
  const stop = createProcessSignalBridge("until-dispose");
  const cliSignal = getAsyncWorkSignal();
  const signal = cliSignal ? AbortSignal.any([cliSignal, stop.signal]) : stop.signal;
  // The same release command also runs for already-current updates and downgrades.
  const bootMaintenance = process.env.OPENCLAW_PLUGIN_MAINTENANCE_BOOT === "1";
  delete process.env.OPENCLAW_PLUGIN_MAINTENANCE_BOOT;
  const parentStdin =
    process.platform === "win32" && process.env.OPENCLAW_PLUGIN_MAINTENANCE_STDIN === "1"
      ? process.stdin
      : undefined;
  if (parentStdin) {
    delete process.env.OPENCLAW_PLUGIN_MAINTENANCE_STDIN;
    parentStdin.once("end", stop.abort).resume();
  }
  try {
    const waiting = new AbortController();
    using stopWaiting = addAbortListener(signal, () => waiting.abort(signal.reason));
    return await withCommandProcessScope(
      () =>
        withPluginLifecycleLease({ signal: waiting.signal }, async () => {
          // Stop waiting for a lease, but keep the acquired owner live through rollback.
          stopWaiting[Symbol.dispose]();
          signal.throwIfAborted();
          return updatePluginsAfterCoreUpdate({
            root,
            channel: opts.channel,
            ...(await preparePostCorePluginConfig({ requestedChannel: null })),
            json: true,
            acceptCapabilities: opts.acceptCapabilities,
            timeoutMs: opts.timeoutMs,
            pluginInstallRecords: await loadInstalledPluginIndexInstallRecords(),
            signal,
            bootMaintenance,
            runtime: createNonExitingRuntime(),
          });
        }),
      signal,
    );
  } finally {
    parentStdin?.off("end", stop.abort).destroy();
    stop.dispose();
  }
}
