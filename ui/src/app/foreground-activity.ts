let pendingForegroundRequests = 0;
export function reportPendingForegroundActivity(registration: ServiceWorkerRegistration): void {
  for (const worker of [registration.installing, registration.waiting, registration.active]) {
    try {
      worker?.postMessage(
        { type: "openclaw-foreground-activity", active: pendingForegroundRequests > 0 },
        [],
      );
    } catch {}
  }
}

function reportForegroundActivity(change: 1 | -1): void {
  pendingForegroundRequests += change;
  if (
    (change === 1 ? pendingForegroundRequests !== 1 : pendingForegroundRequests !== 0) ||
    typeof navigator === "undefined" ||
    !("serviceWorker" in navigator)
  ) {
    return;
  }
  void navigator.serviceWorker
    .getRegistration()
    .then((registration) => {
      if (registration) {
        reportPendingForegroundActivity(registration);
      }
    })
    .catch(() => {});
}

export function beginForegroundActivity(): () => void {
  reportForegroundActivity(1);
  return () => reportForegroundActivity(-1);
}

export function trackForegroundActivity<T>(request: Promise<T>): Promise<T> {
  return request.finally(beginForegroundActivity());
}
