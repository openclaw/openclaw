import { createSubsystemLogger } from "openclaw/plugin-sdk/logging-core";
import { sleepWithAbort } from "openclaw/plugin-sdk/retry-runtime";
/**
 * Extension relay lifecycle: one owned listener or authenticated borrowed lease
 * per extension-driver profile in the browser control runtime.
 */
import { extractErrorCode } from "openclaw/plugin-sdk/security-runtime";
import { resolveProfile, type ResolvedBrowserProfile } from "../config.js";
import {
  getProfileLifecycle,
  getOrCreateProfileRuntime,
  isBrowserRuntimeRunning,
  waitForProfileOperation,
  withProfileOperationLease,
} from "../server-context.lifecycle.js";
import type { BrowserServerState, ProfileRuntimeState } from "../server-context.types.js";
import { browserRelayV2DeadlineDelay, effectiveBrowserRelayAuthRelease } from "./auth-release.js";
import { reconcileExtensionRelayOwner, relayOwnerPolicyMatches } from "./owner-reconcile.js";
import { registerBorrowedRelayCdpAccess, type ExtensionRelayResource } from "./relay-access.js";
import { startExtensionRelayServer } from "./relay-server.js";

const log = createSubsystemLogger("browser").child("extension-relay");

type PendingRelayEnsure = {
  port: number;
  token: string;
  allowLegacyAuth: boolean;
  promise: Promise<ExtensionRelayResource>;
};

const pendingRelayEnsures = new WeakMap<ProfileRuntimeState, PendingRelayEnsure>();

export const EXTENSION_PAIRING_HINT =
  "Run `openclaw browser extension install`, load the printed unpacked directory once, and wait for automatic setup.";

function applyInternalRelayToken(
  state: BrowserServerState,
  profileName: string,
  internalToken: string | null,
): ResolvedBrowserProfile | null {
  const tokens = { ...state.resolved.extensionRelayInternalTokens };
  if (internalToken) {
    tokens[profileName] = internalToken;
  } else {
    delete tokens[profileName];
  }
  state.resolved = { ...state.resolved, extensionRelayInternalTokens: tokens };
  const resolved = resolveProfile(state.resolved, profileName);
  const runtime = state.profiles.get(profileName);
  if (resolved?.driver === "extension" && runtime?.profile.driver === "extension") {
    Object.assign(runtime.profile, resolved);
  }
  return resolved;
}

/**
 * Reconcile each profile's relay against its current port, host key, and auth policy.
 * Key rotation and config changes retire the old relay before binding its replacement.
 */
export async function ensureExtensionRelayForProfile(
  state: BrowserServerState,
  profile: ResolvedBrowserProfile,
  signal?: AbortSignal,
): Promise<ExtensionRelayResource> {
  signal?.throwIfAborted();
  if (!isBrowserRuntimeRunning(state)) {
    throw new Error("Browser runtime is stopping");
  }
  // The host-local HMAC key can rotate while Browser control stays up.
  // Resolve one canonical desired profile after adopting the live key.
  const { ensureExtensionRelayToken } = await import("./relay-auth.js");
  const token = await ensureExtensionRelayToken();
  if (state.resolved.extensionRelayToken !== token) {
    state.resolved = { ...state.resolved, extensionRelayToken: token };
  }
  const desiredProfile = resolveProfile(state.resolved, profile.name);
  if (
    profile.driver !== "extension" ||
    desiredProfile?.driver !== "extension" ||
    desiredProfile.cdpPort !== profile.cdpPort
  ) {
    throw new Error(`Extension relay profile "${profile.name}" changed during startup.`);
  }
  // Keep the active request's shared profile object aligned with the relay.
  Object.assign(profile, desiredProfile);

  const runtime = getOrCreateProfileRuntime(state, desiredProfile);
  if (
    runtime.profile !== profile &&
    runtime.profile.driver === "extension" &&
    runtime.profile.cdpPort === desiredProfile.cdpPort
  ) {
    Object.assign(runtime.profile, desiredProfile);
  }
  const pending = pendingRelayEnsures.get(runtime);
  if (
    pending &&
    (pending.port !== desiredProfile.cdpPort ||
      pending.token !== token ||
      pending.allowLegacyAuth !== state.resolved.extensionRelay.allowLegacyAuth)
  ) {
    // A changed startup request can retry after the current attempt settles.
    throw new Error(`Extension relay profile "${profile.name}" changed during startup.`);
  }

  const promise =
    pending?.promise ?? ensureDesiredRelay({ state, runtime, profile: desiredProfile, token });
  if (!pending) {
    pendingRelayEnsures.set(runtime, {
      port: desiredProfile.cdpPort,
      token,
      allowLegacyAuth: state.resolved.extensionRelay.allowLegacyAuth,
      promise,
    });
    const settlePending = () => {
      pendingRelayEnsures.delete(runtime);
    };
    void promise.then(settlePending, settlePending);
  }
  const handle = await waitForProfileOperation(promise, signal);
  const current = resolveProfile(state.resolved, profile.name);
  if (current) {
    Object.assign(profile, current);
  }
  return handle;
}

async function ensureDesiredRelay(params: {
  state: BrowserServerState;
  runtime: ProfileRuntimeState;
  profile: ResolvedBrowserProfile;
  token: string;
}): Promise<ExtensionRelayResource> {
  const { state, runtime, profile, token } = params;
  return await withProfileOperationLease({
    state,
    runtime,
    ownership: "lifecycle",
    run: async (signal) => {
      const map = (state.extensionRelays ??= new Map());
      const actor = getProfileLifecycle(runtime);
      const existing = map.get(profile.name);
      if (existing) {
        let matches =
          !existing.retired &&
          existing.port === profile.cdpPort &&
          existing.token === token &&
          existing.allowLegacyAuth === state.resolved.extensionRelay.allowLegacyAuth;
        if (matches && existing.ownership === "borrowed" && existing.client.connected) {
          try {
            // Reuse requires a response; an unread retirement notice can invalidate a live socket.
            const status = await existing.client.status();
            existing.authStatus = status;
            matches = relayOwnerPolicyMatches(status, existing.allowLegacyAuth);
          } catch (error) {
            if (existing.client.connected && !existing.retired) {
              throw error;
            }
          }
          matches &&= !existing.retired;
        }
        if (matches && (existing.ownership !== "borrowed" || existing.client.connected)) {
          const current = applyInternalRelayToken(
            state,
            profile.name,
            existing.ownership === "borrowed" ? null : existing.internalToken,
          );
          if (current) {
            Object.assign(profile, current);
          }
          return existing;
        }
        // Never drop the exact old handle until close succeeds; shutdown can retry it.
        actor.cleanupRelays.add(existing);
        await existing.close();
        actor.cleanupRelays.delete(existing);
        if (map.get(profile.name) === existing) {
          map.delete(profile.name);
        }
        applyInternalRelayToken(state, profile.name, null);
      }
      let handle: ExtensionRelayResource | undefined;
      try {
        const start = async () => {
          try {
            return await startExtensionRelayServer({
              port: profile.cdpPort,
              profileName: profile.name,
              token,
              allowLegacyAuth: state.resolved.extensionRelay.allowLegacyAuth,
            });
          } catch (error) {
            if (extractErrorCode(error) !== "EADDRINUSE") {
              throw error;
            }
            return undefined;
          }
        };
        handle = await start();
        if (!handle) {
          const owner = await reconcileExtensionRelayOwner({
            port: profile.cdpPort,
            profile: profile.name,
            token,
            allowLegacyAuth: state.resolved.extensionRelay.allowLegacyAuth,
            signal,
          });
          if (!owner) {
            const deadline = Date.now() + 5_000;
            do {
              handle = await start();
              if (handle) {
                break;
              }
              await sleepWithAbort(25, signal);
            } while (Date.now() < deadline);
            if (!handle) {
              throw new Error("The previous relay owner has not released its listener");
            }
          } else {
            const { client, status } = owner;
            let unregister = () => {};
            let expiryTimer: NodeJS.Timeout | undefined;
            let expired = false;
            const borrowedHandle: import("./relay-access.js").BorrowedRelayAccess = {
              ownership: "borrowed",
              port: profile.cdpPort,
              token,
              allowLegacyAuth: state.resolved.extensionRelay.allowLegacyAuth,
              authStatus: status,
              get retired() {
                return expired || !relayOwnerPolicyMatches(this.authStatus, this.allowLegacyAuth);
              },
              client,
              close: async () => {
                if (expiryTimer) {
                  clearTimeout(expiryTimer);
                }
                await client.close();
                unregister();
              },
            };
            handle = borrowedHandle;
            actor.cleanupRelays.add(handle);
            const armExpiry = () => {
              const delay = browserRelayV2DeadlineDelay();
              if (delay === null || borrowedHandle.authStatus.minimumAuthVersion === 3) {
                return;
              }
              expiryTimer = setTimeout(() => {
                expiryTimer = undefined;
                if (effectiveBrowserRelayAuthRelease().minimumAuthVersion === 2) {
                  armExpiry();
                  return;
                }
                expired = true;
                void ensureExtensionRelayForProfile(state, profile).catch((error: unknown) =>
                  log.warn("Relay authentication cutover failed: " + String(error)),
                );
              }, delay).unref();
            };
            armExpiry();
            const borrowed = handle;
            const assertCurrent = () => {
              if (
                borrowed.retired ||
                map.get(profile.name) !== borrowed ||
                state.profiles.get(profile.name) !== runtime ||
                actor.transitionReason ||
                actor.terminal ||
                actor.cleanupRelays.has(borrowed) ||
                state.resolved.extensionRelayToken !== token ||
                resolveProfile(state.resolved, profile.name)?.cdpPort !== borrowed.port
              ) {
                throw new Error("Borrowed relay profile lease was superseded");
              }
            };
            client.adoptProfileLease(assertCurrent);
            unregister = registerBorrowedRelayCdpAccess(
              `http://127.0.0.1:${profile.cdpPort}`,
              borrowed,
            );
          }
        }
        actor.cleanupRelays.add(handle);
        signal.throwIfAborted();
        const currentProfile = resolveProfile(state.resolved, profile.name);
        if (
          state.profiles.get(profile.name) !== runtime ||
          currentProfile?.driver !== "extension" ||
          currentProfile.cdpPort !== profile.cdpPort ||
          state.resolved.extensionRelayToken !== token
        ) {
          throw new Error(`Extension relay profile "${profile.name}" changed during startup.`);
        }
        map.set(profile.name, handle);
        const currentWithInternalAuth = applyInternalRelayToken(
          state,
          profile.name,
          handle.ownership === "borrowed" ? null : handle.internalToken,
        );
        if (!currentWithInternalAuth) {
          throw new Error(`Extension relay profile "${profile.name}" disappeared during startup.`);
        }
        Object.assign(profile, currentWithInternalAuth);
        actor.cleanupRelays.delete(handle);
        log.info(
          `extension relay for profile "${profile.name}" listening on 127.0.0.1:${handle.port}`,
        );
        return handle;
      } catch (err) {
        if (handle) {
          try {
            await handle.close();
            actor.cleanupRelays.delete(handle);
          } catch (closeError) {
            actor.blockedReason = "extension relay cleanup failed";
            throw closeError;
          }
        }
        throw err;
      }
    },
  });
}

/** Start configured relays before browser requests; individual failures leave Browser control up. */
export async function startConfiguredExtensionRelays(state: BrowserServerState): Promise<void> {
  for (const [name, profile] of Object.entries(state.resolved.profiles)) {
    if (profile.driver !== "extension") {
      continue;
    }
    const resolved = resolveProfile(state.resolved, name);
    if (!resolved) {
      continue;
    }
    try {
      await ensureExtensionRelayForProfile(state, resolved);
    } catch (err) {
      log.warn(`extension relay for profile "${name}" failed to start: ${String(err)}`);
    }
  }
}

/** Stop every running relay (runtime shutdown). */
export async function stopExtensionRelays(state: BrowserServerState): Promise<void> {
  const map = state.extensionRelays;
  if (!map) {
    return;
  }
  let firstError: Error | undefined;
  for (const [name, handle] of map) {
    try {
      await handle.close();
      if (map.get(name) === handle) {
        map.delete(name);
      }
      applyInternalRelayToken(state, name, null);
    } catch (err) {
      log.warn(`extension relay for profile "${name}" failed to stop: ${String(err)}`);
      firstError ??=
        err instanceof Error ? err : new Error("Extension relay cleanup failed.", { cause: err });
    }
  }
  if (firstError) {
    throw firstError;
  }
}
