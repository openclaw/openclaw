import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import {
  isPreparedModelRuntimeOwnerAffectedByAuthMutation,
  type PreparedModelRuntimeAuthMutation,
} from "./prepared-model-runtime-auth-publication.js";
import type { PreparedModelRuntimeOwner } from "./prepared-model-runtime.types.js";

export function createPreparedModelRuntimeOAuthRenewal(host: {
  owners: ReadonlyMap<string, PreparedModelRuntimeOwner>;
  track: (completion: Promise<void>) => Promise<void>;
  replace: (affected: ReadonlySet<PreparedModelRuntimeOwner>) => Promise<boolean>;
  invalidate: (event: PreparedModelRuntimeAuthMutation) => void;
}) {
  const queued: PreparedModelRuntimeAuthMutation[] = [];
  let running = false;
  const drain = async () => {
    await Promise.resolve();
    try {
      while (queued.length > 0) {
        const events = queued.splice(0);
        const affected = new Set(
          [...host.owners.values()].filter((owner) =>
            events.some((event) => isPreparedModelRuntimeOwnerAffectedByAuthMutation(owner, event)),
          ),
        );
        if (affected.size === 0 || (await host.replace(affected).catch(() => false))) {
          continue;
        }
        for (const event of events) {
          host.invalidate(event);
        }
      }
    } finally {
      running = false;
    }
  };
  return (event: PreparedModelRuntimeAuthMutation): void => {
    queued.push(event);
    if (running) {
      return;
    }
    running = true;
    void runInDetachedAsyncContext(() => host.track(drain()));
  };
}
