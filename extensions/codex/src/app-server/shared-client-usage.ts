import { resolveDefaultAgentDir } from "openclaw/plugin-sdk/agent-harness-registration";
import { prepareCodexAppServerAuthBinding } from "./auth-binding.js";
import {
  resolveCodexAppServerAuthProfileIdForAgent,
  resolveCodexAppServerAuthProfileStore,
} from "./auth-profile.js";
import { CODEX_CONTROL_METHODS } from "./capabilities.js";
import {
  codexAppServerStartOptionsKey,
  resolveCodexAppServerRuntimeOptions,
} from "./config-runtime.js";
import { readRecentCodexRateLimits, rememberCodexRateLimitsRead } from "./rate-limit-cache.js";
import { createSharedCodexAppServerClientKeyResolver } from "./shared-client-key.js";
import { getSharedCodexAppServerClientState } from "./shared-client-lifecycle.js";
import {
  captureSharedClientRegistration,
  prepareCodexAppServerClient,
  type CodexAppServerClientOptions,
} from "./shared-client.js";
import { withAbortableTimeout } from "./timeout.js";

export async function readSharedCodexAppServerUsage(
  options: CodexAppServerClientOptions & { timeoutMs: number; requireResetCredits?: boolean },
  maxAgeMs: number,
) {
  const state = getSharedCodexAppServerClientState();
  if (maxAgeMs <= 0 || state.clients.size === 0) {
    return undefined;
  }
  const deadline = performance.now() + options.timeoutMs;
  const { abandonSignal } = options;
  const match = await withAbortableTimeout({
    timeoutMs: options.timeoutMs,
    signal: abandonSignal,
    timeoutMessage: "codex app-server usage read timed out",
    promise: findMatchingSharedUsageClient(options),
  });
  if (!match) {
    return undefined;
  }
  const { client, accountEmail, assertCurrent } = match;
  const isRegistered = captureSharedClientRegistration(client);
  if (!isRegistered()) {
    return undefined;
  }
  let rateLimits = readRecentCodexRateLimits(client, maxAgeMs, {
    requireAccountRead: options.requireResetCredits,
  });
  if (rateLimits === undefined && options.requireResetCredits) {
    rateLimits = readRecentCodexRateLimits(client, maxAgeMs);
    const refreshTimeoutMs = Math.min(deadline - performance.now() - 250, 2_000);
    if (rateLimits !== undefined && refreshTimeoutMs > 0) {
      abandonSignal?.throwIfAborted();
      const refreshed = await client
        .request(CODEX_CONTROL_METHODS.rateLimits, undefined, {
          timeoutMs: refreshTimeoutMs,
          signal: abandonSignal,
          assertCurrent: () => {
            assertCurrent();
            if (!isRegistered()) {
              throw new Error("Codex app-server usage client is no longer registered");
            }
          },
        })
        .catch(() => undefined);
      abandonSignal?.throwIfAborted();
      assertCurrent();
      if (!isRegistered()) {
        return undefined;
      }
      if (refreshed !== undefined) {
        rememberCodexRateLimitsRead(client, refreshed);
        rateLimits = refreshed;
      }
    }
  }
  return rateLimits === undefined
    ? undefined
    : { rateLimits, ...(accountEmail ? { accountEmail } : {}) };
}

async function findMatchingSharedUsageClient(options: CodexAppServerClientOptions) {
  const prepared = options.preparedAuth;
  if (prepared?.kind === "api-key") {
    return undefined;
  }
  const state = getSharedCodexAppServerClientState();
  const startOptions =
    options.startOptions ??
    resolveCodexAppServerRuntimeOptions({ pluginConfig: options.pluginConfig }).start;
  if (startOptions.homeScope === "user" || options.authProfileId === null) {
    return undefined;
  }
  const agentDir = options.agentDir ?? resolveDefaultAgentDir(options.config ?? {});
  const startKey = codexAppServerStartOptionsKey(startOptions);
  if (
    ![...state.clients.values()].some(({ client, ready, closeWhenIdle }) => {
      const metadata = client && state.startMetadata.get(client);
      return (
        ready &&
        !closeWhenIdle &&
        metadata?.agentDir === agentDir &&
        codexAppServerStartOptionsKey(metadata.requestedStartOptions) === startKey
      );
    })
  ) {
    return undefined;
  }
  const store =
    prepared?.store ??
    (await resolveCodexAppServerAuthProfileStore({
      ...options,
      authProfileId: options.authProfileId ?? undefined,
      agentDir,
    }));
  const profileId =
    prepared?.profileId ??
    (await resolveCodexAppServerAuthProfileIdForAgent({
      ...options,
      authProfileId: options.authProfileId ?? undefined,
      agentDir,
      authProfileStore: store,
    }));
  if (!profileId || !store) {
    return undefined;
  }
  const binding = await prepareCodexAppServerAuthBinding({
    authProfileId: profileId,
    authProfileStore: store,
    agentDir,
    config: options.config ?? {},
  });
  if (!binding) {
    return undefined;
  }
  const { context, assertCurrent: assertClientCurrent } = await prepareCodexAppServerClient({
    ...options,
    agentDir,
    authProfileId: undefined,
    preparedAuth: { kind: "profile", profileId, store: binding.authProfileStore },
    authBindingFingerprint: binding.fingerprint,
  });
  const assertCurrent = () => {
    assertClientCurrent();
    options.assertCurrent?.();
  };
  assertCurrent();
  const keyFor = createSharedCodexAppServerClientKeyResolver({
    ...context,
    authBindingFingerprint: binding.fingerprint,
  });
  const entry = state.clients.get(keyFor(context.startOptions));
  const client = entry?.client;
  if (!entry?.ready || !client) {
    return undefined;
  }
  return { client, accountEmail: store.profiles[profileId]?.email, assertCurrent };
}
