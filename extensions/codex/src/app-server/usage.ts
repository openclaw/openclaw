import { CODEX_APP_SERVER_AUTH_MARKER } from "openclaw/plugin-sdk/agent-runtime";
import type { ProviderFetchUsageSnapshotContext } from "openclaw/plugin-sdk/plugin-entry";
import type { ProviderUsageSnapshot } from "openclaw/plugin-sdk/provider-usage";
import { readCodexPluginConfig, resolveCodexAppServerRuntimeOptions } from "./config.js";
import { ownsCodexAppServerProcess } from "./launch-args.js";
import { buildCodexAppServerUsageSnapshot } from "./rate-limits.js";
import { readCodexAppServerUsage } from "./request.js";

const RESET_CREDITS_OBSERVED_AT_MS = Symbol.for("openclaw.providerUsage.resetCreditsObservedAtMs");

export async function fetchCodexAppServerUsageSnapshot(
  ctx: ProviderFetchUsageSnapshotContext,
  options: {
    pluginConfig?: unknown;
  } = {},
): Promise<ProviderUsageSnapshot | null> {
  if (ctx.token !== CODEX_APP_SERVER_AUTH_MARKER) {
    return null;
  }
  const appServer = resolveCodexAppServerRuntimeOptions({
    pluginConfig: readCodexPluginConfig(
      ctx.config.plugins?.entries?.codex?.config ?? options.pluginConfig,
    ),
    env: ctx.env,
  });
  const ownsProcess =
    appServer.start.homeScope !== "user" && ownsCodexAppServerProcess(appServer.start);
  if (!ownsProcess && ctx.requiredAuthProfileId) {
    return {
      provider: "openai",
      displayName: "OpenAI",
      windows: [],
      authProfileId: undefined,
    };
  }
  const authProfileId = ownsProcess ? ctx.authProfileId : null;
  const usage = await readCodexAppServerUsage({
    timeoutMs: ctx.timeoutMs,
    signal: ctx.signal,
    agentDir: ctx.agentDir,
    ...(authProfileId !== undefined ? { authProfileId } : {}),
    config: ctx.config,
    startOptions: appServer.start,
  });
  const snapshot = buildCodexAppServerUsageSnapshot(usage.rateLimits);
  const accountEmail = (ownsProcess ? ctx.email : undefined) ?? usage.accountEmail;
  const result: ProviderUsageSnapshot = {
    ...snapshot,
    ...(accountEmail && !snapshot.error ? { accountEmail } : {}),
    ...(ctx.authProfileId ? { authProfileId: ownsProcess ? ctx.authProfileId : undefined } : {}),
  };
  if (typeof usage.resetCreditsObservedAtMs === "number") {
    Object.defineProperty(result, RESET_CREDITS_OBSERVED_AT_MS, {
      value: usage.resetCreditsObservedAtMs,
      enumerable: false,
      configurable: true,
    });
  }
  return result;
}
