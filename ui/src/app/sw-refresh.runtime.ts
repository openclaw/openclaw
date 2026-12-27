import { raceWithTimeout } from "@openclaw/retry";
import { controlUiWorkerActivationRetires } from "../build-info.ts";
import { listen } from "../lib/reactive/listener.ts";
import { resolveUiTimeoutMs } from "../lib/ui-timeouts.ts";
import { scheduleStaleChunkReload } from "./stale-chunk-reload.ts";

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

function waitForReplacementWorker(
  worker: ServiceWorker,
  refreshTimeoutMs: number,
): Promise<boolean> {
  if (worker.state === "activated" || worker.state === "redundant") {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const finish = (settled: boolean) => {
      clearTimeout(timeout);
      stopStateChange();
      resolve(settled);
    };
    const timeout = setTimeout(() => finish(false), refreshTimeoutMs);
    const stopStateChange = listen(worker, "statechange", () => {
      if (worker.state === "activated" || worker.state === "redundant") {
        finish(true);
      }
    });
  });
}

async function readWorkerBuild(worker: ServiceWorker): Promise<unknown> {
  const channel = new MessageChannel();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let stopMessage: (() => void) | undefined;
  try {
    return await new Promise<unknown>((resolve) => {
      timeout = setTimeout(
        () => resolve(null),
        resolveUiTimeoutMs("ui.service-worker.version-probe", 1_000),
      );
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
): Promise<boolean> {
  const worker = registration.active;
  if (!worker || !isCurrent()) {
    return false;
  }
  const message = await readWorkerBuild(worker);
  if (
    !isCurrent() ||
    registration.active !== worker ||
    !controlUiWorkerActivationRetires(message)
  ) {
    return false;
  }
  return scheduleStaleChunkReload({
    canReload: () => isCurrent() && registration.active === worker,
  });
}

export async function refreshControlUiServiceWorker(): Promise<boolean> {
  const refreshTimeoutMs = resolveUiTimeoutMs("ui.service-worker.refresh", 10_000);
  let current = true;
  try {
    return await raceWithTimeout(
      () => refresh(() => current, refreshTimeoutMs),
      refreshTimeoutMs,
      () => false,
    );
  } finally {
    current = false;
  }
}

async function refresh(isCurrent: () => boolean, refreshTimeoutMs: number): Promise<boolean> {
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
  let replacement = registration.installing ?? registration.waiting;
  if (!replacement) {
    try {
      await registration.update();
    } catch (error) {
      if (await reconcileActiveWorker(registration, isCurrent)) {
        return true;
      }
      throw error;
    }
    replacement = registration.installing ?? registration.waiting;
  }
  if (!isCurrent()) {
    return false;
  }
  if (replacement && !(await waitForReplacementWorker(replacement, refreshTimeoutMs))) {
    return false;
  }
  return reconcileActiveWorker(registration, isCurrent);
}
