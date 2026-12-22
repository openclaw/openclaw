import type { OpenClawPluginApi } from "../../types.js";

export function registerInvalidHostHooks(api: OpenClawPluginApi) {
  api.registerRuntimeLifecycle({ id: "cleanup", cleanup: () => undefined });
  api.registerRuntimeLifecycle({ id: "cleanup", cleanup: () => undefined });
  api.registerRuntimeLifecycle({
    id: "bad-cleanup",
    cleanup: "not-a-function" as never,
  });
  api.registerRuntimeLifecycle({
    id: "bad-retirement",
    retireBuild: "not-a-function" as never,
  });
  for (const subscription of [
    { id: "events", streams: ["tool"] },
    { id: "events", streams: ["error"] },
    { id: "missing-handler", streams: ["tool"], handle: "not-a-function" as never },
    { id: "bad-streams", streams: { length: 1, 0: "tool" } as never },
  ]) {
    api.registerAgentEventSubscription({ handle: () => undefined, ...subscription });
  }
  api.registerSessionSchedulerJob({
    id: "bad-scheduler-cleanup",
    sessionKey: "agent:main:main",
    kind: "monitor",
    cleanup: "not-a-function" as never,
  });
}
