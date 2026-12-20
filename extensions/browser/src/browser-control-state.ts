import type { Server } from "node:http";
import { setBrowserControlOwner } from "./browser/control-owner.js";
import { BrowserProfileUnavailableError } from "./browser/errors.js";
import { getExtensionRelayModule } from "./browser/extension-relay.runtime.js";
import { createBrowserRuntimeState, stopBrowserRuntime } from "./browser/runtime-lifecycle.js";
import { type BrowserServerState, createBrowserRouteContext } from "./browser/server-context.js";
import { isBrowserRuntimeRunning } from "./browser/server-context.lifecycle.js";

type BrowserControlOwner = "server" | "service";

let state: BrowserServerState | null = null;
let lifecycleTail = Promise.resolve();
let pendingLifecycles = 0;
let pendingStops = 0;

function enqueueBrowserControlLifecycle<T>(run: () => Promise<T>): Promise<T> {
  pendingLifecycles += 1;
  const result = lifecycleTail.then(run, run).finally(() => {
    pendingLifecycles -= 1;
  });
  lifecycleTail = result.then(
    () => {},
    () => {},
  );
  return result;
}

export function withBrowserControlStart<T>(run: () => Promise<T>): Promise<T> {
  if (pendingStops > 0) {
    return Promise.reject(new BrowserProfileUnavailableError("Browser runtime is stopping."));
  }
  return enqueueBrowserControlLifecycle(() => {
    if (state && !isBrowserRuntimeRunning(state)) {
      throw new BrowserProfileUnavailableError("Browser runtime is stopping.");
    }
    return run();
  });
}

export function getBrowserControlState(): BrowserServerState | null {
  return state && isBrowserRuntimeRunning(state) ? state : null;
}

export function hasBrowserControlWork(): boolean {
  return state !== null || pendingLifecycles > 0;
}

export function createBrowserControlContext() {
  return createBrowserRouteContext({
    getState: () => state,
    refreshConfigFromDisk: true,
  });
}

export async function ensureBrowserControlRuntime(params: {
  server?: Server | null;
  port: number;
  resolved: BrowserServerState["resolved"];
}): Promise<BrowserServerState> {
  if (state && !isBrowserRuntimeRunning(state)) {
    throw new BrowserProfileUnavailableError("Browser runtime cleanup must finish before restart.");
  }
  const relay = Object.values(params.resolved.profiles).some((p) => p.driver === "extension")
    ? await getExtensionRelayModule()
    : null;
  if (state) {
    if (params.server) {
      state.server = params.server;
      state.port = params.port;
      state.resolved = { ...params.resolved, controlPort: params.port };
    }
  } else {
    state = await createBrowserRuntimeState({
      server: params.server ?? null,
      port: params.port,
      resolved: params.resolved,
    });
    setBrowserControlOwner(state);
  }
  await relay?.startConfiguredExtensionRelays(state);
  return state;
}

export function stopBrowserControlRuntime(params: {
  requestedBy: BrowserControlOwner;
  closeServer?: boolean;
  onWarn: (message: string) => void;
}): Promise<BrowserServerState | null> {
  pendingStops += 1;
  return enqueueBrowserControlLifecycle(async () => {
    const current = state;
    if (!current) {
      return null;
    }
    if (params.requestedBy === "service" && current.server) {
      return null;
    }
    await stopBrowserRuntime({
      current,
      clearState: () => {
        state = null;
        setBrowserControlOwner(null);
      },
      closeServer: params.closeServer,
      onWarn: params.onWarn,
    });
    return current;
  }).finally(() => {
    pendingStops -= 1;
  });
}
