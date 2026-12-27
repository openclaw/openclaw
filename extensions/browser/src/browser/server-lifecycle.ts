import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import { stopOpenClawChrome } from "./chrome.js";
import type { BrowserServerState } from "./server-context.js";
import { beginProfileTransition } from "./server-context.lifecycle.js";

const PROFILE_SHUTDOWN_GRACE_MS = 5_000;

export async function stopKnownBrowserProfiles(params: {
  current: BrowserServerState;
  closeSharedAdapters: boolean;
  onWarn: (message: string) => void;
}) {
  const shutdownGraceMs = resolveTimeoutMs(
    "plugin.browser.profile-shutdown",
    PROFILE_SHUTDOWN_GRACE_MS,
  );
  const drains = [...params.current.profiles.values()].map(async (runtime) => {
    const drain = beginProfileTransition({
      state: params.current,
      runtime,
      reason: "Browser runtime shutdown",
      closeSharedAdapters: params.closeSharedAdapters,
    });
    if (await raceWithTimeout(drain, shutdownGraceMs, () => null, { ref: false })) {
      return;
    }
    if (runtime.running) {
      await stopOpenClawChrome(runtime.running);
      if (await raceWithTimeout(drain, shutdownGraceMs, () => null, { ref: false })) {
        return;
      }
    }
    throw new Error(`Browser profile "${runtime.profile.name}" shutdown timed out.`);
  });
  const settled = await Promise.allSettled(drains);
  const failed = settled.find((result) => result.status === "rejected");
  if (failed?.status === "rejected") {
    params.onWarn(`openclaw browser stop failed: ${String(failed.reason)}`);
    throw failed.reason;
  }
}
