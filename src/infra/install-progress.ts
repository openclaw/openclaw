import { randomUUID } from "node:crypto";
import type { PluginInstallActivity } from "../../packages/gateway-protocol/src/schema/plugins.js";

export type InstallActivityObserver = {
  activity?: (event: PluginInstallActivity) => void;
};

export async function withInstallActivity<T>(
  observer: InstallActivityObserver | undefined,
  stage: PluginInstallActivity["stage"],
  run: () => Promise<T>,
  succeeded: (result: T) => boolean = (result) =>
    !(result && typeof result === "object" && "ok" in result && result.ok === false),
): Promise<T> {
  if (!observer?.activity) {
    return await run();
  }
  const activityId = randomUUID();
  const emit = (status: PluginInstallActivity["status"]) => {
    try {
      observer.activity?.({ activityId, stage, status });
    } catch {}
  };
  emit("started");
  try {
    const result = await run();
    emit(succeeded(result) ? "completed" : "failed");
    return result;
  } catch (error) {
    emit("failed");
    throw error;
  }
}

export async function withInstallRetryActivity<T, L extends InstallActivityObserver>(
  observer: L | undefined,
  run: (observer: L | undefined) => Promise<T>,
): Promise<T> {
  if (!observer?.activity) {
    return await run(observer);
  }
  const retriedIds = new Map<string, string>();
  let failedLookup: PluginInstallActivity | undefined;
  const reportFailedLookup = () => {
    const event = failedLookup;
    failedLookup = undefined;
    if (event) {
      observer.activity?.(event);
    }
  };
  const activity = (event: PluginInstallActivity) => {
    if (failedLookup && event.stage === "resolve" && event.status === "started") {
      retriedIds.set(event.activityId, failedLookup.activityId);
      failedLookup = undefined;
      return;
    }
    reportFailedLookup();
    const current = {
      ...event,
      activityId: retriedIds.get(event.activityId) ?? event.activityId,
    };
    if (event.stage === "resolve" && event.status === "failed") {
      failedLookup = current;
      return;
    }
    observer.activity?.(current);
  };
  try {
    return await run({ ...observer, activity });
  } finally {
    try {
      reportFailedLookup();
    } catch {}
  }
}
