import diagnosticsChannel from "node:diagnostics_channel";
import { syncBuiltinESMExports } from "node:module";

const RETAINED_CHANNELS = Symbol.for("openclaw.retainedBunDiagnosticsChannels");
const shared = globalThis as typeof globalThis & { [RETAINED_CHANNELS]?: Set<object> };

if (process.versions.bun && !shared[RETAINED_CHANNELS]) {
  const retained = new Set<object>();
  shared[RETAINED_CHANNELS] = retained;
  const { channel, tracingChannel } = diagnosticsChannel;
  const retain = <T extends object>(created: T): T => {
    retained.add(created);
    return created;
  };
  Object.assign(diagnosticsChannel, {
    channel: (...args: Parameters<typeof channel>) => retain(channel(...args)),
    tracingChannel: (...args: Parameters<typeof tracingChannel>) => retain(tracingChannel(...args)),
  });
  syncBuiltinESMExports();
}
