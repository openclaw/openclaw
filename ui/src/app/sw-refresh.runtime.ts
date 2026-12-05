import { raceWithTimeout } from "@openclaw/retry";
import { controlUiWorkerActivationRetires } from "../build-info.ts";
import { listen } from "../lib/reactive/listener.ts";
import { CONTROL_UI_RECOVERY_TIMEOUT_MS, scheduleStaleChunkReload } from "./stale-chunk-reload.ts";

declare global {
  interface Navigator {
    readonly connection?: EventTarget & {
      readonly saveData?: boolean;
      readonly effectiveType?: string;
    };
  }
}

const observedConnections = new WeakSet<EventTarget>();

function probeWorker(worker: ServiceWorker, ports: MessagePort[] = []) {
  const connection = navigator.connection;
  if (connection && !observedConnections.has(connection)) {
    observedConnections.add(connection);
    // Document-lifetime listener: changing network class need not fire "online".
    listen(connection, "change", () => {
      const controller = navigator.serviceWorker?.controller;
      if (controller) {
        probeWorker(controller);
      }
    });
  }
  worker.postMessage(
    {
      type: "sw-version-probe",
      offlinePrecache: {
        saveData: connection?.saveData === true,
        effectiveType: connection?.effectiveType,
      },
    },
    ports,
  );
}

function waitForReplacementWorker(worker: ServiceWorker, timeoutMs: number): Promise<boolean> {
  if (worker.state === "activated" || worker.state === "redundant") {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const finish = (settled: boolean) => {
      clearTimeout(timeout);
      stopStateChange();
      resolve(settled);
    };
    const timeout = setTimeout(() => finish(false), timeoutMs);
    const stopStateChange = listen(worker, "statechange", () => {
      if (worker.state === "activated" || worker.state === "redundant") {
        finish(true);
      }
    });
  });
}

async function readWorkerBuild(worker: ServiceWorker, timeoutMs: number): Promise<unknown> {
  const channel = new MessageChannel();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let stopMessage: (() => void) | undefined;
  try {
    return await new Promise<unknown>((resolve) => {
      // Older workers do not answer probes. Bound the wait and release both
      // ports so an unavailable worker cannot strand terminal reconnect work.
      timeout = setTimeout(() => resolve(null), timeoutMs);
      stopMessage = listen(channel.port1, "message", (event) => resolve(event.data));
      channel.port1.start();
      probeWorker(worker, [channel.port2]);
    });
  } finally {
    clearTimeout(timeout);
    stopMessage?.();
    channel.port1.close();
    channel.port2.close();
  }
}

async function reconcileActiveWorker(
  registration: ServiceWorkerRegistration,
  isCurrent: () => boolean,
  deadline: number,
): Promise<boolean> {
  const worker = registration.active;
  if (!worker || !isCurrent()) {
    return false;
  }
  const message = await readWorkerBuild(worker, Math.max(0, deadline - performance.now()));
  // Activation or foreground recovery picks up a replacement after this query.
  if (
    !isCurrent() ||
    registration.active !== worker ||
    !controlUiWorkerActivationRetires(message)
  ) {
    return false;
  }
  // A worker must not supersede a target established by the Gateway handshake.
  return scheduleStaleChunkReload({
    canReload: () => isCurrent() && registration.active === worker,
  });
}

/** Returns true only when recovery actually admitted a document reload. */
export async function refreshControlUiServiceWorker(): Promise<boolean> {
  let current = true;
  const deadline = performance.now() + CONTROL_UI_RECOVERY_TIMEOUT_MS;
  try {
    return await raceWithTimeout(
      () => refresh(() => current, deadline),
      CONTROL_UI_RECOVERY_TIMEOUT_MS,
      () => false,
    );
  } finally {
    current = false;
  }
}

async function refresh(isCurrent: () => boolean, deadline: number): Promise<boolean> {
  const serviceWorker =
    typeof navigator !== "undefined" && "serviceWorker" in navigator
      ? navigator.serviceWorker
      : null;
  if (!serviceWorker) {
    return false;
  }
  const registration = await serviceWorker.getRegistration();
  if (!registration || !isCurrent()) {
    return false;
  }
  // A freshly loaded document can already be newer than the active worker.
  // Let its installing replacement settle before comparing build identities.
  let replacement = registration.installing ?? registration.waiting;
  if (!replacement) {
    try {
      await registration.update();
    } catch (error) {
      // A failed update check must not hide a replacement that already activated
      // while the page slept. Preserve the failure unless recovery can proceed.
      if (await reconcileActiveWorker(registration, isCurrent, deadline)) {
        return true;
      }
      throw error;
    }
    replacement = registration.installing ?? registration.waiting;
  }
  if (!isCurrent()) {
    return false;
  }
  if (
    replacement &&
    !(await waitForReplacementWorker(replacement, Math.max(0, deadline - performance.now())))
  ) {
    return false;
  }
  // Query even when no update was discovered: activation may be long finished.
  return reconcileActiveWorker(registration, isCurrent, deadline);
}
